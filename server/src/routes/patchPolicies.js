'use strict';

const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const svc = require('../services/patchPolicyService');
const { validateSchedule, describeSchedule } = require('../lib/patchSchedule');

const router = express.Router();
router.use(requireAuth);

const ADMIN = requireRole('superadmin', 'admin');
const KEY_RE = /^(g:\d+:.{1,150}|m:\d+)$/;

function present(p) {
  const last = db.prepare('SELECT id, status, started_at, finished_at, summary, trigger FROM patch_policy_runs WHERE policy_id = ? ORDER BY id DESC LIMIT 1').get(p.id);
  return { ...p, schedule_text: describeSchedule(p), last_run: last ? { ...last, summary: safeJson(last.summary) } : null };
}
const safeJson = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };

/** Checks the whole policy (a create sends all of it, an update is merged with what is stored). Returns { error } or { values }. */
function validate(b, now = Date.now()) {
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 100) return { error: 'A name of 1 to 100 characters is required.' };
  const sched = validateSchedule({ schedule_type: b.schedule_type, run_at: b.run_at, schedule_time: b.schedule_time, schedule_days: b.schedule_days, schedule_dom: b.schedule_dom, cron: b.cron }, now);
  if (sched.error) return { error: sched.error };
  if (!['check', 'security', 'all'].includes(b.action)) return { error: 'action must be "check", "security" or "all".' };
  if (!['none', 'if_needed'].includes(b.restart)) return { error: 'restart must be "none" or "if_needed".' };
  if (b.action === 'check' && b.restart !== 'none') return { error: 'A policy that only checks cannot restart machines.' };
  if (!Number.isInteger(b.window_minutes) || b.window_minutes < 15 || b.window_minutes > 720) return { error: 'The window must be 15 to 720 minutes.' };
  if (!Number.isInteger(b.parallel) || b.parallel < 1 || b.parallel > 5) return { error: 'Machines at a time must be 1 to 5.' };
  if (!['all', 'selected'].includes(b.scope)) return { error: 'scope must be "all" or "selected".' };
  for (const k of ['include_targets', 'exclude_targets']) {
    if (!Array.isArray(b[k]) || b[k].length > 500 || b[k].some((x) => typeof x !== 'string' || !KEY_RE.test(x))) return { error: `${k} must be a list of machine keys.` };
  }
  if (b.scope === 'selected' && b.include_targets.length === 0) return { error: 'Choose at least one machine, or use "all machines".' };
  if (typeof b.enabled !== 'boolean') return { error: 'enabled must be true or false.' };
  return { values: { ...b, name } };
}

function row(v, by) {
  return {
    name: v.name, enabled: v.enabled ? 1 : 0, schedule_type: v.schedule_type, run_at: v.schedule_type === 'once' ? new Date(v.run_at).toISOString() : null,
    schedule_time: ['daily', 'weekly', 'monthly'].includes(v.schedule_type) ? v.schedule_time : null,
    schedule_days: v.schedule_type === 'weekly' ? JSON.stringify([...new Set(v.schedule_days)].sort()) : null,
    schedule_dom: v.schedule_type === 'monthly' ? v.schedule_dom : null, cron: v.schedule_type === 'cron' ? v.cron.trim() : null,
    action: v.action, restart: v.restart, window_minutes: v.window_minutes, parallel: v.parallel, scope: v.scope,
    include_targets: JSON.stringify(v.scope === 'selected' ? [...new Set(v.include_targets)] : []), exclude_targets: JSON.stringify(v.scope === 'all' ? [...new Set(v.exclude_targets)] : []),
    created_by: by,
  };
}

const defaults = { enabled: true, restart: 'none', window_minutes: 120, parallel: 2, scope: 'all', include_targets: [], exclude_targets: [] };

router.get('/meta', (req, res) => {
  res.json({ timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, utc_offset_minutes: -new Date().getTimezoneOffset(), server_time: new Date().toISOString() });
});

// Everything a policy could cover, live (slow: asks the hypervisors).
router.get('/targets', async (req, res) => {
  res.json(await svc.listTargets());
});

router.get('/runs', (req, res) => {
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 200);
  const rows = req.query.policy_id
    ? db.prepare('SELECT * FROM patch_policy_runs WHERE policy_id = ? ORDER BY id DESC LIMIT ?').all(req.query.policy_id, limit)
    : db.prepare('SELECT * FROM patch_policy_runs ORDER BY id DESC LIMIT ?').all(limit);
  res.json({ runs: rows.map((r) => ({ ...r, summary: safeJson(r.summary) })) });
});

router.get('/runs/:id', (req, res) => {
  const r = db.prepare('SELECT * FROM patch_policy_runs WHERE id = ?').get(req.params.id);
  if (!r) return res.status(404).json({ error: 'Not found' });
  res.json({ run: { ...r, summary: safeJson(r.summary) }, items: db.prepare('SELECT * FROM patch_policy_items WHERE policy_run_id = ? ORDER BY id').all(r.id) });
});

