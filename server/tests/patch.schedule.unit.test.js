'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseCron, validateSchedule, nextRun, describeSchedule } = require('../src/lib/patchSchedule');

// Local-time dates throughout (the schedule is in the server's time zone), so these hold in any time zone.
const L = (y, mo, d, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi, 0, 0);
const iso = (d) => (d ? [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes()].join('-') : null);

test('daily: later today, or tomorrow when the time has passed', () => {
  const s = { schedule_type: 'daily', schedule_time: '23:30' };
  assert.equal(iso(nextRun(s, L(2026, 12, 8, 10, 0))), '2026-12-8-23-30');
  assert.equal(iso(nextRun(s, L(2026, 12, 8, 23, 30))), '2026-12-9-23-30', 'exactly at the time = already fired');
  assert.equal(iso(nextRun(s, L(2026, 12, 31, 23, 45))), '2027-1-1-23-30', 'across the year');
});

test('weekly: the next chosen weekday', () => {
  const s = { schedule_type: 'weekly', schedule_days: [0, 3], schedule_time: '02:00' }; // Sunday and Wednesday
  assert.equal(iso(nextRun(s, L(2026, 12, 8, 12, 0))), '2026-12-9-2-0');   // Tue 8 Dec 2026 → Wed 9
  assert.equal(iso(nextRun(s, L(2026, 12, 9, 3, 0))), '2026-12-13-2-0');  // Wed after 02:00 → Sun 13
});

test('monthly: a day that does not exist in a short month falls to its last day', () => {
  const s = { schedule_type: 'monthly', schedule_dom: 31, schedule_time: '04:00' };
  assert.equal(iso(nextRun(s, L(2026, 1, 31, 5, 0))), '2026-2-28-4-0');
  assert.equal(iso(nextRun(s, L(2026, 2, 28, 5, 0))), '2026-3-31-4-0');
  assert.equal(iso(nextRun({ ...s, schedule_dom: 15 }, L(2026, 12, 20))), '2027-1-15-4-0');
});

test('once: only while it is in the future', () => {
  const at = L(2026, 12, 25, 3, 0).toISOString();
  assert.equal(iso(nextRun({ schedule_type: 'once', run_at: at }, L(2026, 12, 8))), '2026-12-25-3-0');
  assert.equal(nextRun({ schedule_type: 'once', run_at: at }, L(2026, 12, 26)), null);
});

test('cron: fields, steps, ranges, lists, and day-of-month OR day-of-week', () => {
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '*/15 * * * *' }, L(2026, 12, 8, 10, 7))), '2026-12-8-10-15');
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '0 3 * * 1-5' }, L(2026, 12, 11, 4, 0))), '2026-12-14-3-0'); // Fri → Mon
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '30 1 1,15 * *' }, L(2026, 12, 8))), '2026-12-15-1-30');
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '0 0 13 * 5' }, L(2026, 12, 8))), '2026-12-11-0-0', 'both restricted = either (Friday 11th comes before the 13th)');
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '0 5 * * 7' }, L(2026, 12, 8))), '2026-12-13-5-0', '7 is Sunday');
  assert.equal(iso(nextRun({ schedule_type: 'cron', cron: '0 0 30 2 *' }, L(2026, 12, 8))), null, 'a date that never exists');
});

test('cron and schedule validation', () => {
  for (const bad of ['', '* * * *', '* * * * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '* * * * 8', 'a b c d e', '*/0 * * * *', '5-1 * * * *', '1- * * * *']) {
    assert.ok(parseCron(bad).error, `"${bad}" must be refused`);
  }
  assert.ok(parseCron('0 */6 1-7 1,6 0').spec);
  const now = L(2026, 12, 8).getTime();
  assert.ok(validateSchedule({ schedule_type: 'hourly' }).error);
  assert.ok(validateSchedule({ schedule_type: 'daily', schedule_time: '24:00' }).error);
  assert.ok(validateSchedule({ schedule_type: 'daily', schedule_time: '9:00' }).error);
  assert.ok(validateSchedule({ schedule_type: 'weekly', schedule_time: '01:00', schedule_days: [] }).error);
  assert.ok(validateSchedule({ schedule_type: 'weekly', schedule_time: '01:00', schedule_days: [7] }).error);
  assert.ok(validateSchedule({ schedule_type: 'monthly', schedule_time: '01:00', schedule_dom: 0 }).error);
  assert.ok(validateSchedule({ schedule_type: 'once', run_at: 'soon' }, now).error);
  assert.ok(validateSchedule({ schedule_type: 'once', run_at: L(2026, 1, 1).toISOString() }, now).error, 'past');
  assert.deepEqual(validateSchedule({ schedule_type: 'once', run_at: L(2026, 12, 9).toISOString() }, now), {});
  assert.deepEqual(validateSchedule({ schedule_type: 'weekly', schedule_time: '01:00', schedule_days: [1, 2] }), {});
  assert.deepEqual(validateSchedule({ schedule_type: 'cron', cron: '0 3 * * 0' }), {});
});

test('descriptions', () => {
  assert.equal(describeSchedule({ schedule_type: 'daily', schedule_time: '03:00' }), 'Every day at 03:00');
  assert.equal(describeSchedule({ schedule_type: 'weekly', schedule_days: [3, 0], schedule_time: '02:00' }), 'Every Sun, Wed at 02:00');
  assert.equal(describeSchedule({ schedule_type: 'cron', cron: '0 3 * * 0' }), 'Cron: 0 3 * * 0');
});
