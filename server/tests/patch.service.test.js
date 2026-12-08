'use strict';

// Patch Management against a throw-away encrypted database, with fake machines instead of the real transports (QEMU agent, SSH, WinRM):
// the migration, a check, and an install with everything or only the chosen updates — on a fake Linux box and on a fake Windows machine
// that plays the whole SYSTEM-task conversation (prepare, upload in pieces, start, follow the log, clean up).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-svc-'));
const hex = () => crypto.randomBytes(32).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test', DB_PATH: path.join(dir, 'infraloom.db'), DB_ENCRYPTION_KEY: hex(), APP_SECRET: hex(), BACKUP_ENCRYPTION_PASSWORD: hex() });

const Database = require('better-sqlite3-multiple-ciphers');
const db = require('../src/db/database');
const patch = require('../src/services/patchService');
const { INSPECT } = require('../src/lib/patchInspect');
const win = require('../src/lib/windowsUpdate');

test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const connId = db.prepare("INSERT INTO hypervisor_connections (type, name, url) VALUES ('proxmox', 'pve', 'https://pve.test:8006')").run().lastInsertRowid;
const ID1 = '11111111-aaaa-bbbb-cccc-000000000001';
const ID2 = '11111111-aaaa-bbbb-cccc-000000000002';
const ok = (stdout, exitCode = 0) => ({ exitCode, stdout, stderr: '' });

const mkRun = ({ os_family = 'debian', guest_type = 'lxc', packages }) => db.prepare(
  `INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by)
   VALUES (?, 'pve1', ?, '101', 'testbox', ?, 'awaiting_approval', ?, 'tester')`
).run(connId, guest_type, os_family, JSON.stringify(packages)).lastInsertRowid;
const row = (id) => db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id);

const DEB_PKGS = [{ name: 'curl', current_version: '1', new_version: '2' }, { name: 'libssl3t64', current_version: '1', new_version: '2' }, { name: 'linux-image-6.8.0-50-generic', current_version: null, new_version: '6.8.0-50.51', is_new: true }];
const WIN_PKGS = [{ name: 'Cumulative update', id: ID1, kb: 'KB1', new_version: 'KB1' }, { name: 'Defender definitions', id: ID2, kb: 'KB2', new_version: 'KB2' }];

/** A fake Debian machine: answers the package-manager look and records what was asked to install. */
function fakeLinux({ rebootAfter = false, exit = 0 } = {}) {
  const f = { applied: [], looks: 0 };
  f.exec = async (command) => {
    if (command === INSPECT.debian) { f.looks += 1; return ok(f.applied.length && rebootAfter ? 'REBOOT:yes\nPKG:kernel 6.8.0-50 installed, 6.8.0-45 running\nINSPECT_DONE' : 'REBOOT:no\nINSPECT_DONE'); }
    f.applied.push(command);
    return ok(`Reading package lists...\n___EXIT_${exit}___\n`, exit);
  };
  return f;
}

