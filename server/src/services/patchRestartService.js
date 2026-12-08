'use strict';

// Scheduled restarts after patching. A restart belongs to a patch run (restart_* columns) and goes through
//   scheduled → running (reading the boot marker, starting the restart) → waiting (machine is down / coming back) → done | failed
// plus cancelled (by a person) and missed (InfraLoom was not running at the time and the grace period passed).
// "Done" means the boot marker CHANGED — not just that the machine answers again.

const db = require('../db/database');
const patchService = require('./patchService');
const inspect = require('../lib/patchInspect');
const { BOOT_COMMANDS, parseBoot, restartCommand, restartAccepted, parseWhen } = require('../lib/patchRestart');

const LATE_GRACE_MS = 60 * 60 * 1000;   // a restart that is more than this late is not run any more ("missed")
const TICK_MS = 30 * 1000;
const ACTIVE = ['scheduled', 'running', 'waiting'];
const active = new Set();               // run ids being handled by this process

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nameOf = (run) => run.vm_name || `#${run.vmid}`;
const get = (id) => db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id);
const emit = (runId, state) => { try { if (global.io) global.io.emit('patch:restart', { runId, state }); } catch { /* ignore */ } };
function notify(message) {
  try { Promise.resolve(require('./notificationService').notify(message, 'patch_restart')).catch(() => {}); } catch { /* never changes the outcome */ }
}
function set(runId, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE patch_runs SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), runId);
}

// ── settings: close applications that block the restart (Windows /f) ─────────────────────────────────────────────────
function getForceClose(connectionId, vmid) {
  const row = db.prepare('SELECT force_close FROM patch_guest_settings WHERE connection_id = ? AND vmid = ?').get(connectionId, String(vmid));
  return row ? !!row.force_close : true; // default: on (servers)
}
/** /f for a run's machine: a standalone machine carries its own setting, a hypervisor guest uses patch_guest_settings. */
function forceFor(run) {
  if (run.machine_id) { const m = db.prepare('SELECT force_close FROM machines WHERE id = ?').get(run.machine_id); return m ? !!m.force_close : true; }
  return getForceClose(run.connection_id, run.vmid);
}
function setForceClose(connectionId, vmid, value) {
  db.prepare(`INSERT INTO patch_guest_settings (connection_id, vmid, force_close, updated_at) VALUES (?,?,?,datetime('now'))
              ON CONFLICT(connection_id, vmid) DO UPDATE SET force_close = excluded.force_close, updated_at = datetime('now')`)
    .run(connectionId, String(vmid), value ? 1 : 0);
}

// ── planning ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Plans a restart for the machine of a finished patch run. `at` = ISO time (omit for "now"). Throws errors with .status. */
function scheduleRestart(runId, { at, force, by }, now = Date.now()) {
  const run = get(runId);
  const fail = (status, message) => Object.assign(new Error(message), { status });
  if (!run) throw fail(404, 'Not found');
  if (!['completed', 'up_to_date'].includes(run.status)) throw fail(400, `A restart can only be planned after a finished run (status: ${run.status})`);
  if (!['debian', 'rhel', 'alpine', 'windows'].includes(run.os_family)) throw fail(400, 'Restart is not supported for this machine type');
  const busy = (run.machine_id
    ? db.prepare(`SELECT id FROM patch_runs WHERE machine_id = ? AND restart_state IN ('scheduled','running','waiting')`).get(run.machine_id)
    : db.prepare(`SELECT id FROM patch_runs WHERE connection_id = ? AND vmid = ? AND restart_state IN ('scheduled','running','waiting')`).get(run.connection_id, run.vmid));
  if (busy) throw fail(409, `A restart is already planned or running for this machine (run #${busy.id})`);
  const when = at == null ? { iso: new Date(now).toISOString() } : parseWhen(at, now);
  if (when.error) throw fail(400, when.error);
  const useForce = run.os_family === 'windows' ? (typeof force === 'boolean' ? force : forceFor(run)) : null;
  set(run.id, {
    restart_state: 'scheduled', restart_at: when.iso, restart_by: by || null, restart_force: useForce == null ? null : useForce ? 1 : 0,
    restart_boot_before: null, restart_started_at: null, restart_finished_at: null, restart_downtime_s: null, restart_note: null,
  });
  emit(run.id, 'scheduled');
  // "Now" starts without waiting for the next tick.
  if (new Date(when.iso).getTime() <= now + 1000) setImmediate(() => tick().catch(() => {}));
  return get(run.id);
}

