'use strict';

// Scheduled patching. A policy says WHEN (once, daily, weekly, monthly, cron), WHAT (check only, security updates, everything), whether to
// restart, how long the window is, how many machines at a time, and which machines. At its time the policy checks every machine and, for
// "security" and "all", installs — a policy saved by an administrator counts as the approval a manual run needs from one.
//
//   - A machine whose turn comes after the window has closed is skipped, never started late.
//   - "security" is only known for Debian/Ubuntu and Windows; other systems are skipped with a note rather than patched with everything.
//   - A run that is more than 10 minutes late (InfraLoom was off) is recorded as missed and not done.
//   - A machine that is already being patched or restarted is skipped.

const db = require('../db/database');
const patchService = require('./patchService');
const restartService = require('./patchRestartService');
const proxmox = require('../lib/proxmoxClient');
const hyperv = require('../lib/hypervClient');
const { itemId } = require('../lib/patchSelect');
const { nextRun } = require('../lib/patchSchedule');

const MISFIRE_MS = 10 * 60 * 1000;
const TICK_MS = 30 * 1000;
const RESTART_WAIT_MS = 35 * 60 * 1000;
const SECURITY_OS = ['debian', 'windows'];
const running = new Set(); // policy ids being run by this process

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parseJson = (v, d) => { try { return v ? JSON.parse(v) : d; } catch { return d; } };
const iso = (d) => (d ? d.toISOString() : null);

/** The policy as stored, with its JSON columns parsed. */
function shapePolicy(p) {
  return {
    ...p, enabled: !!p.enabled, schedule_days: parseJson(p.schedule_days, null),
    include_targets: parseJson(p.include_targets, []), exclude_targets: parseJson(p.exclude_targets, []),
  };
}
const getPolicy = (id) => { const r = db.prepare('SELECT * FROM patch_policies WHERE id = ?').get(id); return r ? shapePolicy(r) : null; };

/** When a policy fires next (ISO), counting from `from`; null when disabled or finished. */
function computeNext(policy, from = new Date()) {
  if (!policy.enabled) return null;
  return iso(nextRun({ ...policy, schedule_days: policy.schedule_days }, from));
}

// ── what a policy can patch ───────────────────────────────────────────────────────────────────────────────────────────
const guestKey = (connId, node, type, vmid) => `g:${connId}:${node}:${type}:${vmid}`;
const machineKey = (id) => `m:${id}`;

/** Every machine InfraLoom can patch right now: the running guests of Proxmox and Hyper-V connections, and the standalone computers. */
async function listTargets() {
  const targets = []; const errors = [];
  for (const conn of db.prepare('SELECT * FROM hypervisor_connections WHERE enabled = 1').all()) {
    try {
      if (conn.type === 'proxmox') {
        for (const n of await proxmox.fetchNodesSummary(conn)) {
          if (n.status !== 'online') continue;
          for (const g of (await proxmox.listGuestsBasic(conn, n.node)).filter((x) => x.status === 'running')) {
            targets.push({ key: guestKey(conn.id, n.node, g.type, g.vmid), kind: 'guest', connectionId: conn.id, node: n.node, type: g.type, vmid: String(g.vmid), name: g.name, ip: g.ip, os: g.os, label: g.name || `#${g.vmid}`, group: `${conn.name} / ${n.node}` });
          }
        }
      } else if (conn.type === 'hyperv') {
        const sum = await hyperv.fetchNodesSummary(conn);
        if (sum[0] && sum[0].status === 'online') {
          for (const vm of (await hyperv.fetchNodeDetail(conn)).vms.filter((x) => x.status === 'running')) {
            targets.push({ key: guestKey(conn.id, 'host', 'vm', vm.vmid), kind: 'guest', connectionId: conn.id, node: 'host', type: 'vm', vmid: String(vm.vmid), name: vm.name, ip: vm.ip, os: vm.os, label: vm.name, group: conn.name });
          }
        }
      }
    } catch (err) { errors.push({ connection: conn.name, error: err.message }); }
  }
  for (const m of db.prepare("SELECT * FROM machines WHERE os_family = 'windows' AND connection = 'winrm' ORDER BY name COLLATE NOCASE").all()) {
    targets.push({ key: machineKey(m.id), kind: 'machine', machineId: m.id, name: m.name, ip: m.host, label: m.name, group: 'Standalone computers' });
  }
  return { targets, errors };
}

