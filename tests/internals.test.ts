import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { ConfigError, loadConfig } from '../src/config';
import { clientAddress } from '../src/http';
import { createSentMessenger } from '../src/messenger';
import { createRateLimiter } from '../src/rate-limit';
import { SlotTakenError, type NewAppointment } from '../src/store';
import { SqliteStore } from '../src/sqlite-store';
import { baseEnv, openTestStore, quietConsole } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const sample = (overrides: Partial<NewAppointment> = {}) => ({
  name: 'Dana Lee',
  service: 'Checkup',
  phone: '+14155550100',
  startsAt: new Date(Date.now() + 86_400_000).toISOString(),
  reminderLeadMinutes: 60,
  ...overrides,
});

describe('store', () => {
  test('two active bookings cannot share a start time, a cancelled one frees it', async () => {
    const store = await openTestStore();
    const startsAt = new Date(Date.now() + 86_400_000).toISOString();
    const first = await store.create(sample({ startsAt }));
    await assert.rejects(store.create(sample({ phone: '+14155550101', startsAt })), SlotTakenError);
    await store.setStatus(first.id, 'cancelled');
    await store.create(sample({ phone: '+14155550101', startsAt }));
    assert.equal((await store.list()).length, 2);
  });

  test('rescheduling onto a taken slot raises SlotTakenError', async () => {
    const store = await openTestStore();
    const a = await store.create(sample());
    const b = await store.create(sample({ startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
    await assert.rejects(store.reschedule(b.id, a.startsAt, 60), SlotTakenError);
  });

  test('findActive ignores cancelled bookings and other phones', async () => {
    const store = await openTestStore();
    const a = await store.create(sample());
    assert.equal((await store.findActive(a.phone, a.startsAt))?.id, a.id);
    assert.equal(await store.findActive('+14155550101', a.startsAt), undefined);
    await store.setStatus(a.id, 'cancelled');
    assert.equal(await store.findActive(a.phone, a.startsAt), undefined);
  });

  test('countUpcomingByPhone counts only active future bookings', async () => {
    const store = await openTestStore();
    const now = new Date();
    await store.create(sample());
    await store.create(sample({ startsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }));
    const cancelled = await store.create(sample({ startsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }));
    await store.setStatus(cancelled.id, 'cancelled');
    await store.create(sample({ startsAt: new Date(Date.now() - 86_400_000).toISOString() }));
    await store.create(sample({ phone: '+14155550101', startsAt: new Date(Date.now() + 4 * 86_400_000).toISOString() }));
    assert.equal(await store.countUpcomingByPhone('+14155550100', now), 2);
  });

  test('event ids are claimed once and can be released', async () => {
    const store = await openTestStore();
    assert.equal(await store.claimEvent('e1'), true);
    assert.equal(await store.claimEvent('e1'), false);
    await store.releaseEvent('e1');
    assert.equal(await store.claimEvent('e1'), true);
  });

  test('status updates keep an earlier channel and reason when a later event has none', async () => {
    const store = await openTestStore();
    const a = await store.create(sample());
    await store.setReminder(a.id, 'm1');
    await store.setMessageStatus('m1', 'failed', 'sms', 'no route');
    await store.setMessageStatus('m1', 'failed');
    const stored = (await store.get(a.id))!;
    assert.equal(stored.reminderChannel, 'sms');
    assert.equal(stored.reminderReason, 'no route');
  });

  test('a database from an earlier version is upgraded and keeps its rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reminders-'));
    try {
      const path = join(dir, 'nested', 'old.db');
      const { mkdirSync } = await import('node:fs');
      mkdirSync(join(dir, 'nested'));
      const old = new DatabaseSync(path);
      old.exec('CREATE TABLE appointments (id TEXT PRIMARY KEY, name TEXT NOT NULL, phone TEXT NOT NULL, starts_at TEXT NOT NULL, status TEXT NOT NULL, reminder_message_id TEXT, reminder_status TEXT, created_at TEXT NOT NULL); CREATE TABLE seen_events (id TEXT PRIMARY KEY);');
      old.prepare("INSERT INTO appointments VALUES ('1', 'Old Row', '+14155550100', '2030-01-01T10:00:00.000Z', 'scheduled', NULL, NULL, '2026-01-01T00:00:00.000Z')").run();
      old.close();
      const store = new SqliteStore(path);
      const [row] = await store.list();
      assert.equal(row!.name, 'Old Row');
      assert.equal(row!.service, 'Appointment');
      assert.equal(await store.claimEvent('x'), true);
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('data survives closing and reopening the file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'reminders-'));
    try {
      const path = join(dir, 'a', 'b', 'data.db');
      const first = new SqliteStore(path);
      const created = await first.create(sample());
      await first.close();
      const second = new SqliteStore(path);
      assert.equal((await second.get(created.id))?.name, 'Dana Lee');
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('quotes and SQL in text fields are stored as plain text', async () => {
    const store = await openTestStore();
    const a = await store.create(sample({ name: "Robert'); DROP TABLE appointments;--" }));
    await store.setLastReply(a.id, "'; DELETE FROM appointments; --", new Date());
    assert.equal((await store.list()).length, 1);
    assert.equal((await store.get(a.id))!.name, "Robert'); DROP TABLE appointments;--");
  });
});

describe('rate limiter', () => {
  test('allows up to the limit per key and then refuses', () => {
    const limiter = createRateLimiter(3, 60_000);
    assert.deepEqual([1, 2, 3, 4].map(() => limiter.allow('a')), [true, true, true, false]);
    assert.equal(limiter.allow('b'), true);
  });

  test('frees the key once the window has passed', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const limiter = createRateLimiter(1, 1000);
    assert.equal(limiter.allow('a'), true);
    assert.equal(limiter.allow('a'), false);
    t.mock.timers.setTime(1_001_001);
    assert.equal(limiter.allow('a'), true);
  });
});

describe('client address', () => {
  const request = (headers: Record<string, string>) => new Request('http://localhost/', { headers });

  test('uses the last forwarded entry by default and the trusted hop count otherwise', () => {
    assert.equal(clientAddress(request({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' }), false), '3.3.3.3');
    assert.equal(clientAddress(request({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' }), 2), '2.2.2.2');
    assert.equal(clientAddress(request({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 3.3.3.3' }), true), '1.1.1.1');
    assert.equal(clientAddress(request({ 'x-forwarded-for': '1.1.1.1' }), 5), '1.1.1.1');
    assert.equal(clientAddress(request({ 'x-real-ip': '9.9.9.9' }), false), '9.9.9.9');
    assert.equal(clientAddress(request({}), false), 'unknown');
  });
});

describe('config', () => {
  const rejects = (env: Record<string, string>, pattern: RegExp) => {
    assert.throws(
      () => loadConfig(baseEnv(env)),
      (err) => err instanceof ConfigError && pattern.test(err.message),
    );
  };

  test('a minimal environment loads with sensible defaults', () => {
    const config = loadConfig({ SENT_DM_API_KEY: 'k', BUSINESS_NAME: 'Maple Street Dental' });
    assert.deepEqual(config.reminderOptions, [1440, 120, 60]);
    assert.equal(config.timezone, 'America/New_York');
    assert.equal(config.slotRules.minNoticeMinutes, 65);
    assert.equal(config.adminPassword, '');
  });

  test('bad settings are reported by name', () => {
    rejects({ SENT_DM_API_KEY: '' }, /SENT_DM_API_KEY/);
    rejects({ BUSINESS_NAME: '' }, /BUSINESS_NAME/);
    rejects({ BUSINESS_TIMEZONE: 'Mars/Base' }, /BUSINESS_TIMEZONE/);
    rejects({ REMINDER_OPTIONS: '1,60' }, /REMINDER_OPTIONS/);
    rejects({ REMINDER_OPTIONS: 'abc' }, /REMINDER_OPTIONS/);
    rejects({ SLOT_MINUTES: '25' }, /SLOT_MINUTES/);
    rejects({ BOOKING_START_HOUR: '17', BOOKING_END_HOUR: '9' }, /BOOKING_START_HOUR/);
    rejects({ DEFAULT_COUNTRY_CODE: '44' }, /DEFAULT_COUNTRY_CODE/);
    rejects({ BOOKINGS_PER_HOUR_PER_IP: '0' }, /BOOKINGS_PER_HOUR_PER_IP/);
    rejects({ PORT: '70000' }, /PORT/);
    rejects({ DATABASE_URL: 'mysql://x' }, /DATABASE_URL/);
    rejects({ PRIVACY_URL: 'ftp://x' }, /PRIVACY_URL/);
    rejects({ BUSINESS_NAME: 'x'.repeat(41) }, /BUSINESS_NAME/);
    rejects({ SERVICES: ',,' }, /SERVICES/);
  });

  test('reminder options are sorted from longest to shortest without duplicates', () => {
    assert.deepEqual(loadConfig(baseEnv({ REMINDER_OPTIONS: '60, 1440,60,120' })).reminderOptions, [1440, 120, 60]);
  });
});

describe('Sent messenger against a local stand in server', () => {
  let server: ReturnType<typeof createServer>;
  let seen: { method: string; url: string; body: string }[];
  let previous: { key?: string; base?: string };
  let templateStatuses: Record<string, string> | 'fail';
  let channelsFail: boolean;

  beforeEach(async () => {
    seen = [];
    templateStatuses = {};
    channelsFail = false;
    server = createServer((req: IncomingMessage, res: ServerResponse) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        seen.push({ method: req.method ?? '', url: req.url ?? '', body });
        const reply = (status: number, payload: unknown) => {
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify(payload));
        };
        const url = req.url ?? '';
        if (url.includes('/cancel')) {
          if (url.includes('conflict')) return reply(409, { success: false, error: { code: 'CONFLICT', message: 'already released' } });
          if (url.includes('missing')) return reply(404, { success: false, error: { code: 'NOT_FOUND', message: 'no such message' } });
          if (url.includes('bad')) return reply(400, { success: false, error: { code: 'BAD_REQUEST', message: 'nope' } });
          return reply(200, { success: true, data: { status: 'CANCELLED' } });
        }
        if (url.startsWith('/v3/channels')) {
          if (channelsFail) return reply(500, { success: false, error: { code: 'SERVER', message: 'down' } });
          return reply(200, { success: true, data: { sms: [
            { country: 'US', number_type: 'TEN_DLC', status: 'ACTIVE', numbers: [{ sender_value: '+12084412398', status: 'ACTIVE' }] },
            { country: 'DE', number_type: 'ALPHANUMERIC', status: 'ACTIVE', numbers: [{ sender_value: 'Dental', status: 'ACTIVE' }] },
          ] } });
        }
        if (url.startsWith('/v3/templates')) {
          if (templateStatuses === 'fail') return reply(500, { success: false, error: { code: 'SERVER', message: 'down' } });
          return reply(200, { success: true, data: { templates: Object.entries(templateStatuses).map(([name, status]) => ({ name, status })), pagination: { has_more: false } } });
        }
        if (url.startsWith('/v3/messages') && req.method === 'POST') {
          return reply(200, { success: true, data: { recipients: JSON.parse(body).to[0] === '+10000000000' ? [] : [{ message_id: 'sent-1' }] } });
        }
        if (url.startsWith('/v3/messages/') && req.method === 'GET') {
          return reply(200, { success: true, data: { status: 'DELIVERED', channel: 'SMS', events: [{ reason: 'ok', reason_code: 'C1' }] } });
        }
        return reply(404, { success: false, error: { code: 'NOT_FOUND', message: 'unknown' } });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    previous = { key: process.env.SENT_DM_API_KEY, base: process.env.SENT_BASE_URL };
    process.env.SENT_DM_API_KEY = 'test-key';
    process.env.SENT_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    for (const [name, value] of [['SENT_DM_API_KEY', previous.key], ['SENT_BASE_URL', previous.base]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  const messenger = () => createSentMessenger({ sandbox: true, templates: { reminder: 'r', confirmation: 'c', reschedule: 's', cancellation: 'x' } });

  test('cancelling a message that was already released is treated as done', async () => {
    await messenger().cancel('conflict-1');
    assert.ok(seen.some((r) => r.url.includes('conflict-1/cancel')));
  });

  test('cancelling a message that no longer exists is treated as done', async () => {
    await messenger().cancel('missing-1');
  });

  test('any other cancel failure is raised', async () => {
    await assert.rejects(messenger().cancel('bad-1'));
  });

  test('a cancelled message succeeds', async () => {
    await messenger().cancel('fine-1');
  });

  test('a send returns the message id, and the idempotency key and schedule are sent', async () => {
    const id = await messenger().send({ to: '+14155550100', template: { name: 'r', parameters: { a: 'b' } }, scheduledAt: new Date('2030-01-01T10:00:00Z'), idempotencyKey: 'k-1' });
    assert.equal(id, 'sent-1');
    const request = seen.find((r) => r.method === 'POST')!;
    const body = JSON.parse(request.body);
    assert.equal(body.scheduled_at, '2030-01-01T10:00:00.000Z');
    assert.equal(body.sandbox, true);
    assert.deepEqual(body.to, ['+14155550100']);
  });

  const live = () => createSentMessenger({ sandbox: false, templates: { reminder: 'own_reminder,sent_reminder', confirmation: 'c', reschedule: 's', cancellation: 'x' } });
  const lastSend = () => JSON.parse(seen.filter((r) => r.method === 'POST' && r.url.startsWith('/v3/messages')).at(-1)!.body);

  test('a US number is sent from the two-way number without pinning the channel', async () => {
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    const body = lastSend();
    assert.equal(body.channel, undefined);
    assert.deepEqual(body.channels, { sms: [{ from: ['+12084412398'] }] });
  });

  test('a Canadian number is not sent from the US number', async () => {
    await live().send({ to: '+14165550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    const body = lastSend();
    assert.equal(body.channel, undefined);
    assert.equal(body.channels, undefined);
  });

  test('a number with no two-way sender is sent with no channel and no number', async () => {
    await live().send({ to: '+4915112345678', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    const body = lastSend();
    assert.equal(body.channel, undefined);
    assert.equal(body.channels, undefined);
  });

  test('a reply stays on the channel and number the customer used', async () => {
    await live().send({ to: '+14155550132', channel: 'whatsapp', from: '+12084412398', text: 'Thanks' });
    const body = lastSend();
    assert.deepEqual(body.channel, ['whatsapp']);
    assert.deepEqual(body.channels, { whatsapp: [{ from: ['+12084412398'] }] });
  });

  test('a failed channel lookup sends with no number and no channel', async () => {
    channelsFail = true;
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    const body = lastSend();
    assert.equal(body.channel, undefined);
    assert.equal(body.channels, undefined);
  });

  test('the first approved template in the list is used', async () => {
    templateStatuses = { own_reminder: 'APPROVED', sent_reminder: 'APPROVED' };
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, 'own_reminder');
  });

  test('a pending template falls back to the approved one', async () => {
    templateStatuses = { own_reminder: 'PENDING', sent_reminder: 'APPROVED' };
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, 'sent_reminder');
  });

  test('when no template is approved the last name is used, as when the list cannot be read', async () => {
    templateStatuses = { own_reminder: 'PENDING', sent_reminder: 'PENDING' };
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, 'sent_reminder');
    templateStatuses = {};
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, 'sent_reminder');
    templateStatuses = 'fail';
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, 'sent_reminder');
  });

  test('the template report uses the same fallback as send when nothing is approved', async () => {
    templateStatuses = { own_reminder: 'PENDING', sent_reminder: 'PENDING' };
    const report = await live().templateReport();
    const reminder = report.find((row) => row.preferred === 'own_reminder');
    assert.equal(reminder?.using, 'sent_reminder');
    await live().send({ to: '+14155550132', template: { name: 'own_reminder,sent_reminder', parameters: {} } });
    assert.equal(lastSend().template.name, reminder?.using);
  });

  test('a send that comes back without a message id is an error', async () => {
    await assert.rejects(messenger().send({ to: '+10000000000', text: 'hi' }), /without a message id/);
  });

  test('status is read back in lower case with the channel and reason', async () => {
    const status = await messenger().status('sent-1');
    assert.deepEqual(status, { status: 'delivered', channel: 'sms', reason: 'C1: ok' });
  });
});