function cancelRestart(runId) {
  const r = db.prepare("UPDATE patch_runs SET restart_state='cancelled', restart_note='Cancelled before it started', restart_finished_at=? WHERE id=? AND restart_state='scheduled'")
    .run(new Date().toISOString(), runId);
  if (r.changes) emit(runId, 'cancelled');
  return r.changes > 0;
}

// ── doing it ─────────────────────────────────────────────────────────────────────────────────────────────────────────
function execFor(run, conn) {
  return (command, opts = {}) => patchService.execFor(conn.machine ? null : conn, run.guest_type, run.node, run.vmid, command, { timeoutMs: 30000, osFamily: run.os_family, guestHost: run.guest_host, ...opts });
}

function finish(run, state, note, extra = {}) {
  set(run.id, { restart_state: state, restart_note: note, restart_finished_at: new Date().toISOString(), ...extra });
  try { require('./maintenanceService').endForRestart(run.id); } catch { /* the window ends by itself */ }
  emit(run.id, state);
  if (state === 'failed') notify(`Restart of ${nameOf(run)} failed: ${note}`);
}

/** Waits until the boot marker differs from `before`. The machine being unreachable meanwhile is normal. */
async function waitForBoot(run, exec, { pollMs = 10000, maxMs = 20 * 60000, noRestartMs = 5 * 60000, now = () => Date.now() } = {}) {
  const startedAt = Date.parse(run.restart_started_at) || now();
  const before = run.restart_boot_before;
  let firstDownAt = null;
  const cmd = BOOT_COMMANDS[run.os_family];
  for (;;) {
    let boot = null;
    try { boot = parseBoot((await exec(cmd, { timeoutMs: 15000 })).stdout); } catch { boot = null; }
    const t = now();
    if (boot == null) {
      if (firstDownAt == null) firstDownAt = t;
    } else if (boot !== before) {
      const downFrom = firstDownAt ?? startedAt;
      return { ok: true, boot, downtimeS: Math.max(0, Math.round((t - downFrom) / 1000)), wentDown: firstDownAt != null };
    } else if (firstDownAt == null && t - startedAt > noRestartMs) {
      return { ok: false, reason: 'The machine accepted the restart command but never went down (same boot after 5 minutes).' };
    }
    if (t - startedAt > maxMs) return { ok: false, reason: `The machine did not come back within ${Math.round(maxMs / 60000)} minutes.` };
    await sleep(pollMs);
  }
}

