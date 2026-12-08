'use strict';

// Scheduled restart against a throw-away encrypted database and a fake machine that can be switched off and on.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-rst-'));
const hex = () => crypto.randomBytes(32).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test', DB_PATH: path.join(dir, 'infraloom.db'), DB_ENCRYPTION_KEY: hex(), APP_SECRET: hex(), BACKUP_ENCRYPTION_PASSWORD: hex() });

const db = require('../src/db/database');
const svc = require('../src/services/patchRestartService');
const { BOOT_COMMANDS, restartCommand } = require('../src/lib/patchRestart');
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const connId = db.prepare("INSERT INTO hypervisor_connections (type, name, url) VALUES ('proxmox', 'pve', 'https://pve.test:8006')").run().lastInsertRowid;
let vm = 200;
const mkRun = (os_family = 'debian', status = 'completed') => db.prepare(
  `INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by, reboot_required)
   VALUES (?, 'pve1', 'qemu', ?, 'box', ?, ?, '[]', 'tester', 1)`
).run(connId, String(vm++), os_family, status).lastInsertRowid;
const row = (id) => db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id);
const FAST = { wait: { pollMs: 1, maxMs: 400, noRestartMs: 150 } };

/** A machine: up with a boot id; after the restart command it is down for `downPolls` boot reads, then up with a new id. */
function machine({ os = 'debian', downPolls = 3, ignoreRestart = false, refuse = false, unreachable = false } = {}) {
  const m = { boot: os === 'windows' ? '2026-12-01T01:00:00.0000000Z' : 'aaaa1111-0000-0000-0000-000000000000-1', down: 0, pending: false, commands: [] };
  m.exec = async (command) => {
    m.commands.push(command);
    if (unreachable) throw new Error('connection refused');
    if (command === BOOT_COMMANDS[os]) {
      if (m.down > 0) { m.down--; if (m.down === 0) m.boot = os === 'windows' ? '2026-12-08T23:01:00.0000000Z' : 'bbbb2222-0000-0000-0000-000000000000-2'; throw new Error('timeout'); }
      return { exitCode: 0, stdout: `BOOT:${m.boot}\n`, stderr: '' };
    }
    if (command.includes('RESTART_SCHEDULED')) {
      if (refuse) return { exitCode: 0, stdout: 'RESTART_FAILED 5\n', stderr: '' };
      if (!ignoreRestart) m.down = downPolls;
      return { exitCode: 0, stdout: 'RESTART_SCHEDULED\n', stderr: '' };
    }
    return { exitCode: 0, stdout: 'INSPECT_DONE\nREBOOT:no\n', stderr: '' };
  };
  return m;
}

test('a restart is only planned after a finished run; one at a time per machine', () => {
  assert.throws(() => svc.scheduleRestart(mkRun('debian', 'awaiting_approval'), { by: 'a' }), /finished run/);
  assert.throws(() => svc.scheduleRestart(99999, { by: 'a' }), /Not found/);
  const id = mkRun();
  svc.scheduleRestart(id, { at: new Date(Date.now() + 3600000).toISOString(), by: 'a' });
  // a second run of the same machine
  const again = db.prepare("INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by) SELECT connection_id, node, guest_type, vmid, vm_name, os_family, 'completed', '[]', 'x' FROM patch_runs WHERE id = ?").run(id).lastInsertRowid;
  assert.throws(() => svc.scheduleRestart(again, { by: 'a' }), (e) => e.status === 409);
  assert.equal(svc.cancelRestart(id), true);
  assert.equal(row(id).restart_state, 'cancelled');
  assert.equal(svc.cancelRestart(id), false, 'cancelling twice does nothing');
  svc.scheduleRestart(again, { at: new Date(Date.now() + 3600000).toISOString(), by: 'a' }); // free again
  assert.throws(() => svc.scheduleRestart(mkRun(), { at: '2020-01-01T00:00:00Z', by: 'a' }), (e) => e.status === 400);
});

test('restart now: boot id changes, downtime is measured, the "needs restart" flag clears', async () => {
  const id = mkRun();
  svc.scheduleRestart(id, { by: 'a' }, Date.now());
  const m = machine({ downPolls: 3 });
  await svc.executeRestart(id, { exec: m.exec, ...FAST });
  const r = row(id);
  assert.equal(r.restart_state, 'done', r.restart_note);
  assert.ok(r.restart_downtime_s >= 0);
  assert.match(r.restart_boot_before, /^aaaa1111/);
  assert.equal(r.reboot_required, 0);
  assert.ok(m.commands.some((c) => c === restartCommand('debian')), 'the Linux restart command was sent');
});

