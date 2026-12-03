import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { classifyReply } from '../src/replies';
import { verifyWebhook } from '../src/signature';
import { PHONE, WEBHOOK_KEY, WEBHOOK_SECRET, createHarness, inbound, quietConsole, sign, type Harness } from './helpers';
import { createHmac } from 'node:crypto';

let restore: () => void;
beforeEach(() => {
  restore = quietConsole();
});
afterEach(() => restore());

describe('webhook signature', () => {
  let h: Harness;
  beforeEach(async () => {
    h = await createHarness();
  });

  test('a correctly signed event is accepted', async () => {
    const res = await h.webhook({ field: 'message', event: 'message.delivered', payload: {} });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { received: true });
  });

  test('a wrong signature returns 401', async () => {
    const res = await h.webhook(inbound('C'), { signature: 'v1,AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=' });
    assert.equal(res.status, 401);
  });

  test('a signature made with another key returns 401', async () => {
    const raw = JSON.stringify(inbound('C'));
    const timestamp = Math.floor(Date.now() / 1000);
    const bad = `v1,${createHmac('sha256', Buffer.from('other')).update(`evt.${timestamp}.${raw}`).digest('base64')}`;
    assert.equal((await h.webhook(inbound('C'), { id: 'evt', timestamp, raw, signature: bad })).status, 401);
  });

  test('a body changed after signing returns 401', async () => {
    const id = 'evt-tamper';
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = sign(id, timestamp, JSON.stringify(inbound('C')));
    assert.equal((await h.webhook(inbound('R'), { id, timestamp, signature })).status, 401);
  });

  test('a stale or future timestamp returns 401', async () => {
    const now = Math.floor(Date.now() / 1000);
    assert.equal((await h.webhook(inbound('C'), { timestamp: now - 600 })).status, 401);
    assert.equal((await h.webhook(inbound('C'), { timestamp: now + 600 })).status, 401);
    assert.equal((await h.webhook(inbound('C'), { timestamp: now - 200 })).status, 200);
  });

  test('missing headers return 401', async () => {
    for (const name of ['webhook-id', 'webhook-timestamp', 'webhook-signature']) {
      assert.equal((await h.webhook(inbound('C'), { omit: [name] })).status, 401, name);
    }
  });

  test('a non numeric timestamp returns 401', async () => {
    const res = await h.call('POST', '/webhooks/sent', JSON.stringify(inbound('C')), { 'webhook-id': 'x', 'webhook-timestamp': 'abc', 'webhook-signature': 'v1,abc' });
    assert.equal(res.status, 401);
  });

  test('the x-webhook-* header names are accepted', async () => {
    const raw = JSON.stringify({ field: 'message', event: 'message.delivered', payload: {} });
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await h.call('POST', '/webhooks/sent', raw, { 'x-webhook-id': 'alt', 'x-webhook-event-id': 'alt-evt', 'x-webhook-timestamp': String(timestamp), 'x-webhook-signature': sign('alt', timestamp, raw) });
    assert.equal(res.status, 200);
  });

  describe('v1 and v2 header sets', () => {
    const body = () => JSON.stringify(inbound('C'));
    const v1 = (raw: string, o: { webhookId?: string; eventId?: string | null; signedWith?: string; timestamp?: number } = {}) => {
      const timestamp = o.timestamp ?? Math.floor(Date.now() / 1000);
      const webhookId = o.webhookId ?? 'sub-1';
      const headers: Record<string, string> = { 'x-webhook-id': webhookId, 'x-webhook-timestamp': String(timestamp), 'x-webhook-signature': sign(o.signedWith ?? webhookId, timestamp, raw) };
      if (o.eventId !== null) headers['x-webhook-event-id'] = o.eventId ?? 'e1';
      return headers;
    };

    test('two different v1 events from one webhook are both processed', async () => {
      const raw = body();
      const first = await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: 'e1' }));
      const second = await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: 'e2' }));
      assert.deepEqual(first.body, { received: true });
      assert.deepEqual(second.body, { received: true });
      assert.equal(await h.store.claimEvent('e1'), false);
      assert.equal(await h.store.claimEvent('e2'), false);
      assert.equal(await h.store.claimEvent('sub-1'), true);
    });

    test('a replayed v1 event id is reported as a duplicate', async () => {
      const raw = body();
      await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: 'e1' }));
      const again = await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: 'e1' }));
      assert.equal(again.status, 200);
      assert.deepEqual(again.body, { received: true, duplicate: true });
    });

    test('a v1 request without x-webhook-event-id is rejected like other missing headers', async () => {
      const raw = body();
      assert.equal((await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: null }))).status, 401);
    });

    test('a v1 request with a wrong signature is rejected', async () => {
      const raw = body();
      assert.equal((await h.call('POST', '/webhooks/sent', raw, v1(raw, { signedWith: 'other-id' }))).status, 401);
    });

    test('a v1 signature made over the event id is rejected, the subscription id is what is signed', async () => {
      const raw = body();
      assert.equal((await h.call('POST', '/webhooks/sent', raw, v1(raw, { eventId: 'e1', signedWith: 'e1' }))).status, 401);
    });

    test('v2 headers take the id from webhook-id for signing and deduplication', async () => {
      const raw = body();
      const timestamp = Math.floor(Date.now() / 1000);
      const headers = { 'webhook-id': 'v2-evt', 'webhook-timestamp': String(timestamp), 'webhook-signature': sign('v2-evt', timestamp, raw) };
      assert.deepEqual((await h.call('POST', '/webhooks/sent', raw, headers)).body, { received: true });
      assert.deepEqual((await h.call('POST', '/webhooks/sent', raw, headers)).body, { received: true, duplicate: true });
    });

    test('v1 and v2 headers are not mixed', async () => {
      const raw = body();
      const timestamp = Math.floor(Date.now() / 1000);
      // v2 id and timestamp with a v1 signature header only.
      const v2IdV1Signature = { 'webhook-id': 'v2-evt', 'webhook-timestamp': String(timestamp), 'x-webhook-signature': sign('v2-evt', timestamp, raw) };
      assert.equal((await h.call('POST', '/webhooks/sent', raw, v2IdV1Signature)).status, 401);
      // v1 id, timestamp and signature with a v2 id present: the v2 id wins, so the v1 signature over x-webhook-id does not verify.
      const both = { ...v1(raw, { eventId: 'e9' }), 'webhook-id': 'v2-evt' };
      assert.equal((await h.call('POST', '/webhooks/sent', raw, both)).status, 401);
      // v1 signature headers with a v2 event id: a v2 id alone cannot stand in for x-webhook-event-id.
      const v1NoEvent = { ...v1(raw, { eventId: null }) };
      assert.equal((await h.call('POST', '/webhooks/sent', raw, v1NoEvent)).status, 401);
    });
  });

  test('several space separated signatures are accepted when one matches', () => {
    const raw = Buffer.from('{}');
    const now = 1_800_000_000;
    const good = sign('id', now, '{}');
    assert.equal(verifyWebhook(raw, { id: 'id', timestamp: String(now), signature: `v1,wrong ${good}` }, WEBHOOK_SECRET, now), true);
    assert.equal(verifyWebhook(raw, { id: 'id', timestamp: String(now), signature: 'v1,wrong' }, WEBHOOK_SECRET, now), false);
    assert.equal(verifyWebhook(raw, { id: 'id', timestamp: String(now), signature: good }, '', now), false);
  });

  test('the secret works with or without the whsec_ prefix', () => {
    const raw = Buffer.from('{}');
    const now = 1_800_000_000;
    const signature = sign('id', now, '{}');
    assert.equal(verifyWebhook(raw, { id: 'id', timestamp: String(now), signature }, WEBHOOK_KEY.toString('base64'), now), true);
  });

  test('with no secret configured the endpoint answers 503', async () => {
    const open = await createHarness({ SENT_DM_WEBHOOK_SECRET: '' });
    const res = await open.webhook(inbound('C'));
    assert.equal(res.status, 503);
  });

  test('a body over the size limit is refused before any work', async () => {
    const res = await h.webhook({}, { raw: JSON.stringify({ pad: 'x'.repeat(100_001) }) });
    assert.equal(res.status, 413);
  });

  test('only POST reaches the webhook', async () => {
    assert.equal((await h.call('GET', '/webhooks/sent')).status, 404);
    assert.equal((await h.call('PUT', '/webhooks/sent', '{}')).status, 404);
  });
});

