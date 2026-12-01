import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { createHarness, quietConsole, type Harness } from './helpers';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

const reschedule = (h: Harness, id: string, body: unknown) => h.call('POST', `/api/admin/appointments/${id}/reschedule`, body);
const cancel = (h: Harness, id: string) => h.call('POST', `/api/admin/appointments/${id}/cancel`);

describe('staff reschedule', () => {
  test('moves the appointment, cancels the old reminder and schedules a new one', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const oldReminder = (await h.store.get(booked.id))!.reminderMessageId!;
    const target = h.slot(5, 12);

    const res = await reschedule(h, booked.id, { startsAt: target });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.startsAt, target);
    assert.deepEqual(h.messenger.cancels, [oldReminder]);
    const reminders = h.messenger.of('reminder');
    assert.equal(reminders.length, 2);
    assert.equal(reminders[1]!.request.scheduledAt!.getTime(), new Date(target).getTime() - 1440 * 60_000);
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.reminderMessageId, reminders[1]!.id);
    assert.equal(stored.status, 'scheduled');
    assert.equal(h.messenger.of('reschedule').length, 1);
  });

  test('the old slot is freed and the new slot is taken', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const target = h.slot(5, 12);
    await reschedule(h, booked.id, { startsAt: target });
    const taken = await h.store.takenStarts();
    assert.ok(!taken.has(booked.startsAt));
    assert.ok(taken.has(target));
    assert.equal((await h.book({ phone: '+14155550101', startsAt: booked.startsAt })).status, 201);
  });

  test('rescheduling a reply requested booking resets it to scheduled and clears the reply', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await h.store.setStatus(booked.id, 'reschedule_requested');
    await h.store.setLastReply(booked.id, 'R', new Date());
    const res = await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'scheduled');
    assert.equal(res.body.lastReply, null);
  });

  test('moving to a slot taken by someone else is refused and nothing changes', async () => {
    const h = await createHarness();
    const a = (await h.book()).body;
    const b = (await h.book({ phone: '+14155550101', startsAt: h.slot(4, 20) })).body;
    const before = h.messenger.sends.length;
    const res = await reschedule(h, b.id, { startsAt: a.startsAt });
    assert.equal(res.status, 400);
    assert.equal(res.body.code, 'slot_unavailable');
    assert.equal((await h.store.get(b.id))!.startsAt, b.startsAt);
    assert.equal(h.messenger.sends.length, before);
    assert.deepEqual(h.messenger.cancels, []);
  });

  test('moving to the same slot changes nothing', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const before = h.messenger.sends.length;
    const res = await reschedule(h, booked.id, { startsAt: booked.startsAt });
    assert.equal(res.status, 200);
    assert.equal(h.messenger.sends.length, before);
    assert.deepEqual(h.messenger.cancels, []);
  });

  test('an unknown id returns 404', async () => {
    const h = await createHarness();
    const res = await reschedule(h, 'no-such-id', { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 404);
    assert.equal(h.messenger.sends.length, 0);
  });

  test('a cancelled booking cannot be rescheduled', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await cancel(h, booked.id);
    const res = await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 404);
  });

  test('invalid targets are refused: past, off grid, missing, too far, bad reminder', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const onGrid = new Date(h.slot(5, 12));
    const cases: unknown[] = [
      {},
      { startsAt: 'nope' },
      { startsAt: new Date(Date.now() - 3600_000).toISOString() },
      { startsAt: new Date(onGrid.getTime() + 60_000).toISOString() },
      { startsAt: '2099-01-01T15:00:00.000Z' },
      { startsAt: onGrid.toISOString(), reminderMinutes: 45 },
    ];
    for (const body of cases) {
      const res = await reschedule(h, booked.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
    assert.equal((await h.store.get(booked.id))!.startsAt, booked.startsAt);
  });

  test('a new reminder time can be chosen while moving', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const target = h.slot(5, 12);
    const res = await reschedule(h, booked.id, { startsAt: target, reminderMinutes: 60 });
    assert.equal(res.status, 200);
    assert.equal(res.body.reminderLeadMinutes, 60);
    assert.equal(h.messenger.of('reminder').at(-1)!.request.scheduledAt!.getTime(), new Date(target).getTime() - 60 * 60_000);
  });

  test('moving away and back schedules a fresh reminder that is not the cancelled one', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    await reschedule(h, booked.id, { startsAt: h.slot(5, 14) });
    await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    const stored = (await h.store.get(booked.id))!;
    assert.ok(!h.messenger.cancels.includes(stored.reminderMessageId!), 'the stored reminder was cancelled');
    assert.equal(h.messenger.of('reminder').at(-1)!.id, stored.reminderMessageId);
    assert.equal(h.messenger.of('reminder').length, 4);
  });

  test('when the old reminder cannot be cancelled the move is abandoned', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    h.messenger.failCancel = true;
    const res = await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 500);
    assert.equal((await h.store.get(booked.id))!.startsAt, booked.startsAt);
    assert.equal((await h.store.takenStarts()).size, 1);
  });

  test('when the old reminder cannot be cancelled a pending reschedule request and its reply are kept', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await h.store.setStatus(booked.id, 'reschedule_requested');
    await h.store.setLastReply(booked.id, 'R', new Date('2026-12-01T10:00:00Z'));
    h.messenger.failCancel = true;
    const res = await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 500);
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.startsAt, booked.startsAt);
    assert.equal(stored.status, 'reschedule_requested');
    assert.equal(stored.lastReply, 'R');
    assert.equal(stored.reminderLeadMinutes, 1440);
  });

  test('when the new reminder cannot be scheduled nothing changes', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const original = (await h.store.get(booked.id))!;
    h.messenger.failSend.add('reminder');
    const res = await reschedule(h, booked.id, { startsAt: h.slot(5, 12) });
    assert.equal(res.status, 500);
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.startsAt, original.startsAt);
    assert.equal(stored.reminderMessageId, original.reminderMessageId);
    assert.deepEqual(h.messenger.cancels, []);
  });

  test('when the reschedule notice fails the move still stands and the error is returned', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    h.messenger.failSend.add('reschedule');
    const target = h.slot(5, 12);
    const res = await reschedule(h, booked.id, { startsAt: target });
    assert.equal(res.status, 200);
    assert.equal(res.body.startsAt, target);
    assert.ok(res.body.confirmationError);
  });
});