/** A fake Windows machine. It understands exactly the commands InfraLoom sends and plays the log back over several polls. */
function fakeWindows({ code = 0, polls = 3, startReply = 'STARTED:task', loseContact = false, rebootRegistry = false, rebootInLog = false } = {}) {
  const f = { calls: [], script: null, cleanup: [], pollCount: 0 };
  let uploaded = '';
  const logText = ['[10:00:00] InfraLoom: Windows Update running as SYSTEM', '[10:00:01] Queued: Cumulative update', '[10:09:00] Install finished: ResultCode=2',
    ...(rebootInLog ? ['[10:09:01] REBOOT REQUIRED to finish installing updates.'] : []), `[10:09:02] ___EXIT_${code}___`, ''].join('\r\n');
  f.exec = async (command) => {
    f.calls.push(command);
    if (command === INSPECT.windows) return ok(rebootRegistry ? 'REBOOT:yes\nPKG:Windows Update is waiting for a restart\nINSPECT_DONE' : 'REBOOT:no\nINSPECT_DONE');
    if (command.includes("Write-Output 'PREPARED'")) return ok('PREPARED');
    if (command.startsWith('Add-Content')) { uploaded += /-Value '([^']+)'/.exec(command)[1]; return ok(''); }
    if (command.includes("Write-Output 'WRITTEN'")) { f.script = Buffer.from(uploaded, 'base64').toString('utf8'); return ok('WRITTEN'); }
    if (command.includes('Register-ScheduledTask')) return ok(startReply);
    if (command.includes(win.MARK)) {
      if (loseContact) throw new Error('WinRM HTTP 503');
      f.pollCount += 1;
      const offset = Number(/Seek\((\d+),/.exec(command)[1]);
      const full = Buffer.from(logText, 'utf8');
      const done = f.pollCount > polls;
      const visible = done ? full : full.subarray(0, Math.min(full.length, f.pollCount * 70));
      return ok(`${visible.subarray(offset).toString('base64')}\n${win.MARK} ${done ? 'done' : 'running'} ${done ? code : ''}\n`);
    }
    if (command.startsWith('Unregister-ScheduledTask')) { f.cleanup.push(command); return ok(''); }
    throw new Error(`the fake Windows machine got a command it does not know: ${command.slice(0, 80)}`);
  };
  return f;
}

// ── the migration ──────────────────────────────────────────────────────────

test('the new columns come from a numbered migration', () => {
  assert.deepEqual(db.prepare('SELECT version FROM patch_migrations').all().map((r) => r.version), ['001_selection', '002_restart', '003_machines', '004_policies']);
  const cols = db.prepare('PRAGMA table_info(patch_runs)').all().map((c) => c.name);
  assert.ok(cols.includes('selected_packages') && cols.includes('held_back') && cols.includes('restart_state') && cols.includes('restart_downtime_s'));
});

test('an older database keeps its patch runs when it is upgraded, and the upgrade runs only once', () => {
  // The patch_runs table exactly as 1.24.2 left it, with a hypervisor connection and a run that has data in every old column.
  const old = new Database(':memory:');
  old.pragma('foreign_keys = ON');
  old.exec(`CREATE TABLE hypervisor_connections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT);
    CREATE TABLE guest_winrm_credentials (id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id INTEGER NOT NULL, vmid TEXT NOT NULL, host TEXT, port INTEGER DEFAULT 5985, username TEXT, password TEXT);
    CREATE TABLE patch_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id INTEGER NOT NULL, node TEXT NOT NULL, guest_type TEXT NOT NULL, vmid TEXT NOT NULL, vm_name TEXT, os_family TEXT,
      status TEXT NOT NULL DEFAULT 'dry_run', packages_affected TEXT, dry_run_output TEXT, apply_output TEXT, error TEXT, triggered_by TEXT, approved_by TEXT, created_at TEXT DEFAULT (datetime('now')),
      started_at TEXT, completed_at TEXT, guest_host TEXT, reboot_required INTEGER, reboot_packages TEXT, blockers TEXT, paused_units TEXT, failure_reason TEXT,
      FOREIGN KEY (connection_id) REFERENCES hypervisor_connections(id) ON DELETE CASCADE);
    INSERT INTO hypervisor_connections (name) VALUES ('pve');
    INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, apply_output, triggered_by, approved_by, guest_host, reboot_required, reboot_packages, failure_reason)
      VALUES (1, 'pve1', 'qemu', '100', 'box', 'debian', 'completed', '[{"name":"curl"}]', 'done', 'sasa', 'sasa', '10.0.0.5', 1, '["kernel"]', '{"code":"x"}');`);
  const { migrate } = require('../src/db/patch');
  assert.deepEqual(migrate(old), ['001_selection', '002_restart', '003_machines', '004_policies']);
  assert.deepEqual(migrate(old), []);
  const r = old.prepare('SELECT * FROM patch_runs').get();
  assert.deepEqual(
    [r.id, r.connection_id, r.machine_id, r.vmid, r.vm_name, r.status, r.packages_affected, r.apply_output, r.approved_by, r.guest_host, r.reboot_required, r.reboot_packages, r.failure_reason, r.selected_packages, r.restart_state],
    [1, 1, null, '100', 'box', 'completed', '[{"name":"curl"}]', 'done', 'sasa', '10.0.0.5', 1, '["kernel"]', '{"code":"x"}', null, null]
  );
  assert.deepEqual(old.prepare('PRAGMA foreign_key_check').all(), []);
  // a run belongs to a connection OR a machine — never both, never neither
  const ins = (c, m) => old.prepare("INSERT INTO patch_runs (connection_id, machine_id, node, guest_type, vmid) VALUES (?,?, 'n','machine','1')").run(c, m);
  old.prepare("INSERT INTO machines (name, host) VALUES ('pc1', '10.0.0.9')").run();
  assert.doesNotThrow(() => ins(null, 1));
  assert.throws(() => ins(1, 1));
  assert.throws(() => ins(null, null));
  // deleting a connection still removes its runs; deleting a machine removes its runs
  old.prepare('DELETE FROM hypervisor_connections WHERE id = 1').run();
  old.prepare('DELETE FROM machines WHERE id = 1').run();
  assert.equal(old.prepare('SELECT COUNT(*) n FROM patch_runs').get().n, 0);
  assert.ok(old.prepare("SELECT 1 FROM pragma_table_info('guest_winrm_credentials') WHERE name = 'use_https'").get());
  // the policy tables exist and a result can outlive its policy
  old.prepare("INSERT INTO patch_policies (name, schedule_type, schedule_time) VALUES ('p', 'daily', '03:00')").run();
  old.prepare("INSERT INTO patch_policy_runs (policy_id, policy_name) VALUES (1, 'p')").run();
  old.prepare('DELETE FROM patch_policies WHERE id = 1').run();
  assert.equal(old.prepare('SELECT policy_id FROM patch_policy_runs').get().policy_id, null);
});

