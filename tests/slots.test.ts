import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { addDays, availableSlots, isRealDate, localDate, upcomingDays, zonedTime, type SlotRules } from '../src/slots';

const rules = (timezone: string, overrides: Partial<SlotRules> = {}): SlotRules => ({
  timezone,
  startHour: 9,
  endHour: 17,
  slotMinutes: 30,
  maxAdvanceDays: 14,
  minNoticeMinutes: 65,
  ...overrides,
});

const clock = (instant: Date, timeZone: string) =>
  new Intl.DateTimeFormat('en-GB', { timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).format(instant);

describe('slot grid', () => {
  const now = new Date('2026-12-01T12:00:00Z');

  test('the default day has sixteen half hour slots from 09:00 to 16:30 local time', () => {
    const slots = availableSlots('2026-12-03', rules('America/New_York'), new Set(), now);
    assert.equal(slots.length, 16);
    assert.equal(clock(slots[0]!, 'America/New_York'), '09:00');
    assert.equal(clock(slots.at(-1)!, 'America/New_York'), '16:30');
  });

  test('other slot lengths fit the window', () => {
    for (const [slotMinutes, expected] of [[10, 48], [15, 32], [20, 24], [30, 16], [45, 10], [60, 8]] as const) {
      assert.equal(availableSlots('2026-12-03', rules('UTC', { slotMinutes }), new Set(), now).length, expected, `${slotMinutes}`);
    }
  });

  test('a slot that would run past closing time is not offered', () => {
    const slots = availableSlots('2026-12-03', rules('UTC', { slotMinutes: 45, endHour: 10 }), new Set(), now);
    assert.deepEqual(slots.map((s) => clock(s, 'UTC')), ['09:00']);
  });

  test('taken slots are removed', () => {
    const all = availableSlots('2026-12-03', rules('UTC'), new Set(), now);
    const left = availableSlots('2026-12-03', rules('UTC'), new Set([all[3]!.toISOString()]), now);
    assert.equal(left.length, all.length - 1);
    assert.ok(!left.some((s) => s.getTime() === all[3]!.getTime()));
  });

  test('slots inside the minimum notice are removed', () => {
    const today = '2026-12-01';
    const slots = availableSlots(today, rules('UTC', { startHour: 0, endHour: 24 }), new Set(), now);
    assert.equal(clock(slots[0]!, 'UTC'), '13:30');
    assert.ok(slots[0]!.getTime() > now.getTime() + 65 * 60_000);
  });

  test('dates before today and past the advance window are empty', () => {
    assert.deepEqual(availableSlots('2026-11-30', rules('UTC'), new Set(), now), []);
    assert.equal(availableSlots('2026-12-15', rules('UTC'), new Set(), now).length, 16);
    assert.deepEqual(availableSlots('2026-12-16', rules('UTC'), new Set(), now), []);
    assert.deepEqual(availableSlots('not-a-date', rules('UTC'), new Set(), now), []);
  });
});

describe('time zones', () => {
  const zones: [string, string, string][] = [
    ['America/Los_Angeles', '2026-12-03', '2026-12-03T17:00:00.000Z'],
    ['America/New_York', '2026-12-03', '2026-12-03T14:00:00.000Z'],
    ['UTC', '2026-12-03', '2026-12-03T09:00:00.000Z'],
    ['Europe/London', '2026-07-03', '2026-07-03T08:00:00.000Z'],
    ['Europe/Berlin', '2026-12-03', '2026-12-03T08:00:00.000Z'],
    ['Asia/Kolkata', '2026-12-03', '2026-12-03T03:30:00.000Z'],
    ['Asia/Tokyo', '2026-12-03', '2026-12-03T00:00:00.000Z'],
    ['Australia/Sydney', '2026-12-03', '2026-12-02T22:00:00.000Z'],
    ['Pacific/Auckland', '2026-12-03', '2026-12-02T20:00:00.000Z'],
    ['Pacific/Kiritimati', '2026-12-03', '2026-12-02T19:00:00.000Z'],
    ['Pacific/Pago_Pago', '2026-12-03', '2026-12-03T20:00:00.000Z'],
  ];

  test('opening time maps to the right instant in many zones', () => {
    for (const [zone, date, expected] of zones) {
      assert.equal(zonedTime(date, 9, 0, zone).toISOString(), expected, zone);
      const now = new Date(`${date}T00:00:00Z`);
      now.setUTCDate(now.getUTCDate() - 2);
      const slots = availableSlots(date, rules(zone), new Set(), now);
      assert.equal(slots.length, 16, zone);
      assert.equal(slots[0]!.toISOString(), expected, zone);
      assert.equal(clock(slots[0]!, zone), '09:00', zone);
      assert.equal(clock(slots.at(-1)!, zone), '16:30', zone);
      assert.equal(localDate(slots[0]!, zone), date, zone);
    }
  });

  test('today is decided by the zone, not by UTC', () => {
    const now = new Date('2026-12-01T23:30:00Z');
    assert.equal(localDate(now, 'Pacific/Auckland'), '2026-12-02');
    assert.equal(localDate(now, 'America/Los_Angeles'), '2026-12-01');
    assert.deepEqual(availableSlots('2026-12-01', rules('Pacific/Auckland'), new Set(), now), []);
    assert.equal(availableSlots('2026-12-01', rules('America/Los_Angeles'), new Set(), now).length, 0);
    assert.equal(availableSlots('2026-12-02', rules('Pacific/Auckland'), new Set(), now).length, 6);
    assert.equal(availableSlots('2026-12-03', rules('Pacific/Auckland'), new Set(), now).length, 16);
    assert.deepEqual(upcomingDays(now, 'Pacific/Auckland', 3), ['2026-12-02', '2026-12-03', '2026-12-04']);
    assert.deepEqual(upcomingDays(now, 'America/Los_Angeles', 3), ['2026-12-01', '2026-12-02', '2026-12-03']);
  });
});

describe('daylight saving changes', () => {
  const allDay = (zone: string) => rules(zone, { startHour: 0, endHour: 24 });

  test('the spring forward day skips the missing hour', () => {
    const now = new Date('2027-03-10T12:00:00Z');
    const slots = availableSlots('2027-03-14', allDay('America/New_York'), new Set(), now);
    assert.equal(slots.length, 46);
    const clocks = slots.map((s) => clock(s, 'America/New_York'));
    assert.ok(!clocks.some((c) => c.startsWith('02:')));
    assert.equal(new Set(slots.map((s) => s.getTime())).size, 46);
    assert.equal(slots[0]!.toISOString(), '2027-03-14T05:00:00.000Z');
    assert.equal(slots.at(-1)!.toISOString(), '2027-03-15T03:30:00.000Z');
    for (const slot of slots) assert.equal(localDate(slot, 'America/New_York'), '2027-03-14');
  });

  test('the fall back day offers each local time once', () => {
    const now = new Date('2026-10-28T12:00:00Z');
    const slots = availableSlots('2026-11-01', allDay('America/New_York'), new Set(), now);
    assert.equal(slots.length, 48);
    assert.equal(new Set(slots.map((s) => s.getTime())).size, 48);
    const clocks = slots.map((s) => clock(s, 'America/New_York'));
    assert.equal(new Set(clocks).size, 48);
    assert.equal(slots[0]!.toISOString(), '2026-11-01T04:00:00.000Z');
    assert.equal(slots.at(-1)!.toISOString(), '2026-11-02T04:30:00.000Z');
    for (let i = 1; i < slots.length; i++) assert.ok(slots[i]!.getTime() > slots[i - 1]!.getTime());
  });

  test('business hours stay at the same local time before and after the change', () => {
    const now = new Date('2027-03-10T12:00:00Z');
    const before = availableSlots('2027-03-13', rules('America/New_York'), new Set(), now)[0]!;
    const after = availableSlots('2027-03-15', rules('America/New_York'), new Set(), now)[0]!;
    assert.equal(clock(before, 'America/New_York'), '09:00');
    assert.equal(clock(after, 'America/New_York'), '09:00');
    assert.equal(before.toISOString(), '2027-03-13T14:00:00.000Z');
    assert.equal(after.toISOString(), '2027-03-15T13:00:00.000Z');
  });

  test('the same holds in a zone that changes on a different date', () => {
    const now = new Date('2027-03-24T12:00:00Z');
    const slots = availableSlots('2027-03-28', allDay('Europe/London'), new Set(), now);
    assert.equal(slots.length, 46);
    assert.ok(!slots.map((s) => clock(s, 'Europe/London')).some((c) => c.startsWith('01:')));

    const southern = availableSlots('2026-10-04', allDay('Australia/Sydney'), new Set(), new Date('2026-10-01T00:00:00Z'));
    assert.equal(southern.length, 46);
    const autumn = availableSlots('2027-04-04', allDay('Australia/Sydney'), new Set(), new Date('2027-04-01T00:00:00Z'));
    assert.equal(autumn.length, 48);
    assert.equal(new Set(autumn.map((s) => s.getTime())).size, 48);
  });

  test('a half hour offset zone and a zone with a half hour change both keep a clean grid', () => {
    const lord = availableSlots('2026-10-04', allDay('Australia/Lord_Howe'), new Set(), new Date('2026-10-01T00:00:00Z'));
    assert.ok(lord.length >= 47 && lord.length <= 48);
    assert.equal(new Set(lord.map((s) => s.getTime())).size, lord.length);
    for (const slot of lord) assert.equal(localDate(slot, 'Australia/Lord_Howe'), '2026-10-04');
  });
});

describe('date helpers', () => {
  test('isRealDate checks calendar validity', () => {
    for (const ok of ['2026-02-28', '2028-02-29', '2026-12-31']) assert.equal(isRealDate(ok), true, ok);
    for (const bad of ['2026-02-29', '2026-04-31', '2026-00-10', '2026-13-01', '2026-1-1', '', 'abcd-ef-gh', '2026-01-01T00:00']) assert.equal(isRealDate(bad), false, bad);
  });

  test('addDays crosses month, year and leap day boundaries', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2028-02-28', 1), '2028-02-29');
    assert.equal(addDays('2027-03-01', -1), '2027-02-28');
    assert.equal(addDays('2026-12-01', 14), '2026-12-15');
  });
});