describe('staff cancel', () => {
  test('cancels the reminder, marks the booking cancelled and frees the slot', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const reminderId = (await h.store.get(booked.id))!.reminderMessageId!;
    const res = await cancel(h, booked.id);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
    assert.deepEqual(h.messenger.cancels, [reminderId]);
    assert.equal(h.messenger.of('cancellation').length, 1);
    assert.equal((await h.store.takenStarts()).size, 0);
    const rebooked = await h.book({ phone: '+14155550101', name: 'Sam Ortiz' });
    assert.equal(rebooked.status, 201);
  });

  test('cancelling twice is safe and sends nothing new', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await cancel(h, booked.id);
    const sends = h.messenger.sends.length;
    const cancels = h.messenger.cancels.length;
    const again = await cancel(h, booked.id);
    assert.equal(again.status, 200);
    assert.equal(again.body.status, 'cancelled');
    assert.equal(h.messenger.sends.length, sends);
    assert.equal(h.messenger.cancels.length, cancels);
  });

  test('an unknown id returns 404', async () => {
    const h = await createHarness();
    assert.equal((await cancel(h, 'missing')).status, 404);
  });

  test('when the reminder cannot be cancelled the booking stays active', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    h.messenger.failCancel = true;
    const res = await cancel(h, booked.id);
    assert.equal(res.status, 500);
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
    h.messenger.failCancel = false;
    assert.equal((await cancel(h, booked.id)).status, 200);
  });

  test('when the cancellation notice fails the booking is still cancelled', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    h.messenger.failSend.add('cancellation');
    const res = await cancel(h, booked.id);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
    assert.ok(res.body.confirmationError);
  });

  test('a cancelled booking is no longer found by a reply', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    await cancel(h, booked.id);
    assert.equal(await h.store.findUpcomingByPhone(booked.phone, new Date()), undefined);
  });

  test('ids with odd characters are handled', async () => {
    const h = await createHarness();
    assert.equal((await h.call('POST', '/api/admin/appointments/%E0%A4%A/cancel')).status, 404);
    assert.equal((await h.call('GET', '/api/bookings/%E0%A4%A')).status, 404);
    assert.equal((await h.call('POST', `/api/admin/appointments/${encodeURIComponent("x' OR '1'='1")}/cancel`)).status, 404);
  });
});

describe('status polling', () => {
  test('the admin list picks up statuses from Sent and survives a polling failure', async () => {
    const h = await createHarness();
    const booked = (await h.book()).body;
    const stored = (await h.store.get(booked.id))!;
    h.messenger.statuses.set(stored.reminderMessageId!, { status: 'scheduled', channel: 'sms' });
    const list = await h.call('GET', '/api/admin/appointments');
    assert.equal(list.status, 200);
    assert.equal(list.body[0].reminderStatus, 'scheduled');
    assert.equal(list.body[0].reminderChannel, 'sms');
    assert.equal(list.body[0].repliesPossible, true);

    h.messenger.status = async () => {
      throw new Error('Sent unavailable');
    };
    const again = await h.call('GET', '/api/admin/appointments');
    assert.equal(again.status, 200);
    assert.equal(again.body.length, 1);
  });

  test('in sandbox mode nothing is polled', async () => {
    const h = await createHarness({ SENT_SANDBOX: 'true' });
    await h.book();
    let polled = 0;
    h.messenger.status = async () => {
      polled++;
      return {};
    };
    await h.call('GET', '/api/admin/appointments');
    assert.equal(polled, 0);
  });
});
