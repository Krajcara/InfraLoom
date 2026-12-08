'use strict';

const db = require('../db/database');
const inspect = require('../lib/patchInspect');
const { PARSERS } = require('../lib/patchParse');
const { resolveSelection, linuxApplyCommand } = require('../lib/patchSelect');
const windowsUpdate = require('../lib/windowsUpdate');
const { runDetached } = require('../lib/detachedRun');
const { diagnose } = require('../lib/patchDiagnosis');
const { execInVM, getOsInfo } = require('../lib/qemuExec');
const { execInLXC } = require('../lib/pctExec');
const { execInGuest } = require('../lib/guestSshExec');
const { executeScript: winrmExecuteScript } = require('../lib/winrmClient');

const WINDOWS_QGA_ID = 'mswindows';
const DEBIAN_LIKE_IDS = new Set(['ubuntu', 'debian']);
const RHEL_LIKE_IDS = new Set(['centos', 'fedora', 'rhel', 'rocky', 'almalinux', 'ol']);
const ALPINE_LIKE_IDS = new Set(['alpine']);

/** Per-node override first (a cluster's nodes can have different root
 * passwords), falling back to the connection's own patch_ssh_* fields. */
function resolveSshCreds(conn, node) {
  const override = db.prepare('SELECT * FROM hypervisor_node_ssh WHERE connection_id = ? AND node = ?').get(conn.id, node);

  const rawHost = (override?.ssh_host?.trim() || conn.patch_ssh_host?.trim() || conn.url) || '';
  const host = rawHost.replace(/^https?:\/\//, '').split(':')[0].split('/')[0];

  return {
    host,
    port: override?.ssh_port || conn.patch_ssh_port || 22,
    username: override?.ssh_username || conn.patch_ssh_username,
    password: override?.ssh_password || conn.patch_ssh_password,
  };
}

/** Saved SSH credentials for a Linux guest VM (reuses the same table the
 * SSH Terminal feature uses — one saved credential per (connection, vmid)
 * works for both). */
function resolveGuestSshCreds(conn, vmid, guestHost) {
  const row = db.prepare('SELECT * FROM ssh_credentials WHERE connection_id = ? AND vmid = ?').get(conn.id, vmid);
  return {
    host: row?.host || guestHost, port: row?.port || 22, username: row?.username, password: row?.password,
    privateKey: row?.private_key, passphrase: row?.passphrase,
  };
}

/** Saved WinRM credentials for a Windows guest VM — a separate connection
 * into the guest OS itself, distinct from the host-level WinRM connection
 * used to manage the VM (Start-VM etc.). */
function resolveGuestWinrmCreds(conn, vmid, guestHost) {
  const row = db.prepare('SELECT * FROM guest_winrm_credentials WHERE connection_id = ? AND vmid = ?').get(conn.id, String(vmid));
  return { url: row?.host || guestHost, port: row?.port || (row?.use_https ? 5986 : 5985), username: row?.username, password: row?.password, winrm_https: !!row?.use_https };
}

/** Where a standalone machine (not a hypervisor guest) is reached. */
function machineCreds(machine) {
  return { url: machine.host, port: machine.port || (machine.use_https ? 5986 : 5985), username: machine.username, password: machine.password, winrm_https: !!machine.use_https };
}
const getMachine = (id) => db.prepare('SELECT * FROM machines WHERE id = ?').get(id);

/** Runs a PowerShell script over WinRM with the given credentials; a failure is an Error (executeScript itself never throws). */
function runWinrm(creds, command, opts = {}) {
  if (!creds.username || !creds.password) throw new Error('No saved WinRM credentials for this Windows machine');
  return winrmExecuteScript(creds, command, Math.round((opts.timeoutMs || 60000) / 1000)).then((r) => {
    if (r.exitCode !== 0) throw new Error(r.stderr || `WinRM command failed (exit ${r.exitCode})`);
    if (opts.onOutput) opts.onOutput(r.stdout);
    return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  });
}

/** Runs a command in a Windows guest via WinRM directly to its own IP,
 * using saved per-guest credentials. Used for BOTH Hyper-V Windows VMs
 * (which have no other way in) and Proxmox Windows VMs specifically for
 * patch commands — QEMU guest-agent exec runs as SYSTEM, and the Windows
 * Update Agent COM API can behave differently (return stale/empty results)
 * under that context versus a real interactive-equivalent admin account. */
function execWindowsGuest(conn, vmid, command, opts) {
  const creds = resolveGuestWinrmCreds(conn, vmid, opts.guestHost);
  if (!creds.username || !creds.password) {
    throw new Error('No saved WinRM credentials for this Windows guest — set them from the "Credentials" button next to it in Patch Management');
  }
  return runWinrm(creds, command, opts);
}

function execFor(conn, guestType, node, vmid, command, opts = {}) {
  if (guestType === 'machine') {
    // A standalone machine: `vmid` is its id in the machines table. Only Windows over WinRM so far.
    const machine = getMachine(vmid);
    if (!machine) throw new Error('This machine no longer exists');
    if (machine.os_family !== 'windows' || machine.connection !== 'winrm') throw new Error('Only Windows machines (WinRM) can be patched so far');
    return runWinrm(machineCreds(machine), command, opts);
  }
  if (guestType === 'qemu') {
    // OS detection still goes through the guest agent (getOsInfo) regardless
    // — only the actual patch commands for Windows are redirected to WinRM.
    if (opts.osFamily === 'windows') return execWindowsGuest(conn, vmid, command, opts);
    return execInVM(conn, node, vmid, command, { ...opts, osType: 'linux' });
  }
  if (guestType === 'lxc') return execInLXC(resolveSshCreds(conn, node), vmid, command, opts);
  if (guestType === 'vm') {
    // Hyper-V's generic guest type — command has to reach the GUEST OS, not
    // the host, so this needs its own per-VM credentials rather than the
    // host-level WinRM connection used elsewhere for this same connection.
    if (opts.osFamily === 'windows') return execWindowsGuest(conn, vmid, command, opts);
    const creds = resolveGuestSshCreds(conn, vmid, opts.guestHost);
    return execInGuest(creds, command, opts);
  }
  throw new Error(`Unsupported guest type: ${guestType}`);
}

async function detectOsFamily(conn, guestType, node, vmid, hintOs) {
  if (guestType === 'qemu') {
    // The dedicated get-osinfo guest-agent call is faster and more reliable
    // than probing with a shell script — and it's the only way to even ask
    // the question on a Windows guest, which has no /bin/sh to probe with.
    const osInfo = await getOsInfo(conn, node, vmid);
    if (osInfo?.id === WINDOWS_QGA_ID) return 'windows';
    if (osInfo?.id && DEBIAN_LIKE_IDS.has(osInfo.id)) return 'debian';
    if (osInfo?.id && RHEL_LIKE_IDS.has(osInfo.id)) return 'rhel';
    if (osInfo?.id && ALPINE_LIKE_IDS.has(osInfo.id)) return 'alpine';
    // Unrecognized/older guest agent — fall through to the shell probe below.
  }

  if (guestType === 'vm' && hintOs) {
    // Hyper-V VMs: classify from the OS name already reported via KVP
    // (see hypervClient.js) rather than exec'ing a probe — we may not even
    // have credentials for this guest yet at this point.
    const os = hintOs.toLowerCase();
    if (os.includes('windows')) return 'windows';
    if (os.includes('ubuntu') || os.includes('debian')) return 'debian';
    if (os.includes('centos') || os.includes('fedora') || os.includes('red hat') || os.includes('rhel') || os.includes('rocky') || os.includes('alma')) return 'rhel';
    if (os.includes('alpine')) return 'alpine';
  }

  const r = await execFor(
    conn, guestType, node, vmid,
    "if [ -f /etc/debian_version ]; then echo debian; elif [ -f /etc/redhat-release ]; then echo rhel; elif [ -f /etc/alpine-release ]; then echo alpine; else echo unknown; fi",
    { timeoutMs: 20000 }
  );
  const family = r.stdout.trim();
  if (!['debian', 'rhel', 'alpine'].includes(family)) {
    const detail = [r.stderr?.trim(), r.stdout?.trim()].filter(Boolean).join(' | ') || '(no output)';
    const err = new Error(`Could not detect a supported OS (Debian/Ubuntu, RHEL/Fedora, Alpine, or Windows) inside the guest — raw output: ${detail.slice(0, 300)}`);
    err.osFamily = 'unknown';
    throw err;
  }
  return family;
}

const DRY_RUN_COMMANDS = {
  // --with-new-pkgs: also list (and later install) the NEW packages an upgrade needs, such as a new kernel. Debug::NoLocking lets the
  // simulation run while another apt holds the lock.
  debian: 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq 2>&1; apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs 2>&1',
  rhel: '(command -v dnf >/dev/null && dnf check-update || yum check-update) 2>&1; true',
  alpine: 'apk update -q 2>&1; apk upgrade --simulate 2>&1',
  windows: windowsUpdate.CHECK_SCRIPT,
};

// The install commands are built per run (they depend on what was selected): see lib/patchSelect.js for Linux and
// lib/windowsUpdate.js for Windows.

/** Runs the dry-run simulation and stores a patch_runs row in
 * 'awaiting_approval' with the package snapshot. Never mutates the guest. */
async function runDryRun({ connectionId, machineId = null, conn, node, guestType, vmid, vmName, guestHost, hintOs, triggeredBy }, deps = {}) {
  // deps.exec / deps.osFamily let a test run the whole check against a fake machine; in production both come from the real transport.
  const run = deps.exec || ((command, opts) => execFor(conn, guestType, node, vmid, command, opts));
  const osFamily = deps.osFamily || (guestType === 'machine' ? 'windows' : await detectOsFamily(conn, guestType, node, vmid, hintOs));

  const cmd = DRY_RUN_COMMANDS[osFamily];
  const r = await run(cmd, { timeoutMs: osFamily === 'windows' ? 240000 : 120000, osFamily, guestHost });

  if (osFamily === 'windows' && r.stdout.includes('___SEARCH_FAILED___')) {
    const m = r.stdout.match(/___SEARCH_FAILED___\s*(.*)/);
    throw new Error(`Windows Update search failed inside the guest: ${(m?.[1] || 'unknown error').trim().slice(0, 300)}`);
  }

  const { packages, held } = (PARSERS[osFamily] || PARSERS.windows)(r.stdout);
  const status = packages.length === 0 ? 'up_to_date' : 'awaiting_approval';

  // Best effort: who is using the package manager right now, which automatic updaters run, does it already need a restart?
  // Never lets a failed look fail the check itself.
  let seen = null;
  if (inspect.INSPECT[osFamily]) {
    try {
      seen = inspect.parseInspect((await run(inspect.INSPECT[osFamily], { timeoutMs: osFamily === 'windows' ? 60000 : 20000, osFamily, guestHost })).stdout);
    } catch { /* leave it unknown */ }
  }

  const row = db
    .prepare(
      `INSERT INTO patch_runs (connection_id, machine_id, node, guest_type, vmid, vm_name, guest_host, os_family, status, packages_affected, held_back, dry_run_output, triggered_by, completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,${status === 'up_to_date' ? "datetime('now')" : 'NULL'})`
    )
    .run(machineId ? null : connectionId, machineId || null, node, guestType, String(vmid), vmName || null, guestHost || null, osFamily, status, JSON.stringify(packages), held.length ? JSON.stringify(held) : null, r.stdout.slice(-20000), triggeredBy);

  if (seen && seen.complete) {
    db.prepare('UPDATE patch_runs SET reboot_required = ?, reboot_packages = ?, blockers = ? WHERE id = ?').run(
      seen.reboot == null ? null : seen.reboot ? 1 : 0,
      JSON.stringify(seen.rebootPackages),
      osFamily === 'debian' ? JSON.stringify({ locks: seen.locks, updaters: seen.updaters }) : null,
      row.lastInsertRowid
    );
  }
  return db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(row.lastInsertRowid);
}

/** The part of an apply that talks to the guest, with the guest reached through `exec(command, opts)` — so the whole
 * sequence can be exercised against a local shell. In order:
 *   1. (Debian) wait while another package manager holds the apt/dpkg locks. It is never stopped or killed — killing a
 *      running dpkg is exactly what leaves the package database "interrupted".
 *   2. optionally pause the machine's automatic updaters (unattended-upgrades, PackageKit, the apt-daily timers) so they
 *      cannot start in the middle of our run;
 *   3. the upgrade itself;
 *   4. ALWAYS give the paused updaters back — also when the upgrade failed or threw. */
async function applyOnGuest(run, { pauseUpdaters = false, onPaused = () => {}, lockWaitMs = 600000, lockPollMs = 10000, detach = true, detachPollMs, selection = null } = {}, { exec, emit }) {
  // selection: { all, ids } from resolveSelection — only a PARTIAL selection changes the command. Windows always runs as a SYSTEM task (see windowsUpdate.js).
  const ids = selection && !selection.all ? selection.ids : null;
  const isWindows = run.os_family === 'windows';
  const cmd = isWindows ? null : linuxApplyCommand(run.os_family, ids); // throws for a family it does not know
  const pre = [];
  const post = [];
  const say = (list, text) => { list.push(text); emit(text); };
  let paused = [];

  try {
    if (run.os_family === 'debian') {
      await inspect.waitForPackageManagers({ exec, emit: (t) => say(pre, t), timeoutMs: lockWaitMs, intervalMs: lockPollMs });
      if (pauseUpdaters) {
        const seen = inspect.parseInspect((await exec(inspect.INSPECT.debian)).stdout);
        if (seen.updaters.length) {
          const stopped = await exec(inspect.unitsCommand('stop', seen.updaters));
          // Remember them whatever the result: if the stop half-worked we still start every one of them again afterwards
          // (starting something that is already running is harmless).
          paused = seen.updaters;
          onPaused(paused);
          if (stopped.exitCode) say(pre, `[InfraLoom] WARNING: pausing ${paused.join(', ')} reported an error (exit ${stopped.exitCode}) — continuing with the update anyway\n`);
          else say(pre, `[InfraLoom] paused for this update: ${paused.join(', ')} (they are started again afterwards)\n`);
        } else {
          say(pre, '[InfraLoom] no automatic updater is running on this machine — nothing to pause\n');
        }
      }
    }
    // On a Proxmox VM the command would be a child of the QEMU guest agent, which only returns output when the command is
    // over and takes the update down with it if the agent restarts. So the update runs detached on the machine and
    // InfraLoom follows its log (live output, and a hiccup in the connection no longer loses the run).
    let result;
    if (isWindows) {
      result = await windowsUpdate.runWindowsUpdate({ exec, runId: run.id, ids, emit, pollMs: detachPollMs ?? 5000 });
    } else {
      const detached = detach && run.guest_type === 'qemu' && ['debian', 'rhel'].includes(run.os_family);
      result = detached
        ? await runDetached({ exec, command: cmd, runId: run.id, emit, pollMs: detachPollMs ?? 3000 })
        : await exec(cmd, { timeoutMs: 1800000, onOutput: emit });
    }
    return { result, pre, post, paused };
  } finally {
    if (paused.length) {
      try {
        const back = await exec(inspect.unitsCommand('start', paused));
        // SSH and the QEMU agent report a failed command as an exit code, not as an exception.
        if (back.exitCode) throw new Error(`exit code ${back.exitCode}${(back.stderr || back.stdout || '').trim() ? `: ${(back.stderr || back.stdout).trim().slice(0, 150)}` : ''}`);
        say(post, `\n[InfraLoom] started again: ${paused.join(', ')}\n`);
      } catch (err) {
        say(post, `\n[InfraLoom] WARNING: could not start ${paused.join(', ')} again (${err.message}). Start them on the machine: systemctl start ${paused.join(' ')}\n`);
      }
    }
  }
}

function notifyPatch(event, message) {
  try {
    Promise.resolve(require('./notificationService').notify(message, event)).catch(() => {});
  } catch { /* a notification problem must never change the outcome of a patch run */ }
}

const nameOf = (run) => run.vm_name || `#${run.vmid}`;
const describe = (d) => (d ? `${d.title}${d.detail ? ` (${d.detail})` : ''}` : null);

/** Applies the previously-approved patch run, streaming output over
 * Socket.io ('patch:output', { runId, chunk }) as the guest-agent poll (or
 * SSH stream) yields new data. */
async function applyPatches(runId, approvedBy, options = {}, deps = {}) {
  const run = db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(runId);
  if (!run) throw new Error('Patch run not found');
  if (run.status !== 'awaiting_approval') throw new Error(`Run is not awaiting approval (status: ${run.status})`);
  // Which of the pending updates to install (throws with .status 400 when the selection is empty or not part of this check).
  const selection = resolveSelection(run.os_family, JSON.parse(run.packages_affected || '[]'), options.selected);

  const conn = run.machine_id ? null : db.prepare('SELECT * FROM hypervisor_connections WHERE id = ?').get(run.connection_id);
  if (!conn && !run.machine_id) throw new Error('Hypervisor connection no longer exists');

  db.prepare("UPDATE patch_runs SET status='running', approved_by=?, started_at=datetime('now'), selected_packages=? WHERE id=?")
    .run(approvedBy, selection.all ? null : JSON.stringify(selection.ids), runId);
  const io = global.io;
  if (io) io.emit('patch:started', { runId });
  // The guest is about to reboot services: mute alerts of monitors that point at it. Must never break patching.
  try { require('./maintenanceService').startForPatchRun(run); } catch (err) { console.error('[patch] maintenance window not created:', err.message); }

  let accumulated = '';
  const onOutput = (chunk) => {
    accumulated += chunk;
    if (accumulated.length > 200000) accumulated = accumulated.slice(-200000); // cap memory for pathological output
    if (io) io.emit('patch:output', { runId, chunk });
    db.prepare('UPDATE patch_runs SET apply_output = ? WHERE id = ?').run(accumulated, runId);
  };
  // deps.exec lets a test point the whole sequence at a local shell; in production it is always the real transport.
  const exec = deps.exec || ((command, opts = {}) =>
    execFor(conn, run.guest_type, run.node, run.vmid, command, { timeoutMs: 30000, osFamily: run.os_family, guestHost: run.guest_host, ...opts }));

  try {
    const { result, pre, post } = await applyOnGuest(
      run,
      { pauseUpdaters: options.pauseUpdaters === true, selection, lockWaitMs: options.lockWaitMs, lockPollMs: options.lockPollMs, detachPollMs: options.detachPollMs, onPaused: (units) => db.prepare('UPDATE patch_runs SET paused_units = ? WHERE id = ?').run(JSON.stringify(units), runId) },
      { exec, emit: onOutput }
    );

    const exitMatch = result.stdout.match(/___EXIT_(\d+)___/);
    const exitCode = exitMatch ? parseInt(exitMatch[1], 10) : result.exitCode;
    const status = exitCode === 0 ? 'completed' : 'failed';
    // stderr is returned separately by the SSH and agent transports; keep it unless it is already inside stdout.
    const errText = result.stderr && result.stderr.trim() && !result.stdout.includes(result.stderr.trim()) ? `\n${result.stderr}` : '';
    const output = (pre.join('') + result.stdout + errText + post.join('')).slice(-200000);

    // After a successful run: does the machine now need a restart? (best effort)
    let reboot = null;
    if (status === 'completed' && (inspect.INSPECT[run.os_family] || /REBOOT REQUIRED/.test(output))) {
      try { reboot = inspect.parseInspect((await exec(inspect.INSPECT[run.os_family], { timeoutMs: run.os_family === 'windows' ? 60000 : 20000 })).stdout); } catch { /* unknown */ }
    // Windows Update itself said so in its log: that counts even when the registry look did not find a flag.
    if (run.os_family === 'windows' && /REBOOT REQUIRED/.test(output) && reboot?.reboot !== true) {
      reboot = { complete: true, reboot: true, rebootPackages: [...(reboot?.rebootPackages || []), 'Windows Update asked for a restart'] };
    }
    }
    const why = status === 'failed' ? diagnose(output) : null;

    db.prepare(
      `UPDATE patch_runs SET status=?, completed_at=datetime('now'), apply_output=?, error=?, failure_reason=?,
         reboot_required=COALESCE(?, reboot_required), reboot_packages=COALESCE(?, reboot_packages) WHERE id=?`
    ).run(
      status, output, why ? why.title : status === 'failed' ? `Update exited with code ${exitCode}` : null, why ? JSON.stringify(why) : null,
      reboot && reboot.complete && reboot.reboot != null ? (reboot.reboot ? 1 : 0) : null,
      reboot && reboot.complete && reboot.reboot != null ? JSON.stringify(reboot.rebootPackages) : null,
      runId
    );
    if (io) io.emit('patch:complete', { runId, status });
    try { require('./maintenanceService').endForPatchRun(runId); } catch { /* alerts resume when the safety limit passes */ }

    if (status === 'failed') notifyPatch('patch_failed', `Patch run failed on ${nameOf(run)}: ${describe(why) || `the update exited with code ${exitCode}`}.`);
    else if (reboot?.reboot === true) notifyPatch('patch_reboot_required', `${nameOf(run)} needs a restart to finish applying updates${reboot.rebootPackages.length ? ` (${reboot.rebootPackages.slice(0, 5).join(', ')})` : ''}.`);
    return { status };
  } catch (err) {
    const why = err.diagnosis || diagnose(`${accumulated}\n${err.message}`);
    onOutput(`\n[InfraLoom] ERROR: ${err.message}\n`); // the reason must be on screen, not only in the database
    db.prepare("UPDATE patch_runs SET status='failed', error=?, failure_reason=?, completed_at=datetime('now') WHERE id=?").run(err.message, why ? JSON.stringify(why) : null, runId);
    if (io) io.emit('patch:complete', { runId, status: 'failed', error: err.message });
    try { require('./maintenanceService').endForPatchRun(runId); } catch { /* alerts resume when the safety limit passes */ }
    notifyPatch('patch_failed', `Patch run failed on ${nameOf(run)}: ${describe(why) || err.message}.`);
    throw err;
  }
}

function cancelRun(runId) {
  db.prepare("UPDATE patch_runs SET status='cancelled', completed_at=datetime('now') WHERE id=? AND status='awaiting_approval'").run(runId);
}

module.exports = { runDryRun, applyPatches, applyOnGuest, cancelRun, detectOsFamily, resolveSshCreds, resolveGuestSshCreds, execFor, machineCreds, runWinrm };