test('Windows: /f follows the per-machine setting unless the request says otherwise', async () => {
  const a = mkRun('windows'); const b = mkRun('windows'); const c = mkRun('windows');
  const vmOf = (id) => row(id).vmid;
  assert.equal(svc.getForceClose(connId, vmOf(a)), true, 'default is on');
  svc.setForceClose(connId, vmOf(b), false);
  assert.equal(svc.getForceClose(connId, vmOf(b)), false);
  assert.equal(svc.scheduleRestart(a, { by: 'x', at: new Date(Date.now() + 3600000).toISOString() }).restart_force, 1);
  assert.equal(svc.scheduleRestart(b, { by: 'x', at: new Date(Date.now() + 3600000).toISOString() }).restart_force, 0);
  assert.equal(svc.scheduleRestart(c, { by: 'x', force: false, at: new Date(Date.now() + 3600000).toISOString() }).restart_force, 0);
  // and the command that goes out carries it
  const m = machine({ os: 'windows' });
  db.prepare("UPDATE patch_runs SET restart_at = ? WHERE id = ?").run(new Date(Date.now() - 1000).toISOString(), a);
  await svc.executeRestart(a, { exec: m.exec, ...FAST });
  assert.equal(row(a).restart_state, 'done', row(a).restart_note);
  assert.ok(m.commands.some((x) => / \/f /.test(x)), 'shutdown /f was sent');
  svc.setForceClose(connId, vmOf(b), true); // upsert
  assert.equal(svc.getForceClose(connId, vmOf(b)), true);
});

test('failures are said plainly: unreachable, refused, never went down, never came back', async () => {
  const cases = [
    [{ unreachable: true }, /Could not reach/],
    [{ refuse: true }, /refused the restart/],
    [{ ignoreRestart: true }, /never went down/],
    [{ downPolls: 100000 }, /did not come back/],
  ];
  for (const [opts, re] of cases) {
    const id = mkRun();
    svc.scheduleRestart(id, { by: 'a' }, Date.now());
    const m = machine(opts);
    await svc.executeRestart(id, { exec: m.exec, ...FAST });
    const r = row(id);
    assert.equal(r.restart_state, 'failed', JSON.stringify(opts));
    assert.match(r.restart_note, re, JSON.stringify(opts));
  }
});

test('the scheduler: runs what is due, leaves the future alone, marks a long-missed one', async () => {
  const future = mkRun(); const due = mkRun(); const old = mkRun();
  svc.scheduleRestart(future, { at: new Date(Date.now() + 7200000).toISOString(), by: 'a' });
  svc.scheduleRestart(due, { at: new Date(Date.now() + 60000).toISOString(), by: 'a' });
  svc.scheduleRestart(old, { at: new Date(Date.now() + 60000).toISOString(), by: 'a' });
  db.prepare('UPDATE patch_runs SET restart_at = ? WHERE id = ?').run(new Date(Date.now() - 4 * 3600000).toISOString(), old);
  const m = machine();
  await svc.tick(Date.now() + 120000, { exec: m.exec, ...FAST });
  assert.equal(row(old).restart_state, 'missed');
  assert.equal(row(future).restart_state, 'scheduled');
  // the due one runs in the background: wait for it
  for (let i = 0; i < 200 && !['done', 'failed'].includes(row(due).restart_state); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(row(due).restart_state, 'done', row(due).restart_note);
});

test('after InfraLoom itself restarted: a waiting restart is followed on, a starting one is reported', async () => {
  const waiting = mkRun(); const starting = mkRun();
  db.prepare("UPDATE patch_runs SET restart_state='waiting', restart_boot_before='aaaa1111-0000-0000-0000-000000000000-1', restart_started_at=? WHERE id=?").run(new Date().toISOString(), waiting);
  db.prepare("UPDATE patch_runs SET restart_state='running', restart_started_at=? WHERE id=?").run(new Date().toISOString(), starting);
  const m = machine({ downPolls: 2 }); m.down = 2; // the machine is already on its way back
  svc.resume({ exec: m.exec, ...FAST });
  assert.equal(row(starting).restart_state, 'failed');
  for (let i = 0; i < 200 && row(waiting).restart_state === 'waiting'; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(row(waiting).restart_state, 'done', row(waiting).restart_note);
});