router.get('/', (req, res) => {
  res.json({ policies: db.prepare('SELECT * FROM patch_policies ORDER BY name COLLATE NOCASE').all().map((p) => present(svc.shapePolicy(p))) });
});

router.post('/', ADMIN, (req, res) => {
  const { error, values } = validate({ ...defaults, ...(req.body || {}) });
  if (error) return res.status(400).json({ error });
  const r = row(values, req.user.username);
  try {
    const id = db.prepare(`INSERT INTO patch_policies (name, enabled, schedule_type, run_at, schedule_time, schedule_days, schedule_dom, cron, action, restart, window_minutes, parallel, scope, include_targets, exclude_targets, created_by)
      VALUES (@name,@enabled,@schedule_type,@run_at,@schedule_time,@schedule_days,@schedule_dom,@cron,@action,@restart,@window_minutes,@parallel,@scope,@include_targets,@exclude_targets,@created_by)`).run(r).lastInsertRowid;
    db.prepare('UPDATE patch_policies SET next_run_at = ? WHERE id = ?').run(svc.computeNext(svc.getPolicy(id)), id);
    writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.policy_create', module: 'patch_management', entity_id: id, details: { name: r.name, schedule: r.schedule_type, action: r.action, restart: r.restart, scope: r.scope }, ip_address: req.ip });
    res.status(201).json({ policy: present(svc.getPolicy(id)) });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(409).json({ error: 'A policy with this name already exists.' });
    throw err;
  }
});

router.put('/:id', ADMIN, (req, res) => {
  const cur = svc.getPolicy(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found' });
  // A one-time policy that has already run can be switched back on only with a new date, so validation sees the merged result.
  const merged = { ...cur, ...(req.body || {}) };
  const touchesSchedule = ['schedule_type', 'run_at', 'schedule_time', 'schedule_days', 'schedule_dom', 'cron'].some((k) => req.body && req.body[k] !== undefined);
  // A finished one-time policy (its date has passed, it is switched off) can still be renamed; switching it on needs a new date.
  const { error, values } = validate(merged, !touchesSchedule && merged.enabled === false ? 0 : Date.now());
  if (error) return res.status(400).json({ error });
  const r = row(values, cur.created_by);
  try {
    db.prepare(`UPDATE patch_policies SET name=@name, enabled=@enabled, schedule_type=@schedule_type, run_at=@run_at, schedule_time=@schedule_time, schedule_days=@schedule_days, schedule_dom=@schedule_dom, cron=@cron,
      action=@action, restart=@restart, window_minutes=@window_minutes, parallel=@parallel, scope=@scope, include_targets=@include_targets, exclude_targets=@exclude_targets, updated_at=datetime('now') WHERE id=@id`).run({ ...r, id: cur.id });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(409).json({ error: 'A policy with this name already exists.' });
    throw err;
  }
  db.prepare('UPDATE patch_policies SET next_run_at = ? WHERE id = ?').run(svc.computeNext(svc.getPolicy(cur.id)), cur.id);
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.policy_update', module: 'patch_management', entity_id: cur.id, details: { name: r.name, enabled: !!r.enabled, schedule: r.schedule_type, action: r.action, restart: r.restart, scope: r.scope }, ip_address: req.ip });
  res.json({ policy: present(svc.getPolicy(cur.id)) });
});

router.delete('/:id', ADMIN, (req, res) => {
  const cur = svc.getPolicy(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM patch_policies WHERE id = ?').run(cur.id); // its results stay, without the link
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.policy_delete', module: 'patch_management', entity_id: cur.id, details: { name: cur.name }, ip_address: req.ip });
  res.json({ ok: true });
});

// Which machines the policy covers right now.
router.get('/:id/preview', async (req, res) => {
  const p = svc.getPolicy(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  const { targets, errors } = await svc.listTargets();
  res.json({ targets: svc.resolveTargets(p, targets).map((t) => ({ key: t.key, label: t.label, group: t.group })), errors });
});

// Run it now, as configured (an administrator doing this is the approval).
router.post('/:id/run', ADMIN, (req, res) => {
  const p = svc.getPolicy(req.params.id);
  if (!p) return res.status(404).json({ error: 'Not found' });
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.policy_run', module: 'patch_management', entity_id: p.id, details: { name: p.name, action: p.action, restart: p.restart }, ip_address: req.ip });
  res.json({ ok: true, message: 'The policy run was started.' });
  svc.runPolicy(p.id, { trigger: 'manual', by: req.user.username }).catch((e) => console.error('[patch] policy run failed:', e.message));
});

module.exports = router;
