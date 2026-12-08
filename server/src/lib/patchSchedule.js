'use strict';

// When a patch policy runs. Times are the SERVER's local time (the time zone of the machine InfraLoom runs on).
//   once     run_at (an instant)
//   daily    every day at HH:MM
//   weekly   on the chosen weekdays (0 = Sunday … 6 = Saturday) at HH:MM
//   monthly  on a day of the month (1-31; a month that is shorter uses its last day) at HH:MM
//   cron     a standard five-field expression: minute hour day-of-month month day-of-week

const TYPES = ['once', 'daily', 'weekly', 'monthly', 'cron'];
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** One cron field → sorted array of allowed numbers, or null when invalid. */
function parseField(text, min, max, { dow = false } = {}) {
  const out = new Set();
  for (const part of String(text).split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return null;
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (!Number.isInteger(step) || step < 1) return null;
    let lo; let hi;
    if (m[1] === '*') { lo = min; hi = max; }
    else if (m[1].includes('-')) { [lo, hi] = m[1].split('-').map(Number); }
    else { lo = Number(m[1]); hi = m[2] === undefined ? lo : max; }
    if (dow && hi === 7 && lo !== 7) { /* 7 = Sunday, allowed as the end of a range */ }
    const top = dow ? 7 : max;
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > top || lo > hi) return null;
    for (let v = lo; v <= hi; v += step) out.add(dow && v === 7 ? 0 : v);
  }
  return [...out].sort((a, b) => a - b);
}

/** Parses a cron expression. Returns { error } or { spec }. */
function parseCron(expr) {
  const f = String(expr || '').trim().split(/\s+/);
  if (f.length !== 5) return { error: 'A cron expression has five fields: minute hour day-of-month month day-of-week.' };
  const minute = parseField(f[0], 0, 59); const hour = parseField(f[1], 0, 23);
  const dom = parseField(f[2], 1, 31); const month = parseField(f[3], 1, 12); const dow = parseField(f[4], 0, 6, { dow: true });
  if (!minute || !hour || !dom || !month || !dow) return { error: 'The cron expression is not valid (use numbers, *, lists, ranges and steps).' };
  return { spec: { minute, hour, dom, month, dow, domAny: f[2] === '*', dowAny: f[4] === '*' } };
}

function cronMatches(spec, d) {
  if (!spec.minute.includes(d.getMinutes()) || !spec.hour.includes(d.getHours()) || !spec.month.includes(d.getMonth() + 1)) return false;
  const domOk = spec.dom.includes(d.getDate()); const dowOk = spec.dow.includes(d.getDay());
  if (spec.domAny && spec.dowAny) return true;
  if (spec.domAny) return dowOk;
  if (spec.dowAny) return domOk;
  return domOk || dowOk; // both restricted: either one, as cron does
}

function nextCron(spec, from) {
  const d = new Date(from.getTime()); d.setSeconds(0, 0); d.setMinutes(d.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) { if (cronMatches(spec, d)) return d; d.setMinutes(d.getMinutes() + 1); }
  return null;
}

const daysIn = (y, m) => new Date(y, m + 1, 0).getDate();

/** Checks a schedule. `s` = { schedule_type, run_at, schedule_time, schedule_days, schedule_dom, cron } → { error } or {}. */
function validateSchedule(s, now = Date.now()) {
  if (!TYPES.includes(s.schedule_type)) return { error: `schedule_type must be one of: ${TYPES.join(', ')}.` };
  if (s.schedule_type === 'once') {
    const t = Date.parse(s.run_at);
    if (typeof s.run_at !== 'string' || !Number.isFinite(t)) return { error: 'A date and time is required for a one-time run.' };
    if (t < now - 60000) return { error: 'The date and time is in the past.' };
    return {};
  }
  if (s.schedule_type === 'cron') { const c = parseCron(s.cron); return c.error ? { error: c.error } : {}; }
  if (typeof s.schedule_time !== 'string' || !TIME_RE.test(s.schedule_time)) return { error: 'A time of day (HH:MM) is required.' };
  if (s.schedule_type === 'weekly') {
    const d = s.schedule_days;
    if (!Array.isArray(d) || d.length === 0 || d.some((x) => !Number.isInteger(x) || x < 0 || x > 6)) return { error: 'Choose at least one weekday.' };
  }
  if (s.schedule_type === 'monthly') {
    if (!Number.isInteger(s.schedule_dom) || s.schedule_dom < 1 || s.schedule_dom > 31) return { error: 'The day of the month must be 1 to 31.' };
  }
  return {};
}

/** The next time after `from` (a Date) this schedule fires, as a Date, or null (a one-time run that has passed). */
function nextRun(s, from = new Date()) {
  if (s.schedule_type === 'once') { const t = new Date(s.run_at); return t.getTime() > from.getTime() ? t : null; }
  if (s.schedule_type === 'cron') { const c = parseCron(s.cron); return c.spec ? nextCron(c.spec, from) : null; }
  const [h, mi] = s.schedule_time.split(':').map(Number);
  for (let add = 0; add <= 400; add++) {
    const day = new Date(from.getFullYear(), from.getMonth(), from.getDate() + add, h, mi, 0, 0);
    if (day.getTime() <= from.getTime()) continue;
    if (s.schedule_type === 'daily') return day;
    if (s.schedule_type === 'weekly' && s.schedule_days.includes(day.getDay())) return day;
    if (s.schedule_type === 'monthly' && day.getDate() === Math.min(s.schedule_dom, daysIn(day.getFullYear(), day.getMonth()))) return day;
  }
  return null;
}

/** A schedule in words, for the list. */
function describeSchedule(s) {
  const names = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  switch (s.schedule_type) {
    case 'once': return `Once, ${new Date(s.run_at).toLocaleString()}`;
    case 'daily': return `Every day at ${s.schedule_time}`;
    case 'weekly': return `Every ${[...s.schedule_days].sort().map((d) => names[d]).join(', ')} at ${s.schedule_time}`;
    case 'monthly': return `Monthly on day ${s.schedule_dom} at ${s.schedule_time}`;
    default: return `Cron: ${s.cron}`;
  }
}

module.exports = { TYPES, parseCron, cronMatches, validateSchedule, nextRun, describeSchedule };