// ── the check ──────────────────────────────────────────────────────────────

test('a Debian check stores new packages, the security flag and what apt keeps back', async () => {
  const aptOut = [
    'The following packages have been kept back:', '  libfoo2', 'The following packages will be upgraded:',
    'Inst curl [8.5.0-2ubuntu10.5] (8.5.0-2ubuntu10.6 Ubuntu:24.04/noble-security [amd64])',
    'Inst linux-image-6.8.0-50-generic (6.8.0-50.51 Ubuntu:24.04/noble-updates [amd64])', '0 upgraded, 1 newly installed',
  ].join('\n');
  const asked = [];
  const run = await patch.runDryRun({ connectionId: connId, conn: {}, node: 'pve1', guestType: 'lxc', vmid: '102', vmName: 'deb', triggeredBy: 't' }, {
    osFamily: 'debian',
    exec: async (cmd) => { asked.push(cmd); return cmd === INSPECT.debian ? ok('REBOOT:no\nINSPECT_DONE') : ok(aptOut); },
  });
  assert.match(asked[0], /apt-get -s -o Debug::NoLocking=1 upgrade --with-new-pkgs/);
  assert.equal(run.status, 'awaiting_approval');
  const pk = JSON.parse(run.packages_affected);
  assert.deepEqual(pk.map((p) => [p.name, p.security, p.is_new]), [['curl', true, false], ['linux-image-6.8.0-50-generic', false, true]]);
  assert.deepEqual(JSON.parse(run.held_back), ['libfoo2']);
});

