import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { PHONE, createHarness, inbound, quietConsole } from './helpers';

const ROUNDS = 25;
const PARALLEL = 8;

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

describe('concurrent requests', () => {
  test(`${PARALLEL} identical booking requests create one booking`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const results = await Promise.all(Array.from({ length: PARALLEL }, () => h.book()));
      const stored = await h.store.list();
      const detail = `round ${round}: ${JSON.stringify(results.map((r) => [r.status, r.body.code ?? r.body.error]))}`;
      assert.equal(stored.length, 1, detail);
      assert.ok(results.some((r) => r.status === 201), detail);
      for (const result of results) {
        assert.ok(result.status === 201 || (result.status === 400 && result.body.code === 'slot_unavailable'), detail);
        if (result.status === 201) assert.equal(result.body.id, stored[0]!.id, detail);
      }
      assert.ok(stored[0]!.reminderMessageId, detail);
      assert.equal(h.messenger.of('reminder').length, 1, detail);
      assert.equal(h.messenger.cancels.length, 0, detail);
    }
  });

  test(`${PARALLEL} bookings for one slot with different phones create exactly one booking`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const results = await Promise.all(Array.from({ length: PARALLEL }, (_, i) => h.book({ phone: `+1415555020${i}`, name: `Guest ${String.fromCharCode(65 + i)}${String.fromCharCode(97 + i)}` })));
      const detail = `round ${round}: ${JSON.stringify(results.map((r) => [r.status, r.body.code ?? r.body.error]))}`;
      assert.equal(results.filter((r) => r.status === 201).length, 1, detail);
      const losers = results.filter((r) => r.status !== 201);
      assert.equal(losers.length, PARALLEL - 1, detail);
      for (const loser of losers) {
        assert.equal(loser.status, 400, detail);
        assert.equal(loser.body.code, 'slot_unavailable', detail);
      }
      const stored = await h.store.list();
      assert.equal(stored.length, 1, detail);
      assert.ok(stored[0]!.reminderMessageId, detail);
      assert.equal(h.messenger.of('reminder').length - h.messenger.cancels.length, 1, `live reminders, ${detail}`);
      assert.equal((await h.store.takenStarts()).size, 1, detail);
    }
  });

  test(`${PARALLEL} simultaneous C replies leave one stable confirmed status and a reply for each`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const booked = (await h.book()).body;
      const results = await Promise.all(Array.from({ length: PARALLEL }, () => h.webhook(inbound('C'))));
      const detail = `round ${round}`;
      for (const result of results) assert.deepEqual([result.status, result.body], [200, { received: true }], detail);
      assert.equal((await h.store.get(booked.id))!.status, 'confirmed', detail);
      const replies = h.messenger.of('reply');
      assert.equal(replies.length, PARALLEL, detail);
      for (const reply of replies) assert.match(reply.request.text!, /confirmed/, detail);
      assert.equal((await h.store.get(booked.id))!.status, 'confirmed', detail);
      assert.equal((await h.store.list()).length, 1, detail);
    }
  });

  test(`${PARALLEL} deliveries of the same event id are processed once`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const booked = (await h.book()).body;
      const results = await Promise.all(Array.from({ length: PARALLEL }, () => h.webhook(inbound('C'), { id: 'evt-same' })));
      const detail = `round ${round}`;
      assert.equal(results.filter((r) => r.body.duplicate !== true).length, 1, detail);
      assert.equal(h.messenger.of('reply').length, 1, detail);
      assert.equal((await h.store.get(booked.id))!.status, 'confirmed', detail);
    }
  });

  test(`${PARALLEL} simultaneous replies of mixed kinds leave a valid status`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const booked = (await h.book()).body;
      await Promise.all(Array.from({ length: PARALLEL }, (_, i) => h.webhook(inbound(i % 2 === 0 ? 'C' : 'R', {}, PHONE))));
      const status = (await h.store.get(booked.id))!.status;
      assert.ok(status === 'confirmed' || status === 'reschedule_requested', `round ${round}: ${status}`);
      assert.equal(h.messenger.of('reply').length, PARALLEL);
    }
  });

  test(`${PARALLEL} simultaneous bookings from one number for different slots stay within the limit`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const results = await Promise.all(Array.from({ length: PARALLEL }, (_, i) => h.book({ startsAt: h.slot(3, 10 + i) })));
      const created = results.filter((r) => r.status === 201).length;
      const detail = `round ${round}: ${JSON.stringify(results.map((r) => [r.status, r.body.error]))}`;
      assert.equal(created, 3, detail);
      assert.equal((await h.store.list()).length, 3, detail);
    }
  });

  test('two bookings moved to the same slot at once leave exactly one winner and no stray reminder', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const a = (await h.book({ startsAt: h.slot(3, 10) })).body;
      const b = (await h.book({ phone: '+14155550101', startsAt: h.slot(3, 12) })).body;
      const target = h.slot(5, 14);
      const move = (id: string) => h.call('POST', `/api/admin/appointments/${id}/reschedule`, { startsAt: target });
      const results = await Promise.all([move(a.id), move(b.id)]);
      const detail = `round ${round}: ${JSON.stringify(results.map((r) => [r.status, r.body.code ?? r.body.error]))}`;
      assert.equal(results.filter((r) => r.status === 200).length, 1, detail);
      assert.equal(results.filter((r) => r.status === 400 && r.body.code === 'slot_unavailable').length, 1, detail);
      const stored = await h.store.list();
      assert.equal(stored.filter((x) => x.startsAt === target).length, 1, detail);
      for (const appointment of stored) {
        assert.ok(!h.messenger.cancels.includes(appointment.reminderMessageId!), `live reminder was cancelled, ${detail}`);
      }
      const live = h.messenger.of('reminder').filter((r) => !h.messenger.cancels.includes(r.id));
      assert.equal(live.length, 2, `live reminders, ${detail}`);
    }
  });

  test(`${PARALLEL} simultaneous cancels end cancelled and free the slot`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const h = await createHarness();
      const booked = (await h.book()).body;
      const results = await Promise.all(Array.from({ length: PARALLEL }, () => h.call('POST', `/api/admin/appointments/${booked.id}/cancel`)));
      const detail = `round ${round}: ${JSON.stringify(results.map((r) => r.status))}`;
      for (const result of results) assert.equal(result.status, 200, detail);
      assert.equal((await h.store.get(booked.id))!.status, 'cancelled', detail);
      assert.equal(h.messenger.of('cancellation').length, 1, detail);
      assert.equal((await h.store.takenStarts()).size, 0, detail);
    }
  });
});
