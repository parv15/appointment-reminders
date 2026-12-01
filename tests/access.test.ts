import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createHarness, quietConsole, type Harness } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const PASSWORD = 'correct horse battery';
const ADMIN_PATHS: [string, string][] = [
  ['GET', '/api/admin/appointments'],
  ['GET', '/api/admin/templates'],
  ['GET', '/api/admin/activity'],
  ['POST', '/api/admin/appointments/some-id/cancel'],
  ['POST', '/api/admin/appointments/some-id/reschedule'],
];

const login = async (h: Harness, password: string, headers: Record<string, string> = {}) => {
  const res = await h.call('POST', '/api/admin/login', { password }, headers);
  const cookie = res.headers.get('set-cookie')?.split(';')[0];
  return { ...res, cookie };
};

describe('admin auth with a password', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
  });

  test('every admin endpoint returns 401 without a cookie', async () => {
    for (const [method, path] of ADMIN_PATHS) {
      const res = await h.call(method, path, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  });

  test('the session endpoint reports that a password is required', async () => {
    const res = await h.call('GET', '/api/admin/session');
    assert.deepEqual(res.body, { required: true, signedIn: false });
  });

  test('a wrong password is refused and sets no cookie', async () => {
    const res = await login(h, 'wrong');
    assert.equal(res.status, 401);
    assert.equal(res.cookie, undefined);
    assert.equal((await login(h, '')).status, 401);
    const res2 = await h.call('POST', '/api/admin/login', { password: 123 });
    assert.equal(res2.status, 401);
    assert.equal((await h.call('POST', '/api/admin/login', {})).status, 401);
  });

  test('the correct password signs in and the cookie opens the admin endpoints', async () => {
    const res = await login(h, PASSWORD);
    assert.equal(res.status, 200);
    assert.ok(res.cookie?.startsWith('admin_session='));
    assert.match(res.headers.get('set-cookie')!, /HttpOnly/);
    assert.match(res.headers.get('set-cookie')!, /SameSite=Lax/);
    assert.doesNotMatch(res.headers.get('set-cookie')!, /Secure/);
    const list = await h.call('GET', '/api/admin/appointments', undefined, { cookie: res.cookie! });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body, []);
    const session = await h.call('GET', '/api/admin/session', undefined, { cookie: res.cookie! });
    assert.deepEqual(session.body, { required: true, signedIn: true });
  });

  test('the cookie is marked Secure over https', async () => {
    const res = await login(h, PASSWORD, { 'x-forwarded-proto': 'https' });
    assert.match(res.headers.get('set-cookie')!, /Secure/);
  });

  test('a forged, tampered or expired cookie is refused', async () => {
    const good = (await login(h, PASSWORD)).cookie!;
    const [name, value] = good.split('=') as [string, string];
    const [expires, signature] = value.split('.') as [string, string];
    const forged = [
      `${name}=${Date.now() + 100_000}.${signature}`,
      `${name}=${expires}.`,
      `${name}=${expires}`,
      `${name}=.${signature}`,
      `${name}=${expires}.${signature.slice(0, -2)}AA`,
      `${name}=1.${signature}`,
      `${name}=garbage`,
      'other=value',
    ];
    for (const cookie of forged) {
      const res = await h.call('GET', '/api/admin/appointments', undefined, { cookie });
      assert.equal(res.status, 401, cookie);
    }
  });

  test('a cookie signed for another password is refused', async () => {
    const other = await createHarness({ ADMIN_PASSWORD: 'a different password' });
    const cookie = (await login(other, 'a different password')).cookie!;
    assert.equal((await h.call('GET', '/api/admin/appointments', undefined, { cookie })).status, 401);
  });

  test('the cookie is found among other cookies', async () => {
    const cookie = (await login(h, PASSWORD)).cookie!;
    const res = await h.call('GET', '/api/admin/appointments', undefined, { cookie: `theme=dark; ${cookie}; other=1` });
    assert.equal(res.status, 200);
  });

  test('five wrong attempts lock the address, even for the right password', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.50' };
    for (let i = 0; i < 5; i++) assert.equal((await login(h, `wrong${i}`, headers)).status, 401);
    const locked = await login(h, PASSWORD, headers);
    assert.equal(locked.status, 429);
    assert.equal(locked.cookie, undefined);
    const elsewhere = await login(h, PASSWORD, { 'x-forwarded-for': '203.0.113.51' });
    assert.equal(elsewhere.status, 200);
  });

  test('four wrong attempts do not lock, and a success clears the count', async () => {
    const headers = { 'x-forwarded-for': '203.0.113.60' };
    for (let i = 0; i < 4; i++) await login(h, 'wrong', headers);
    assert.equal((await login(h, PASSWORD, headers)).status, 200);
    for (let i = 0; i < 4; i++) await login(h, 'wrong', headers);
    assert.equal((await login(h, PASSWORD, headers)).status, 200);
  });

  test('logout clears the cookie', async () => {
    const res = await h.call('POST', '/api/admin/logout');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('set-cookie')!, /Max-Age=0/);
  });

  test('admin actions work with the cookie end to end', async () => {
    const cookie = (await login(h, PASSWORD)).cookie!;
    const booked = (await h.book()).body;
    const list = await h.call('GET', '/api/admin/appointments', undefined, { cookie });
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].id, booked.id);
    const cancelled = await h.call('POST', `/api/admin/appointments/${booked.id}/cancel`, undefined, { cookie });
    assert.equal(cancelled.status, 200);
    const activity = await h.call('GET', '/api/admin/activity', undefined, { cookie });
    assert.equal(activity.status, 200);
  });
});