test('a Windows check stores the update ids, and nothing found means up to date', async () => {
  const lines = `UPD|${ID1.toUpperCase()}|KB5044273|512.3|1|1|Cumulative Update\nUPD|${ID2}||0.8|0|0|Defender definitions`;
  const run = await patch.runDryRun({ connectionId: connId, conn: {}, node: 'pve1', guestType: 'qemu', vmid: '103', vmName: 'win', triggeredBy: 't' }, {
    osFamily: 'windows', exec: async (cmd) => (cmd === INSPECT.windows ? ok('REBOOT:yes\nPKG:Windows Update is waiting for a restart\nINSPECT_DONE') : ok(lines)),
  });
  assert.deepEqual(JSON.parse(run.packages_affected).map((p) => [p.id, p.kb, p.security, p.reboot]), [[ID1, 'KB5044273', true, true], [ID2, null, false, false]]);
  assert.equal(run.reboot_required, 1, 'a restart that was already waiting is noticed at check time');
  const none = await patch.runDryRun({ connectionId: connId, conn: {}, node: 'pve1', guestType: 'qemu', vmid: '104', triggeredBy: 't' }, { osFamily: 'windows', exec: async (cmd) => (cmd === INSPECT.windows ? ok('REBOOT:no\nINSPECT_DONE') : ok('SearchComplete. ResultCode=2 UpdatesFound=0')) });
  assert.equal(none.status, 'up_to_date');
  await assert.rejects(patch.runDryRun({ connectionId: connId, conn: {}, node: 'pve1', guestType: 'qemu', vmid: '105', triggeredBy: 't' }, { osFamily: 'windows', exec: async () => ok('___SEARCH_FAILED___ 0x8024402C boom') }), /Windows Update search failed/);
});

// ── an install on Linux ────────────────────────────────────────────────────

test('linux: with no selection everything is installed with --with-new-pkgs, and a waiting restart is noticed', async () => {
  const id = mkRun({ packages: DEB_PKGS });
  const m = fakeLinux({ rebootAfter: true });
  assert.deepEqual(await patch.applyPatches(id, 'admin', {}, { exec: m.exec }), { status: 'completed' });
  assert.equal(m.applied.length, 1);
  assert.match(m.applied[0], /upgrade --with-new-pkgs/);
  const r = row(id);
  assert.deepEqual([r.status, r.selected_packages, r.reboot_required], ['completed', null, 1]);
});

test('linux: only the chosen packages are installed, and the choice is kept on the run', async () => {
  const id = mkRun({ packages: DEB_PKGS });
  const m = fakeLinux();
  await patch.applyPatches(id, 'admin', { selected: ['linux-image-6.8.0-50-generic', 'curl'] }, { exec: m.exec });
  assert.match(m.applied[0], /apt-get -y [^;]* install curl linux-image-6\.8\.0-50-generic 2>&1/);
  assert.doesNotMatch(m.applied[0], /upgrade --with-new-pkgs/);
  const r = row(id);
  assert.equal(r.status, 'completed');
  assert.deepEqual(JSON.parse(r.selected_packages), ['curl', 'linux-image-6.8.0-50-generic'], 'in the order of the check');
});

test('an empty or foreign selection is refused before anything is done, and the run stays approvable', async () => {
  const id = mkRun({ packages: DEB_PKGS });
  const m = fakeLinux();
  for (const selected of [[], ['nginx'], ['curl; reboot'], 'curl']) {
    await assert.rejects(patch.applyPatches(id, 'admin', { selected }, { exec: m.exec }), (e) => e.status === 400);
  }
  assert.equal(m.applied.length, 0);
  assert.equal(row(id).status, 'awaiting_approval');
});

test('linux: a failed install is diagnosed and reported as failed', async () => {
  const id = mkRun({ packages: DEB_PKGS });
  const m = { exec: async (c) => (c === INSPECT.debian ? ok('REBOOT:no\nINSPECT_DONE') : ok('E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 99 (unattended-upgr)\n___EXIT_100___', 100)) };
  await patch.applyPatches(id, 'admin', {}, { exec: m.exec });
  const r = row(id);
  assert.equal(r.status, 'failed');
  assert.equal(JSON.parse(r.failure_reason).code, 'lock');
});

// ── an install on Windows ──────────────────────────────────────────────────