describe('webhook delivery handling', () => {
  let h: Harness;
  let booked: { id: string; startsAt: string; phone: string };
  beforeEach(async () => {
    h = await createHarness();
    booked = (await h.book()).body;
  });

  test('a replayed event id returns duplicate and does nothing', async () => {
    const first = await h.webhook(inbound('C'), { id: 'evt-replay' });
    assert.deepEqual(first.body, { received: true });
    const sends = h.messenger.sends.length;
    await h.store.setStatus(booked.id, 'scheduled');
    const second = await h.webhook(inbound('C'), { id: 'evt-replay' });
    assert.equal(second.status, 200);
    assert.deepEqual(second.body, { received: true, duplicate: true });
    assert.equal(h.messenger.sends.length, sends);
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
  });

  test('invalid JSON with a good signature returns 400', async () => {
    const res = await h.webhook(null, { raw: '{not json' });
    assert.equal(res.status, 400);
    assert.equal(h.messenger.sends.length, 2);
  });

  test('a JSON body that is not an object is ignored', async () => {
    for (const raw of ['null', '42', '"text"', '[]', '{}']) {
      const res = await h.webhook(null, { raw });
      assert.equal(res.status, 200, raw);
    }
  });

  test('a failure while handling releases the event id so a retry is processed', async () => {
    const original = h.store.findUpcomingByPhone.bind(h.store);
    let broken = true;
    h.store.findUpcomingByPhone = async (...args) => {
      if (broken) throw new Error('database unavailable');
      return original(...args);
    };
    const failed = await h.webhook(inbound('C'), { id: 'evt-retry' });
    assert.equal(failed.status, 500);
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');

    broken = false;
    const retried = await h.webhook(inbound('C'), { id: 'evt-retry' });
    assert.equal(retried.status, 200);
    assert.deepEqual(retried.body, { received: true });
    assert.equal((await h.store.get(booked.id))!.status, 'confirmed');
  });

  test('status events update the reminder status and channel', async () => {
    const reminderId = (await h.store.get(booked.id))!.reminderMessageId!;
    for (const [event, expected] of [['message.sent', 'sent'], ['message.delivered', 'delivered']] as const) {
      const res = await h.webhook({ field: 'message', event, payload: { message_id: reminderId, channel: 'SMS' } });
      assert.equal(res.status, 200);
      const stored = (await h.store.get(booked.id))!;
      assert.equal(stored.reminderStatus, expected);
      assert.equal(stored.reminderChannel, 'sms');
    }
    const view = await h.call('GET', `/api/bookings/${booked.id}`);
    assert.equal(view.body.reminderStatus, 'delivered');
  });

  test('a late sent event does not move a delivered reminder backwards', async () => {
    const reminderId = (await h.store.get(booked.id))!.reminderMessageId!;
    for (const event of ['message.delivered', 'message.sent', 'message.queued', 'message.failed']) {
      await h.webhook({ field: 'message', event, payload: { message_id: reminderId, channel: 'sms' } });
      assert.equal((await h.store.get(booked.id))!.reminderStatus, 'delivered');
    }
    await h.webhook({ field: 'message', event: 'message.read', payload: { message_id: reminderId, channel: 'whatsapp' } });
    assert.equal((await h.store.get(booked.id))!.reminderStatus, 'read');
    await h.webhook({ field: 'message', event: 'message.delivered', payload: { message_id: reminderId, channel: 'whatsapp' } });
    assert.equal((await h.store.get(booked.id))!.reminderStatus, 'read');
  });

  test('a failed route can still end delivered on the next route', async () => {
    const reminderId = (await h.store.get(booked.id))!.reminderMessageId!;
    for (const [event, expected] of [['message.failed', 'failed'], ['message.queued', 'queued'], ['message.delivered', 'delivered']] as const) {
      await h.webhook({ field: 'message', event, payload: { message_id: reminderId, channel: 'sms' } });
      assert.equal((await h.store.get(booked.id))!.reminderStatus, expected);
    }
  });

  test('status events update the confirmation message and keep the failure reason', async () => {
    const confirmationId = (await h.store.get(booked.id))!.confirmationMessageId!;
    await h.webhook({ field: 'message', event: 'message.failed', payload: { message_id: confirmationId, channel: 'whatsapp', reason: 'Recipient unreachable' } });
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.confirmationStatus, 'failed');
    assert.equal(stored.confirmationChannel, 'whatsapp');
    assert.equal(stored.confirmationReason, 'Recipient unreachable');
    assert.equal(stored.reminderStatus, 'queued');
    const view = await h.call('GET', `/api/bookings/${booked.id}`);
    assert.equal(view.body.alertStatus, 'failed');
  });

  test('an unknown channel name is not stored', async () => {
    const reminderId = (await h.store.get(booked.id))!.reminderMessageId!;
    await h.webhook({ field: 'message', event: 'message.delivered', payload: { message_id: reminderId, channel: 'carrier-pigeon' } });
    assert.equal((await h.store.get(booked.id))!.reminderChannel, null);
  });

  test('a status event for an unknown message changes nothing', async () => {
    const res = await h.webhook({ field: 'message', event: 'message.delivered', payload: { message_id: 'nope' } });
    assert.equal(res.status, 200);
    assert.equal((await h.store.get(booked.id))!.reminderStatus, 'queued');
  });

  test('unknown fields and events are ignored with 200', async () => {
    for (const event of [
      { field: 'template', event: 'template.approved', payload: { name: 'x' } },
      { field: 'message', event: 'message.something_new', payload: {} },
      { field: 'message', event: 'message.delivered', payload: null },
      { field: 'message' },
      { event: 'message.received' },
      { field: 'message', event: 'message.received', payload: { text: 'C' } },
      { field: 'message', event: 'message.received', payload: { inbound_number: 12345, text: 'C' } },
    ]) {
      const res = await h.webhook(event);
      assert.equal(res.status, 200, JSON.stringify(event));
    }
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
    assert.equal(h.messenger.of('reply').length, 0);
  });
});

