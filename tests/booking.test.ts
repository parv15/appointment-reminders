import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { addDays, localDate, zonedTime } from '../src/slots';
import { PHONE, createHarness, quietConsole, type Harness } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

describe('booking validation', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  const rejected = async (overrides: Record<string, unknown>) => {
    const res = await h.book(overrides);
    assert.equal(res.status, 400, JSON.stringify(res.body));
    assert.equal((await h.store.list()).length, 0);
    assert.equal(h.messenger.sends.length, 0);
    return res.body;
  };

  test('a valid booking is created, scheduled and confirmed', async () => {
    const res = await h.book();
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'scheduled');
    assert.equal(res.body.reminderMinutes, 1440);
    assert.equal(h.messenger.of('reminder').length, 1);
    assert.equal(h.messenger.of('confirmation').length, 1);
    const reminder = h.messenger.of('reminder')[0]!.request;
    assert.equal(reminder.to, PHONE);
    assert.equal(reminder.scheduledAt!.getTime(), new Date(h.slot(3, 20)).getTime() - 1440 * 60_000);
  });

  test('consent is required', async () => {
    await rejected({ consent: false });
    await rejected({ consent: undefined });
    await rejected({ consent: 'true' });
  });

  test('the service must be one of the configured services', async () => {
    await rejected({ service: 'Surgery' });
    await rejected({ service: undefined });
    await rejected({ service: 5 });
  });

  test('names: too short, digits, emoji, symbols, too long and empty are rejected', async () => {
    for (const name of ['A', '  A  ', '', '   ', 'Dana2', '12345', 'Dana \u{1F600}', 'Dana<script>', "'Dana", '-Dana', 'D'.repeat(31), 'Dana_Lee', undefined, 42]) {
      await rejected({ name });
    }
  });

  test('names: accents, apostrophes, hyphens, spaces and non Latin letters are accepted', async () => {
    const names = ['Zo\u00eb', "Sinead O'Brien", 'Sin\u00e9ad O\u2019Brien', 'Anne-Marie', 'Jos\u00e9 Garc\u00eda', '\u5f20\u4f1f', '\u041c\u0430\u0440\u0438\u044f', 'D'.repeat(30)];
    let index = 0;
    for (const name of names) {
      const res = await h.book({ name, phone: `+4915112345${String(index).padStart(3, '0')}`, startsAt: h.slot(3, 10 + index++) });
      assert.equal(res.status, 201, `${name}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.name, name.trim());
    }
  });

  test('names written with combining accents are accepted', async () => {
    const res = await h.book({ name: 'Jose\u0301 Garci\u0301a' });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  });

  test('surrounding spaces are trimmed from the name', async () => {
    const res = await h.book({ name: '  Dana Lee  ' });
    assert.equal(res.status, 201);
    assert.equal(res.body.name, 'Dana Lee');
  });

  test('phone numbers must be E.164', async () => {
    for (const phone of ['4155550100', '+1415abc0100', '+12345', '+1234567890123456', '+1 415 555 0100', '+0415550100', '', '+', '++14155550100', undefined, 14155550100]) {
      await rejected({ phone });
    }
  });

  test('phone numbers from different countries are accepted', async () => {
    const phones = ['+442071838750', '+919876543210', '+61412345678', '+5511987654321', '+81312345678', '+27821234567', '+1234567'];
    let index = 0;
    for (const phone of phones) {
      const res = await h.book({ phone, startsAt: h.slot(3, 10 + index++) });
      assert.equal(res.status, 201, `${phone}: ${JSON.stringify(res.body)}`);
      assert.equal(h.messenger.of('reminder').at(-1)!.request.to, phone);
    }
  });

  test('missing, malformed and impossible dates are rejected', async () => {
    for (const startsAt of [undefined, '', 'tomorrow', 'not a date', 20260101, null, '2026-13-45T10:00:00Z']) {
      await rejected({ startsAt });
    }
  });

  test('a date in the past is rejected', async () => {
    const body = await rejected({ startsAt: new Date(Date.now() - 3600_000).toISOString() });
    assert.equal(body.code, 'slot_unavailable');
    await rejected({ startsAt: '2001-01-01T15:00:00.000Z' });
  });

  test('a time that is not on the slot grid is rejected', async () => {
    const onGrid = new Date(h.slot(3, 20));
    await rejected({ startsAt: new Date(onGrid.getTime() + 7 * 60_000).toISOString() });
    await rejected({ startsAt: new Date(onGrid.getTime() + 1000).toISOString() });
    await rejected({ startsAt: new Date(onGrid.getTime() + 15 * 60_000).toISOString() });
  });

  test('a time outside business hours is rejected', async () => {
    const office = await createHarness({ BOOKING_START_HOUR: '9', BOOKING_END_HOUR: '17' });
    const date = addDays(localDate(new Date(), office.config.timezone), 3);
    for (const [hour, minute] of [[3, 0], [8, 30], [17, 0], [17, 30], [23, 30]] as const) {
      const res = await office.book({ startsAt: zonedTime(date, hour, minute, office.config.timezone).toISOString() });
      assert.equal(res.status, 400, `${hour}:${minute}`);
    }
    const inside = await office.book({ startsAt: zonedTime(date, 16, 30, office.config.timezone).toISOString() });
    assert.equal(inside.status, 201, JSON.stringify(inside.body));
    assert.equal((await office.store.list()).length, 1);
  });

  test('a date beyond the maximum advance window is rejected', async () => {
    const date = addDays(localDate(new Date(), h.config.timezone), h.config.slotRules.maxAdvanceDays + 1);
    await rejected({ startsAt: zonedTime(date, 10, 0, h.config.timezone).toISOString() });
    const far = addDays(localDate(new Date(), h.config.timezone), 120);
    await rejected({ startsAt: zonedTime(far, 10, 0, h.config.timezone).toISOString() });
  });

  test('the last allowed day can be booked', async () => {
    const res = await h.book({ startsAt: h.slot(h.config.slotRules.maxAdvanceDays, 20), reminderMinutes: 60 });
    assert.equal(res.status, 201, JSON.stringify(res.body));
  });

  test('a reminder time that is not offered is rejected', async () => {
    for (const reminderMinutes of [45, 0, -60, 1441, 60.5, '60']) {
      const body = await rejected({ reminderMinutes });
      assert.equal(body.code, 'slot_unavailable');
    }
  });

  test('each offered reminder time schedules the text at the right moment', async () => {
    let index = 0;
    for (const reminderMinutes of [1440, 120, 60]) {
      const startsAt = h.slot(4, 10 + index++);
      const res = await h.book({ reminderMinutes, startsAt, phone: `+1415555020${index}` });
      assert.equal(res.status, 201);
      assert.equal(res.body.reminderMinutes, reminderMinutes);
      assert.equal(h.messenger.of('reminder').at(-1)!.request.scheduledAt!.getTime(), new Date(startsAt).getTime() - reminderMinutes * 60_000);
    }
  });

  test('a reminder time that is already in the past is rejected, and the default falls back to a shorter one', async () => {
    const upcoming = [0, 1].flatMap((day) => [0, 1, 2, 3, 4].map((index) => { try { return h.slot(day, index); } catch { return ''; } })).filter(Boolean);
    const soon = upcoming.find((start) => (new Date(start).getTime() - Date.now()) / 60_000 < 120)!;
    const minutesAway = (new Date(soon).getTime() - Date.now()) / 60_000;
    assert.ok(minutesAway < 120 && minutesAway > 60, `unexpected distance ${minutesAway}`);
    const body = await rejected({ startsAt: soon, reminderMinutes: 1440 });
    assert.equal(body.code, 'slot_unavailable');
    await rejected({ startsAt: soon, reminderMinutes: 120 });

    const res = await h.book({ startsAt: soon });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.reminderMinutes, 60);
  });

  test('a malformed JSON body is rejected', async () => {
    const res = await h.call('POST', '/api/bookings', '{not json');
    assert.equal(res.status, 400);
    const array = await h.call('POST', '/api/bookings', '[]');
    assert.equal(array.status, 400);
    assert.equal((await h.call('POST', '/api/bookings', '')).status, 400);
  });
});

describe('double booking and limits', () => {
  test('the same slot cannot be booked by two different people', async () => {
    const h = await createHarness();
    assert.equal((await h.book()).status, 201);
    const other = await h.book({ phone: '+14155550101', name: 'Sam Ortiz' });
    assert.equal(other.status, 400);
    assert.equal(other.body.code, 'slot_unavailable');
    assert.equal((await h.store.list()).length, 1);
    assert.equal(h.messenger.of('reminder').length, 1);
  });

  test('an identical repeat booking returns the same booking without new texts', async () => {
    const h = await createHarness();
    const first = await h.book();
    const again = await h.book();
    assert.equal(again.status, 201);
    assert.equal(again.body.id, first.body.id);
    assert.equal((await h.store.list()).length, 1);
    assert.equal(h.messenger.of('reminder').length, 1);
    assert.equal(h.messenger.of('confirmation').length, 1);
  });

  test('concurrent identical requests for one slot create one booking', async () => {
    const h = await createHarness();
    const results = await Promise.all([h.book({ phone: '+14155550101' }), h.book({ phone: '+14155550102' }), h.book({ phone: '+14155550103' })]);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal((await h.store.list()).length, 1);
    assert.equal(h.messenger.of('reminder').length, 1);
  });

  test('a fourth upcoming booking for one number is refused', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++) assert.equal((await h.book({ startsAt: h.slot(3, 10 + i) })).status, 201);
    const fourth = await h.book({ startsAt: h.slot(3, 20) });
    assert.equal(fourth.status, 400);
    assert.match(fourth.body.error, /3 upcoming/);
    assert.equal((await h.store.list()).length, 3);
    assert.equal((await h.book({ startsAt: h.slot(3, 11) })).status, 201);
    assert.equal((await h.book({ startsAt: h.slot(3, 20), phone: '+14155550101' })).status, 201);
  });

  test('cancelling frees a place under the per number limit', async () => {
    const h = await createHarness();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await h.book({ startsAt: h.slot(3, 10 + i) })).body.id);
    assert.equal((await h.book({ startsAt: h.slot(3, 20) })).status, 400);
    assert.equal((await h.call('POST', `/api/admin/appointments/${ids[0]}/cancel`)).status, 200);
    assert.equal((await h.book({ startsAt: h.slot(3, 20) })).status, 201);
  });

  test('past bookings do not count towards the per number limit', async () => {
    const h = await createHarness();
    for (let i = 0; i < 3; i++) {
      await h.store.create({ name: 'Dana Lee', service: 'Checkup', phone: PHONE, startsAt: new Date(Date.now() - (i + 1) * 86_400_000).toISOString(), reminderLeadMinutes: 60 });
    }
    assert.equal((await h.book()).status, 201);
  });

  test('the per address booking limit returns 429', async () => {
    const h = await createHarness({ BOOKINGS_PER_HOUR_PER_IP: '2' });
    const headers = { 'x-forwarded-for': '203.0.113.9' };
    const post = (i: number) => h.call('POST', '/api/bookings', { service: 'Checkup', name: 'Dana Lee', phone: PHONE, startsAt: h.slot(3, 10 + i), consent: true }, headers);
    assert.equal((await post(0)).status, 201);
    assert.equal((await post(1)).status, 201);
    const blocked = await post(2);
    assert.equal(blocked.status, 429);
    assert.equal((await h.store.list()).length, 2);
    const other = await h.call('POST', '/api/bookings', { service: 'Checkup', name: 'Dana Lee', phone: PHONE, startsAt: h.slot(3, 12), consent: true }, { 'x-forwarded-for': '203.0.113.10' });
    assert.equal(other.status, 201);
  });

  test('a client cannot dodge the limit by prepending forwarded addresses', async () => {
    const h = await createHarness({ BOOKINGS_PER_HOUR_PER_IP: '1' });
    const post = (i: number, forwarded: string) => h.call('POST', '/api/bookings', { service: 'Checkup', name: 'Dana Lee', phone: PHONE, startsAt: h.slot(3, 10 + i), consent: true }, { 'x-forwarded-for': forwarded });
    assert.equal((await post(0, '198.51.100.1, 203.0.113.9')).status, 201);
    assert.equal((await post(1, '198.51.100.2, 203.0.113.9')).status, 429);
  });
});

describe('failure paths on booking', () => {
  test('when the reminder cannot be scheduled the booking is rolled back and the slot stays free', async () => {
    const h = await createHarness();
    h.messenger.failSend.add('reminder');
    const res = await h.book();
    assert.equal(res.status, 500);
    assert.equal((await h.store.list()).length, 0);
    assert.equal(h.messenger.of('confirmation').length, 0);
    h.messenger.failSend.clear();
    assert.equal((await h.book()).status, 201);
  });

  test('when the confirmation fails the booking is kept and the error is reported', async () => {
    const h = await createHarness();
    h.messenger.failSend.add('confirmation');
    const res = await h.book();
    assert.equal(res.status, 201);
    assert.ok(res.body.alertError);
    const [stored] = await h.store.list();
    assert.equal(stored!.status, 'scheduled');
    assert.ok(stored!.reminderMessageId);
    assert.equal(stored!.confirmationMessageId, null);
    assert.equal(res.body.alertStatus, null);
  });

  test('with no confirmation template configured nothing is sent and no error appears', async () => {
    const h = await createHarness({ SENT_CONFIRMATION_TEMPLATE: '' });
    const res = await h.book();
    assert.equal(res.status, 201);
    assert.equal(res.body.alertError, undefined);
    assert.equal(h.messenger.of('confirmation').length, 0);
  });
});
