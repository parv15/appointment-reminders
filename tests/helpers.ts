import { createHmac } from 'node:crypto';
import { afterEach } from 'node:test';
import { createApi, type Api } from '../src/api';
import { loadConfig, type Config } from '../src/config';
import type { Messenger, MessageStatus, SendRequest } from '../src/messenger';
import { createReminders, type Reminders } from '../src/reminders';
import { addDays, availableSlots, localDate } from '../src/slots';
import { SqliteStore } from '../src/sqlite-store';
import { openStore, type Store } from '../src/store';

// biome-ignore lint/suspicious/noExplicitAny: test responses are untyped JSON
export type Body = any;

export const WEBHOOK_KEY = Buffer.from('test-signing-key-0123456789');
export const WEBHOOK_SECRET = `whsec_${WEBHOOK_KEY.toString('base64')}`;
export const PHONE = '+14155550100';

export const baseEnv = (overrides: Record<string, string> = {}): NodeJS.ProcessEnv => ({
  SENT_DM_API_KEY: 'test-key',
  SENT_DM_WEBHOOK_SECRET: WEBHOOK_SECRET,
  BUSINESS_NAME: 'Maple Street Dental',
  SERVICES: 'Checkup,Cleaning',
  BOOKING_START_HOUR: '0',
  BOOKING_END_HOUR: '24',
  BUSINESS_TIMEZONE: 'America/New_York',
  REMINDER_OPTIONS: '1440,120,60',
  BOOKINGS_PER_HOUR_PER_IP: '1000',
  ...overrides,
});

export const POSTGRES_URL = process.env.TEST_DATABASE_URL ?? '';

const opened: Store[] = [];

afterEach(async () => {
  for (const store of opened.splice(0)) await store.close().catch(() => undefined);
});

export async function openTestStore(): Promise<Store> {
  let store: Store;
  if (POSTGRES_URL) {
    store = await openStore({ databaseUrl: POSTGRES_URL, databasePath: '' });
    const pool = (store as unknown as { pool: { query(text: string): Promise<unknown> } }).pool;
    await pool.query('TRUNCATE appointments, seen_events');
  } else {
    store = new SqliteStore(':memory:');
  }
  opened.push(store);
  return store;
}

export type Kind = 'reminder' | 'confirmation' | 'reschedule' | 'cancellation' | 'reply';

export class FakeMessenger implements Messenger {
  sends: { id: string; kind: Kind; request: SendRequest }[] = [];
  cancels: string[] = [];
  failSend = new Set<Kind>();
  failCancel = false;
  statuses = new Map<string, MessageStatus>();
  private keys = new Map<string, string>();
  private counter = 0;

  constructor(private readonly config: Config) {}

  kindOf(request: SendRequest): Kind {
    if (request.scheduledAt) return 'reminder';
    const name = request.template?.name;
    if (name === this.config.confirmationTemplateName) return 'confirmation';
    if (name === this.config.rescheduleTemplateName) return 'reschedule';
    if (name === this.config.cancellationTemplateName) return 'cancellation';
    return 'reply';
  }

  of(kind: Kind) {
    return this.sends.filter((s) => s.kind === kind);
  }

  async send(request: SendRequest): Promise<string> {
    const kind = this.kindOf(request);
    if (this.failSend.has(kind)) throw new Error(`send ${kind} failed`);
    if (request.idempotencyKey) {
      const known = this.keys.get(request.idempotencyKey);
      if (known) return known;
    }
    const id = `msg-${++this.counter}`;
    if (request.idempotencyKey) this.keys.set(request.idempotencyKey, id);
    this.sends.push({ id, kind, request });
    return id;
  }

  async cancel(messageId: string): Promise<void> {
    if (this.failCancel) throw new Error('cancel failed');
    this.cancels.push(messageId);
  }

  async status(messageId: string): Promise<MessageStatus> {
    return this.statuses.get(messageId) ?? {};
  }

  async templateReport() {
    return [];
  }

  async verify() {
    return [];
  }

  async twoWay() {
    return true;
  }

  async canReply() {
    return true;
  }
}

export interface Harness {
  config: Config;
  store: Store;
  messenger: FakeMessenger;
  reminders: Reminders;
  api: Api;
  call(method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Body; headers: Headers }>;
  webhook(event: unknown, options?: { id?: string; timestamp?: number; signature?: string; raw?: string; omit?: string[] }): Promise<{ status: number; body: Body }>;
  book(overrides?: Record<string, unknown>): Promise<{ status: number; body: Body }>;
  slot(daysAhead: number, index: number): string;
}

export function sign(id: string, timestamp: number, raw: string): string {
  return `v1,${createHmac('sha256', WEBHOOK_KEY).update(`${id}.${timestamp}.${raw}`).digest('base64')}`;
}

export async function createHarness(env: Record<string, string> = {}): Promise<Harness> {
  const config = loadConfig(baseEnv(env));
  const store = await openTestStore();
  const messenger = new FakeMessenger(config);
  const reminders = createReminders({ store, messenger, config });
  const api = createApi({ store, reminders, config });
  let eventCounter = 0;

  const call: Harness['call'] = async (method, path, body, headers = {}) => {
    const init: RequestInit = { method, headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers } };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    const res = await api(new Request(`http://localhost${path}`, init));
    const text = await res.text();
    let parsed: Body = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed, headers: res.headers };
  };

  const slot = (daysAhead: number, index: number) => {
    const now = new Date();
    const date = addDays(localDate(now, config.timezone), daysAhead);
    const found = availableSlots(date, config.slotRules, new Set(), now)[index];
    if (!found) throw new Error(`no slot ${index} on day +${daysAhead}`);
    return found.toISOString();
  };

  const safeSlot = (daysAhead: number, index: number) => {
    try {
      return slot(daysAhead, index);
    } catch {
      return '';
    }
  };

  return {
    config,
    store,
    messenger,
    reminders,
    api,
    call,
    slot,
    book: (overrides = {}) =>
      call('POST', '/api/bookings', { service: 'Checkup', name: 'Dana Lee', phone: PHONE, startsAt: safeSlot(3, 20), consent: true, ...overrides }),
    async webhook(event, options = {}) {
      const id = options.id ?? `evt-${++eventCounter}`;
      const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
      const raw = options.raw ?? JSON.stringify(event);
      const headers: Record<string, string> = {
        'webhook-id': id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': options.signature ?? sign(id, timestamp, raw),
      };
      for (const name of options.omit ?? []) delete headers[name];
      const res = await call('POST', '/webhooks/sent', raw, headers);
      return { status: res.status, body: res.body };
    },
  };
}

export const inbound = (text: string, extra: Record<string, unknown> = {}, phone = PHONE) => ({
  field: 'message',
  event: 'message.received',
  payload: { inbound_number: phone, text, ...extra },
});

export const quietConsole = () => {
  const original = { error: console.error, warn: console.warn };
  console.error = () => undefined;
  console.warn = () => undefined;
  return () => {
    console.error = original.error;
    console.warn = original.warn;
  };
};