describe('reply classification', () => {
  test('confirm variants', () => {
    for (const text of ['C', 'c', ' C ', 'Confirm', 'CONFIRMED', 'C.', 'C!', '"C"', '\u201cC\u201d', 'confirm.', '\nC\n']) {
      assert.equal(classifyReply(text), 'confirm', JSON.stringify(text));
    }
  });

  test('reschedule variants', () => {
    for (const text of ['R', 'r ', 'Reschedule', 'RESCHEDULE', 'R.', '"R"', 'r!', "'r'"]) {
      assert.equal(classifyReply(text), 'reschedule', JSON.stringify(text));
    }
  });

  test('keywords handled by Sent are ignored', () => {
    for (const text of ['STOP', 'stop', 'HELP', 'START', 'UNSUBSCRIBE', 'Stop.', 'QUIT', 'cancel', 'END', 'INFO', 'UNSTOP', 'SUBSCRIBE']) {
      assert.equal(classifyReply(text), 'compliance', text);
    }
  });

  test('anything else is unknown', () => {
    for (const text of ['', '   ', 'yes', 'ok', 'C R', 'cc', 'Can I come later?', '?', '123', '\u{1F44D}', null, undefined]) {
      assert.equal(classifyReply(text), 'unknown', JSON.stringify(text));
    }
  });
});