/** Which of `all` the policy covers. */
function resolveTargets(policy, all) {
  if (policy.scope === 'selected') { const inc = new Set(policy.include_targets); return all.filter((t) => inc.has(t.key)); }
  const exc = new Set(policy.exclude_targets);
  return all.filter((t) => !exc.has(t.key));
}

// ── one machine ──────────────────────────────────────────────────────────────────────────────────────────────────────
function busy(t) {
  const q = t.kind === 'machine'
    ? db.prepare("SELECT id FROM patch_runs WHERE machine_id = ? AND (status = 'running' OR restart_state IN ('scheduled','running','waiting'))").get(t.machineId)
    : db.prepare("SELECT id FROM patch_runs WHERE connection_id = ? AND node = ? AND vmid = ? AND (status = 'running' OR restart_state IN ('scheduled','running','waiting'))").get(t.connectionId, t.node, t.vmid);
  return !!q;
}

function defaultDryRun(t, by) {
  if (t.kind === 'machine') {
    return patchService.runDryRun({ machineId: t.machineId, node: 'machine', guestType: 'machine', vmid: String(t.machineId), vmName: t.name, guestHost: t.ip, triggeredBy: by });
  }
  const conn = db.prepare('SELECT * FROM hypervisor_connections WHERE id = ?').get(t.connectionId);
  if (!conn) throw new Error('The hypervisor connection no longer exists');
  return patchService.runDryRun({ connectionId: conn.id, conn, node: t.node, guestType: t.type, vmid: t.vmid, vmName: t.name, guestHost: t.ip, hintOs: t.os, triggeredBy: by });
}

async function waitForRestart(runId, { sleepFn = sleep, pollMs = 3000, maxMs = RESTART_WAIT_MS } = {}) {
  const until = Date.now() + maxMs;
  for (;;) {
    const r = db.prepare('SELECT restart_state, restart_note FROM patch_runs WHERE id = ?').get(runId);
    if (r && ['done', 'failed', 'missed', 'cancelled'].includes(r.restart_state)) return r;
    if (Date.now() > until) return { restart_state: 'failed', restart_note: 'Gave up waiting for the restart to finish.' };
    await sleepFn(pollMs);
  }
}