test('windows: the chosen updates run as a SYSTEM task, the log is followed, and the machine is cleaned up', async () => {
  const id = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  const m = fakeWindows({ polls: 3, rebootInLog: true });
  assert.deepEqual(await patch.applyPatches(id, 'admin', { selected: [ID2.toUpperCase()], detachPollMs: 1 }, { exec: m.exec }), { status: 'completed' });

  assert.match(m.script, new RegExp(`\\$ids = @\\('${ID2}'\\)`), 'only the chosen id is in the script');
  assert.doesNotMatch(m.script, new RegExp(ID1));
  assert.ok(m.pollCount >= 4, 'the log was followed over several polls');
  assert.equal(m.cleanup.length, 1);
  assert.match(m.cleanup[0], /patch-\d+\.log/, 'on success the log is removed too (the clean-up of a failed run keeps it, see below)');

  const r = row(id);
  assert.equal(r.status, 'completed');
  assert.deepEqual(JSON.parse(r.selected_packages), [ID2]);
  assert.match(r.apply_output, /Queued: Cumulative update/);
  assert.match(r.apply_output, /REBOOT REQUIRED/);
  assert.equal(r.reboot_required, 1, 'Windows Update said so in its log, although the registry look found no flag');
  assert.match(r.reboot_packages, /Windows Update asked for a restart/);
});

test('windows: with no selection every pending update is installed, and the registry flag is used', async () => {
  const id = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  const m = fakeWindows({ polls: 1, rebootRegistry: true });
  await patch.applyPatches(id, 'admin', { detachPollMs: 1 }, { exec: m.exec });
  assert.match(m.script, /\$ids = @\(\)/);
  const r = row(id);
  assert.deepEqual([r.status, r.selected_packages, r.reboot_required], ['completed', null, 1]);
});

test('windows: exit code 2 (some updates were not installed) is a failed run with a clear reason, and the log stays on the machine', async () => {
  const id = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  const m = fakeWindows({ code: 2, polls: 1 });
  await patch.applyPatches(id, 'admin', { detachPollMs: 1 }, { exec: m.exec });
  const r = row(id);
  assert.equal(r.status, 'failed');
  assert.equal(JSON.parse(r.failure_reason).code, 'partial');
  await new Promise((resolve) => setTimeout(resolve, 20)); // the clean-up is not awaited
  assert.equal(m.cleanup.length, 1);
  assert.match(m.cleanup[0], /\.ps1/, 'the script is removed');
  assert.doesNotMatch(m.cleanup[0], /\.log/, 'the log is kept for whoever has to look at the failure');
});

test('windows: a machine that cannot start the task, and one that is lost during the update, are reported with their reason', async () => {
  const idA = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  await assert.rejects(patch.applyPatches(idA, 'admin', { detachPollMs: 1 }, { exec: fakeWindows({ startReply: 'nothing useful' }).exec }), /Could not start the update task/);
  assert.equal(row(idA).status, 'failed');
  assert.equal(JSON.parse(row(idA).failure_reason).code, 'windows_start');

  const idB = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  await assert.rejects(patch.applyPatches(idB, 'admin', { detachPollMs: 1 }, { exec: fakeWindows({ loseContact: true }).exec }), /Lost contact/);
  const rb = row(idB);
  assert.equal(rb.status, 'failed');
  assert.equal(JSON.parse(rb.failure_reason).code, 'agent_lost');
  assert.match(rb.apply_output, /Lost contact/);
});

test('windows: a selection that is not a GUID never reaches the machine', async () => {
  const id = mkRun({ os_family: 'windows', guest_type: 'qemu', packages: WIN_PKGS });
  const m = fakeWindows();
  await assert.rejects(patch.applyPatches(id, 'admin', { selected: ["x'; calc; '"] }, { exec: m.exec }), (e) => e.status === 400);
  assert.equal(m.calls.length, 0);
  assert.equal(row(id).status, 'awaiting_approval');
});