async function executeRestart(runId, deps = {}) {
  if (active.has(runId)) return;
  active.add(runId);
  let run = get(runId);
  try {
    if (!run || run.restart_state !== 'scheduled') return;
    const conn = run.machine_id ? { machine: true } : db.prepare('SELECT * FROM hypervisor_connections WHERE id = ?').get(run.connection_id);
    const exec = deps.exec || (conn ? execFor(run, conn) : null);
    if (!exec) return finish(run, 'failed', 'The hypervisor connection no longer exists.');
    set(run.id, { restart_state: 'running', restart_started_at: new Date().toISOString() });
    emit(run.id, 'running');
    try { require('./maintenanceService').startForRestart(run); } catch (err) { console.error('[patch] restart window not created:', err.message); }

    let before;
    try { before = parseBoot((await exec(BOOT_COMMANDS[run.os_family], { timeoutMs: 20000 })).stdout); } catch (err) { return finish(run, 'failed', `Could not reach the machine to restart it: ${err.message}`); }
    if (!before) return finish(run, 'failed', 'Could not read the machine\'s boot marker, so a restart could not be verified. Nothing was restarted.');
    set(run.id, { restart_boot_before: before });

    let out;
    try { out = await exec(restartCommand(run.os_family, { force: !!run.restart_force }), { timeoutMs: 30000 }); }
    catch (err) { return finish(run, 'failed', `The restart command failed: ${err.message}`); }
    if (!restartAccepted(out.stdout)) return finish(run, 'failed', `The machine refused the restart: ${String(out.stdout || out.stderr || '').trim().slice(0, 200) || 'no answer'}`);
    set(run.id, { restart_state: 'waiting', restart_started_at: new Date().toISOString() });
    emit(run.id, 'waiting');
    await verify(get(run.id), exec, deps);
  } catch (err) {
    console.error('[patch] restart failed:', err.message);
    try { finish(get(runId) || run, 'failed', err.message); } catch { /* ignore */ }
  } finally {
    active.delete(runId);
  }
}

async function verify(run, exec, deps = {}) {
  const r = await waitForBoot(run, exec, deps.wait || {});
  if (!r.ok) return finish(run, 'failed', r.reason);
  // Best effort: does it still ask for a restart now?
  let reboot = null;
  try { if (inspect.INSPECT[run.os_family]) { const seen = inspect.parseInspect((await exec(inspect.INSPECT[run.os_family], { timeoutMs: 60000 })).stdout); if (seen.complete && seen.reboot != null) reboot = seen.reboot; } } catch { /* unknown */ }
  finish(run, 'done', `Restarted; back after ${r.downtimeS} s.`, { restart_downtime_s: r.downtimeS, ...(reboot === false ? { reboot_required: 0 } : {}) });
}

// ── scheduler ────────────────────────────────────────────────────────────────────────────────────────────────────────
async function tick(now = Date.now(), deps = {}) {
  const due = db.prepare("SELECT * FROM patch_runs WHERE restart_state = 'scheduled' AND restart_at <= ?").all(new Date(now).toISOString());
  for (const run of due) {
    if (now - Date.parse(run.restart_at) > LATE_GRACE_MS) {
      finish(run, 'missed', `InfraLoom was not running at the planned time (${run.restart_at}); the restart was not done.`);
      notify(`Planned restart of ${nameOf(run)} was missed (InfraLoom was not running at ${run.restart_at}).`);
      continue;
    }
    executeRestart(run.id, deps).catch(() => {});
  }
}

/** At startup: a restart that was waiting for the machine is followed again; one that was only starting cannot be known. */
function resume(deps = {}) {
  for (const run of db.prepare("SELECT * FROM patch_runs WHERE restart_state IN ('running','waiting')").all()) {
    if (active.has(run.id)) continue;
    if (run.restart_state === 'running' || !run.restart_boot_before) { finish(run, 'failed', 'InfraLoom was restarted while this restart was starting; check the machine.'); continue; }
    const conn = run.machine_id ? { machine: true } : db.prepare('SELECT * FROM hypervisor_connections WHERE id = ?').get(run.connection_id);
    const exec = deps.exec || (conn ? execFor(run, conn) : null);
    if (!exec) { finish(run, 'failed', 'The hypervisor connection no longer exists.'); continue; }
    active.add(run.id);
    verify(run, exec, deps).catch((e) => finish(run, 'failed', e.message)).finally(() => active.delete(run.id));
  }
}

let timer = null;
function initScheduler() {
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick().catch((e) => console.error('[patch] restart tick failed:', e.message)), TICK_MS);
  timer.unref?.();
  setTimeout(() => { resume(); tick().catch(() => {}); }, 15000).unref?.();
}

module.exports = { scheduleRestart, cancelRestart, getForceClose, setForceClose, executeRestart, waitForBoot, tick, resume, initScheduler, ACTIVE, LATE_GRACE_MS };