/** Checks one machine and does what the policy says. Returns { outcome, note, patchRunId }. Never throws. */
async function processTarget(policy, t, ctx, deps) {
  const by = `policy:${policy.name}`;
  let runId = null;
  try {
    if (Date.now() > ctx.deadline) return { outcome: 'skipped', note: 'The window was over before its turn came.' };
    if (busy(t)) return { outcome: 'skipped', note: 'Already being patched or restarted.' };
    const run = await (deps.dryRun || defaultDryRun)(t, by);
    runId = run.id;
    const packages = parseJson(run.packages_affected, []);
    if (run.status === 'up_to_date' || packages.length === 0) return { outcome: 'up_to_date', note: null, patchRunId: runId };
    if (policy.action === 'check') return { outcome: 'checked', note: `${packages.length} update(s) pending`, patchRunId: runId };

    let chosen = packages;
    if (policy.action === 'security') {
      if (!SECURITY_OS.includes(run.os_family)) return { outcome: 'skipped', note: `"Security only" is not available for this system (${run.os_family}); ${packages.length} update(s) left pending.`, patchRunId: runId };
      chosen = packages.filter((p) => p.security);
      if (chosen.length === 0) return { outcome: 'checked', note: `${packages.length} update(s) pending, none of them security updates`, patchRunId: runId };
    }
    if (Date.now() > ctx.deadline) return { outcome: 'skipped', note: 'The window ended while checking; nothing was installed.', patchRunId: runId };

    const ids = chosen.map((p) => itemId(run.os_family, p));
    await (deps.apply || patchService.applyPatches)(run.id, by, { pauseUpdaters: true, selected: chosen.length === packages.length ? undefined : ids });

    const after = db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(run.id);
    if (after.status !== 'completed') {
      const why = parseJson(after.failure_reason, null);
      return { outcome: 'failed', note: why ? why.title : after.error || `The update ended as ${after.status}`, patchRunId: runId };
    }
    const note = `${chosen.length} update(s) installed`;
    if (after.reboot_required !== 1) return { outcome: 'patched', note, patchRunId: runId };
    if (policy.restart !== 'if_needed') return { outcome: 'patched', note: `${note}; needs a restart`, patchRunId: runId };
    if (Date.now() > ctx.deadline) return { outcome: 'patched', note: `${note}; needs a restart, but the window is over`, patchRunId: runId };

    await (deps.restart || ((id) => restartService.scheduleRestart(id, { by })))(run.id, by);
    const rs = await waitForRestart(run.id, deps.wait || {});
    if (rs.restart_state === 'done') return { outcome: 'patched_restarted', note: `${note}; restarted (${rs.restart_note || 'back'})`, patchRunId: runId };
    return { outcome: 'failed', note: `${note}; restart ${rs.restart_state}: ${rs.restart_note || ''}`.trim(), patchRunId: runId };
  } catch (err) {
    return { outcome: 'failed', note: String(err.message || err).slice(0, 300), patchRunId: runId };
  }
}

// ── a whole policy run ───────────────────────────────────────────────────────────────────────────────────────────────
const addItem = (runId, t, r, startedAt) => db.prepare(
  `INSERT INTO patch_policy_items (policy_run_id, target_key, target_label, patch_run_id, outcome, note, started_at, finished_at) VALUES (?,?,?,?,?,?,?,datetime('now'))`
).run(runId, t.key, t.label, r.patchRunId || null, r.outcome, r.note || null, startedAt);

/** Runs a policy now. deps = { listTargets, dryRun, apply, restart, wait } so a test can use fake machines. */
async function runPolicy(policyId, { trigger = 'schedule', by = null } = {}, deps = {}) {
  const policy = getPolicy(policyId);
  if (!policy) throw Object.assign(new Error('Not found'), { status: 404 });
  if (running.has(policyId)) return { skipped: true, reason: 'This policy is still running.' };
  running.add(policyId);
  const startedMs = Date.now();
  const runId = db.prepare('INSERT INTO patch_policy_runs (policy_id, policy_name, trigger, started_by, window_ends_at) VALUES (?,?,?,?,?)')
    .run(policy.id, policy.name, trigger, by, new Date(startedMs + policy.window_minutes * 60000).toISOString()).lastInsertRowid;
  const summary = {};
  const count = (o) => { summary[o] = (summary[o] || 0) + 1; };
  try {
    const { targets, errors } = await (deps.listTargets || listTargets)();
    for (const e of errors) { addItem(runId, { key: `c:${e.connection}`, label: e.connection }, { outcome: 'failed', note: `Could not list the machines: ${e.error}` }, null); count('failed'); }
    const chosen = resolveTargets(policy, targets);
    const ctx = { deadline: startedMs + policy.window_minutes * 60000 };
    const queue = [...chosen];
    const worker = async () => {
      while (queue.length) {
        const t = queue.shift();
        const t0 = new Date().toISOString();
        const r = await processTarget(policy, t, ctx, deps);
        addItem(runId, t, r, t0); count(r.outcome);
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(policy.parallel, chosen.length || 1)) }, worker));
    const failed = summary.failed || 0; const total = Object.values(summary).reduce((a, b) => a + b, 0);
    const status = failed === 0 ? 'done' : failed === total ? 'failed' : 'partial';
    db.prepare("UPDATE patch_policy_runs SET status = ?, finished_at = datetime('now'), summary = ?, note = ? WHERE id = ?")
      .run(status, JSON.stringify(summary), chosen.length === 0 && errors.length === 0 ? 'No machines matched this policy.' : null, runId);
    db.prepare("UPDATE patch_policies SET last_run_at = datetime('now') WHERE id = ?").run(policy.id);
    notify(policy, status, summary);
    return { runId, status, summary };
  } catch (err) {
    db.prepare("UPDATE patch_policy_runs SET status = 'failed', finished_at = datetime('now'), note = ?, summary = ? WHERE id = ?").run(String(err.message).slice(0, 300), JSON.stringify(summary), runId);
    return { runId, status: 'failed', summary };
  } finally {
    running.delete(policyId);
  }
}