describe('admin auth without a password', () => {
  test('the admin endpoints are open', async () => {
    const h = await createHarness();
    const session = await h.call('GET', '/api/admin/session');
    assert.deepEqual(session.body, { required: false, signedIn: true });
    for (const [method, path] of ADMIN_PATHS.slice(0, 3)) {
      assert.equal((await h.call(method, path)).status, 200, path);
    }
  });

  test('login never succeeds when no password is set', async () => {
    const h = await createHarness();
    assert.equal((await login(h, '')).status, 401);
  });
});

describe('public endpoints', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness({ ADMIN_PASSWORD: PASSWORD });
  });

  test('the health check answers', async () => {
    assert.deepEqual((await h.call('GET', '/healthz')).body, { ok: true });
    assert.equal((await h.call('GET', '/healthz/')).status, 200);
  });

  test('the config never includes secrets', async () => {
    const res = await h.call('GET', '/api/config');
    assert.equal(res.status, 200);
    const text = JSON.stringify(res.body);
    for (const secret of [PASSWORD, 'test-key', 'whsec_']) assert.ok(!text.includes(secret), secret);
    assert.deepEqual(res.body.services, ['Checkup', 'Cleaning']);
    assert.equal(res.body.days.length, res.body.maxAdvanceDays + 1);
  });

  test('a booking is only readable by its id and only that booking is returned', async () => {
    const a = (await h.book()).body;
    await h.book({ phone: '+14155550101', name: 'Sam Ortiz', startsAt: h.slot(4, 20) });
    const res = await h.call('GET', `/api/bookings/${a.id}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.name, 'Dana Lee');
    assert.ok(!JSON.stringify(res.body).includes('Sam Ortiz'));
    assert.equal((await h.call('GET', '/api/bookings/unknown')).status, 404);
    assert.equal((await h.call('GET', '/api/bookings')).status, 404);
    assert.equal((await h.call('GET', '/api/bookings/')).status, 404);
  });

  test('a booking response does not expose message ids, replies or internal fields', async () => {
    const created = (await h.book()).body;
    await h.webhook({ field: 'message', event: 'message.received', payload: { inbound_number: created.phone, text: 'hello there' } });
    const res = await h.call('GET', `/api/bookings/${created.id}`);
    const stored = (await h.store.get(created.id))!;
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes(stored.reminderMessageId!));
    assert.ok(!text.includes('hello there'));
    assert.equal('lastReply' in res.body, false);
    assert.equal('createdAt' in res.body, false);
  });

  test('the slots list shows free times only and hides who booked what', async () => {
    const booked = (await h.book()).body;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: h.config.timezone }).format(new Date(booked.startsAt));
    const res = await h.call('GET', `/api/slots?date=${date}`);
    assert.equal(res.status, 200);
    assert.ok(!res.body.slots.includes(booked.startsAt));
    assert.ok(res.body.slots.length > 0);
    assert.ok(!JSON.stringify(res.body).includes('Dana'));
    const again = await h.call('GET', `/api/slots?date=${date}&exclude=${booked.id}`);
    assert.ok(again.body.slots.includes(booked.startsAt));
  });

  test('the slots endpoint rejects bad dates and returns nothing outside the window', async () => {
    for (const date of ['', 'x', '2026-02-30', '2026-13-01', '26-01-01', '2026-1-1']) {
      assert.equal((await h.call('GET', `/api/slots?date=${encodeURIComponent(date)}`)).status, 400, date);
    }
    assert.equal((await h.call('GET', '/api/slots')).status, 400);
    assert.deepEqual((await h.call('GET', '/api/slots?date=2001-01-01')).body.slots, []);
    assert.deepEqual((await h.call('GET', '/api/slots?date=2099-01-01')).body.slots, []);
  });
});

describe('request handling', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  test('a body over the size limit returns 413 and creates nothing', async () => {
    const res = await h.call('POST', '/api/bookings', JSON.stringify({ name: 'x'.repeat(100_001) }));
    assert.equal(res.status, 413);
    assert.equal((await h.store.list()).length, 0);
  });

  test('a declared length over the limit returns 413', async () => {
    const res = await h.call('POST', '/api/bookings', '{}', { 'content-length': '500000' });
    assert.equal(res.status, 413);
  });

  test('a body just under the limit is read', async () => {
    const res = await h.call('POST', '/api/bookings', JSON.stringify({ pad: 'x'.repeat(99_000) }));
    assert.equal(res.status, 400);
    assert.match(res.body.error, /agree|Please/);
  });

  test('unknown routes return 404', async () => {
    for (const path of ['/', '/api', '/api/unknown', '/api/admin/unknown', '/webhooks', '/webhooks/other', '/api/bookings/a/b']) {
      assert.equal((await h.call('GET', path)).status, 404, path);
    }
  });

  test('the wrong method never reaches a handler', async () => {
    const booked = (await h.book()).body;
    for (const [method, path] of [
      ['GET', '/api/bookings/x/cancel'],
      ['DELETE', `/api/bookings/${booked.id}`],
      ['PUT', '/api/bookings'],
      ['POST', '/api/slots'],
      ['POST', '/api/config'],
      ['GET', `/api/admin/appointments/${booked.id}/cancel`],
      ['DELETE', `/api/admin/appointments/${booked.id}/cancel`],
      ['POST', '/healthz'],
    ] as const) {
      const res = await h.call(method, path, method === 'GET' ? undefined : {});
      assert.ok(res.status === 404 || res.status === 405, `${method} ${path} gave ${res.status}`);
    }
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
  });

  test('a trailing slash on a route still works', async () => {
    assert.equal((await h.call('GET', '/api/config/')).status, 200);
  });

  test('server errors do not leak internals', async () => {
    h.messenger.failSend.add('reminder');
    const res = await h.book();
    assert.equal(res.status, 500);
    assert.ok(!JSON.stringify(res.body).includes('send reminder failed'));
  });
});