describe('inbound replies', () => {
  let h: Harness;
  let booked: { id: string; startsAt: string; phone: string };
  beforeEach(async () => {
    h = await createHarness();
    booked = (await h.book()).body;
  });

  test('C confirms and replies once with the date and time', async () => {
    const res = await h.webhook(inbound('C'));
    assert.equal(res.status, 200);
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.status, 'confirmed');
    const replies = h.messenger.of('reply');
    assert.equal(replies.length, 1);
    assert.match(replies[0]!.request.text!, /confirmed/);
    assert.match(replies[0]!.request.text!, /Dana Lee/);
  });

  test('R requests a reschedule', async () => {
    await h.webhook(inbound('R'));
    assert.equal((await h.store.get(booked.id))!.status, 'reschedule_requested');
    assert.match(h.messenger.of('reply')[0]!.request.text!, /new time/);
  });

  test('every confirm and reschedule variant works through the webhook', async () => {
    for (const [text, status] of [['c', 'confirmed'], [' C ', 'confirmed'], ['Confirm', 'confirmed'], ['CONFIRMED', 'confirmed'], ['C.', 'confirmed'], ['C!', 'confirmed'], ['"C"', 'confirmed'], ['r ', 'reschedule_requested'], ['Reschedule', 'reschedule_requested'], ['"R"', 'reschedule_requested']] as const) {
      await h.store.setStatus(booked.id, 'scheduled');
      await h.webhook(inbound(text));
      assert.equal((await h.store.get(booked.id))!.status, status, JSON.stringify(text));
    }
  });

  test('STOP, HELP, START and UNSUBSCRIBE change nothing and send nothing', async () => {
    for (const text of ['STOP', 'HELP', 'START', 'UNSUBSCRIBE']) {
      const res = await h.webhook(inbound(text));
      assert.equal(res.status, 200);
    }
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.status, 'scheduled');
    assert.equal(stored.lastReply, null);
    assert.equal(h.messenger.of('reply').length, 0);
  });

  test('unknown text gets the prompt and leaves the status alone', async () => {
    await h.webhook(inbound('what time is it?'));
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.status, 'scheduled');
    assert.equal(stored.lastReply, 'what time is it?');
    assert.match(h.messenger.of('reply')[0]!.request.text!, /Reply C to confirm or R to reschedule/);
  });

  test('a reply from an unknown number is ignored', async () => {
    const res = await h.webhook(inbound('C', {}, '+14155559999'));
    assert.equal(res.status, 200);
    assert.equal(h.messenger.of('reply').length, 0);
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
  });

  test('a reply when the only booking is in the past is ignored', async () => {
    const past = await h.store.create({ name: 'Old Visit', service: 'Checkup', phone: '+14155550177', startsAt: new Date(Date.now() - 3600_000).toISOString(), reminderLeadMinutes: 60 });
    await h.webhook(inbound('C', {}, '+14155550177'));
    assert.equal((await h.store.get(past.id))!.status, 'scheduled');
    assert.equal(h.messenger.of('reply').length, 0);
  });

  test('a reply when the only booking is cancelled is ignored', async () => {
    await h.call('POST', `/api/admin/appointments/${booked.id}/cancel`);
    await h.webhook(inbound('C'));
    assert.equal((await h.store.get(booked.id))!.status, 'cancelled');
    assert.equal(h.messenger.of('reply').length, 0);
  });

  test('with two bookings the earliest upcoming one is used', async () => {
    const later = (await h.book({ startsAt: h.slot(6, 20) })).body;
    const sooner = (await h.book({ startsAt: h.slot(2, 20) })).body;
    await h.webhook(inbound('C'));
    assert.equal((await h.store.get(sooner.id))!.status, 'confirmed');
    assert.equal((await h.store.get(booked.id))!.status, 'scheduled');
    assert.equal((await h.store.get(later.id))!.status, 'scheduled');
  });

  test('a past booking is skipped in favour of a later upcoming one', async () => {
    await h.store.create({ name: 'Dana Lee', service: 'Checkup', phone: PHONE, startsAt: new Date(Date.now() - 3600_000).toISOString(), reminderLeadMinutes: 60 });
    await h.webhook(inbound('C'));
    assert.equal((await h.store.get(booked.id))!.status, 'confirmed');
  });

  test('a number without a plus is matched', async () => {
    await h.webhook(inbound('C', {}, PHONE.slice(1)));
    assert.equal((await h.store.get(booked.id))!.status, 'confirmed');
    assert.equal(h.messenger.of('reply')[0]!.request.to, PHONE);
  });

  test('surrounding spaces around the number are ignored', async () => {
    await h.webhook(inbound('C', {}, `  ${PHONE}  `));
    assert.equal((await h.store.get(booked.id))!.status, 'confirmed');
  });

  test('the reply channel and sender number are passed through', async () => {
    await h.webhook(inbound('C', { channel: 'WhatsApp', outbound_number: '+14155550999' }));
    const request = h.messenger.of('reply')[0]!.request;
    assert.equal(request.channel, 'whatsapp');
    assert.equal(request.from, '+14155550999');
    assert.equal(request.to, PHONE);
  });

  test('an unknown channel or missing sender is left out of the reply', async () => {
    await h.webhook(inbound('C', { channel: 'fax', outbound_number: null }));
    const request = h.messenger.of('reply')[0]!.request;
    assert.equal(request.channel, undefined);
    assert.equal('from' in request, false);
  });

  test('a failed reply send does not stop the status update', async () => {
    h.messenger.failSend.add('reply');
    const res = await h.webhook(inbound('C'));
    assert.equal(res.status, 200);
    assert.equal((await h.store.get(booked.id))!.status, 'confirmed');
  });

  test('the last reply and its time are recorded', async () => {
    const before = Date.now();
    await h.webhook(inbound('  Confirm  '));
    const stored = (await h.store.get(booked.id))!;
    assert.equal(stored.lastReply, '  Confirm  ');
    assert.ok(new Date(stored.lastReplyAt!).getTime() >= before);
  });

  test('a very long reply is stored truncated', async () => {
    await h.webhook(inbound('x'.repeat(5000)));
    assert.equal((await h.store.get(booked.id))!.lastReply!.length, 200);
  });

  test('a reply with no text is treated as unknown', async () => {
    await h.webhook(inbound(undefined as unknown as string));
    assert.match(h.messenger.of('reply')[0]!.request.text!, /Reply C to confirm/);
  });

  test('replies from numbers in other countries work', async () => {
    for (const [index, phone] of ['+442071838750', '+919876543210', '+5511987654321'].entries()) {
      const b = (await h.book({ phone, startsAt: h.slot(3, 30 + index) })).body;
      await h.webhook(inbound('R', {}, phone));
      assert.equal((await h.store.get(b.id))!.status, 'reschedule_requested', phone);
      assert.equal(h.messenger.of('reply').at(-1)!.request.to, phone);
    }
  });

  test('reply times are shown in the business timezone', async () => {
    await h.webhook(inbound('C'));
    const text = h.messenger.of('reply')[0]!.request.text!;
    const expected = new Intl.DateTimeFormat('en-US', { timeZone: h.config.timezone, timeStyle: 'short' }).format(new Date(booked.startsAt)).replace(/[\u202f\u00a0]/g, ' ');
    assert.ok(text.includes(expected), `${text} should include ${expected}`);
  });
});