function notify(policy, status, summary) {
  const words = Object.entries(summary).map(([k, v]) => `${v} ${k.replace(/_/g, ' ')}`).join(', ') || 'nothing to do';
  try { Promise.resolve(require('./notificationService').notify(`Patch policy "${policy.name}" ${status === 'done' ? 'finished' : status}: ${words}.`, 'patch_policy')).catch(() => {}); } catch { /* never changes the outcome */ }
}

// ── scheduler ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Starts what is due. A run that is more than 10 minutes late is recorded as missed, never done late. */
async function tick(now = Date.now(), deps = {}) {
  const due = db.prepare("SELECT * FROM patch_policies WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?").all(new Date(now).toISOString()).map(shapePolicy);
  const started = [];
  for (const p of due) {
    const late = now - Date.parse(p.next_run_at);
    // Move on first, so the same occurrence can never fire twice.
    const next = p.schedule_type === 'once' ? null : computeNext(p, new Date(now));
    db.prepare('UPDATE patch_policies SET next_run_at = ?, enabled = ? WHERE id = ?').run(next, p.schedule_type === 'once' ? 0 : 1, p.id);
    if (late > MISFIRE_MS) {
      db.prepare("INSERT INTO patch_policy_runs (policy_id, policy_name, trigger, status, finished_at, note) VALUES (?,?,?,?,datetime('now'),?)")
        .run(p.id, p.name, 'schedule', 'missed', `InfraLoom was not running at ${p.next_run_at}; this run was not done.`);
      try { require('./notificationService').notify(`Patch policy "${p.name}" was missed (InfraLoom was not running at the planned time).`, 'patch_policy'); } catch { /* ignore */ }
      continue;
    }
    if (running.has(p.id)) {
      db.prepare("INSERT INTO patch_policy_runs (policy_id, policy_name, trigger, status, finished_at, note) VALUES (?,?,?,?,datetime('now'),?)")
        .run(p.id, p.name, 'schedule', 'skipped', 'The previous run was still going.');
      continue;
    }
    started.push(runPolicy(p.id, { trigger: 'schedule' }, deps).catch((e) => console.error('[patch] policy failed:', e.message)));
  }
  return started;
}

/** At startup: runs that were in progress when InfraLoom stopped cannot be followed. */
function cleanupStale() {
  db.prepare("UPDATE patch_policy_items SET outcome = 'failed', note = 'InfraLoom was restarted during this run; check the machine.', finished_at = datetime('now') WHERE outcome = 'running'").run();
  db.prepare("UPDATE patch_policy_runs SET status = 'failed', finished_at = datetime('now'), note = 'InfraLoom was restarted during this run.' WHERE status = 'running'").run();
}

let timer = null;
function initScheduler() {
  cleanupStale();
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick().catch((e) => console.error('[patch] policy tick failed:', e.message)), TICK_MS);
  timer.unref?.();
  setTimeout(() => tick().catch(() => {}), 20000).unref?.();
}

module.exports = { listTargets, resolveTargets, processTarget, runPolicy, tick, computeNext, getPolicy, shapePolicy, cleanupStale, initScheduler, guestKey, machineKey, MISFIRE_MS };
