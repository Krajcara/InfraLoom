'use strict';

// Patch policies against a throw-away encrypted database and fake machines: what each action does, what is skipped and why,
// the window, parallelism, restart, and the scheduler (due, late = missed, once, never twice).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-pol-'));
const hex = () => crypto.randomBytes(32).toString('hex');
Object.assign(process.env, { NODE_ENV: 'test', DB_PATH: path.join(dir, 'infraloom.db'), DB_ENCRYPTION_KEY: hex(), APP_SECRET: hex(), BACKUP_ENCRYPTION_PASSWORD: hex() });

const db = require('../src/db/database');
const svc = require('../src/services/patchPolicyService');
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const connId = db.prepare("INSERT INTO hypervisor_connections (type, name, url) VALUES ('proxmox', 'pve', 'https://pve.test:8006')").run().lastInsertRowid;
const machineId = db.prepare("INSERT INTO machines (name, host, username, password) VALUES ('pc1', '10.0.0.9', 'a', 'b')").run().lastInsertRowid;

const guest = (vmid, name) => ({ key: svc.guestKey(connId, 'pve1', 'qemu', vmid), kind: 'guest', connectionId: connId, node: 'pve1', type: 'qemu', vmid: String(vmid), name, label: name, group: 'pve / pve1' });
const machine = { key: svc.machineKey(machineId), kind: 'machine', machineId, name: 'pc1', label: 'pc1', ip: '10.0.0.9', group: 'Standalone computers' };
const TARGETS = [guest(101, 'web'), guest(102, 'db'), guest(103, 'old-centos'), guest(104, 'uptodate'), machine];

let n = 0;
function mkPolicy(over = {}) {
  const p = { name: `p${++n}`, schedule_type: 'daily', schedule_time: '03:00', action: 'all', restart: 'none', window_minutes: 120, parallel: 2, scope: 'all', include_targets: [], exclude_targets: [], ...over };
  const id = db.prepare(`INSERT INTO patch_policies (name, enabled, schedule_type, schedule_time, run_at, action, restart, window_minutes, parallel, scope, include_targets, exclude_targets, next_run_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.name, p.enabled === 0 ? 0 : 1, p.schedule_type, p.schedule_time, p.run_at || null, p.action, p.restart, p.window_minutes, p.parallel, p.scope, JSON.stringify(p.include_targets), JSON.stringify(p.exclude_targets), p.next_run_at || null).lastInsertRowid;
  return id;
}

/** Fake machines: what each one has pending, how its install ends, whether it asks for a restart. */
function fakes(spec = {}) {
  const log = { applied: [], restarted: [], active: 0, maxActive: 0 };
  const PK = {
    web: { os: 'debian', pk: [{ name: 'libssl3', security: true }, { name: 'curl', security: false }], reboot: true },
    db: { os: 'debian', pk: [{ name: 'openssh', security: true }], reboot: false },
    'old-centos': { os: 'rhel', pk: [{ name: 'bash', security: false }] },
    uptodate: { os: 'debian', pk: [] },
    pc1: { os: 'windows', pk: [{ id: '33333333-aaaa-bbbb-cccc-000000000001', name: 'CU', security: true }, { id: '33333333-aaaa-bbbb-cccc-000000000002', name: 'Tool', security: false }], reboot: true },
    ...spec,
  };
  return {
    log,
    deps: {
      listTargets: async () => ({ targets: TARGETS, errors: spec.__errors || [] }),
      dryRun: async (t) => {
        log.active++; log.maxActive = Math.max(log.maxActive, log.active);
        await new Promise((r) => setTimeout(r, 15));
        log.active--;
        const f = PK[t.name];
        if (f.throws) throw new Error(f.throws);
        const id = db.prepare(`INSERT INTO patch_runs (connection_id, machine_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by)
          VALUES (?,?,?,?,?,?,?,?,?, 'policy')`).run(t.kind === 'machine' ? null : connId, t.kind === 'machine' ? t.machineId : null, t.kind === 'machine' ? 'machine' : 'pve1', t.kind === 'machine' ? 'machine' : 'qemu', t.kind === 'machine' ? String(t.machineId) : t.vmid, t.name, f.os, f.pk.length ? 'awaiting_approval' : 'up_to_date', JSON.stringify(f.pk)).lastInsertRowid;
        return db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id);
      },
      apply: async (id, by, opts) => {
        const run = db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(id);
        log.applied.push({ name: run.vm_name, by, selected: opts.selected });
        const f = PK[run.vm_name];
        if (f.applyFails) { db.prepare("UPDATE patch_runs SET status = 'failed', error = 'dpkg was interrupted' WHERE id = ?").run(id); throw new Error('dpkg was interrupted'); }
        db.prepare("UPDATE patch_runs SET status = 'completed', reboot_required = ? WHERE id = ?").run(f.reboot ? 1 : 0, id);
      },
      restart: async (id) => { log.restarted.push(db.prepare('SELECT vm_name FROM patch_runs WHERE id = ?').get(id).vm_name); db.prepare("UPDATE patch_runs SET restart_state = 'done', restart_note = 'back after 40 s' WHERE id = ?").run(id); },
      wait: { pollMs: 1 },
    },
  };
}
const items = (runId) => Object.fromEntries(db.prepare('SELECT * FROM patch_policy_items WHERE policy_run_id = ?').all(runId).map((i) => [i.target_label, i]));

test('"check only" checks everything, installs nothing', async () => {
  const f = fakes();
  const r = await svc.runPolicy(mkPolicy({ action: 'check' }), { trigger: 'manual', by: 'sasa' }, f.deps);
  assert.equal(r.status, 'done');
  assert.equal(f.log.applied.length, 0);
  const it = items(r.runId);
  assert.equal(it.web.outcome, 'checked');
  assert.match(it.web.note, /2 update/);
  assert.equal(it.uptodate.outcome, 'up_to_date');
  assert.deepEqual(r.summary, { checked: 4, up_to_date: 1 });
});

test('"security only": just the security updates; other systems are skipped, not patched with everything', async () => {
  const f = fakes();
  const r = await svc.runPolicy(mkPolicy({ action: 'security' }), {}, f.deps);
  const byName = Object.fromEntries(f.log.applied.map((a) => [a.name, a]));
  assert.deepEqual(byName.web.selected, ['libssl3'], 'Debian: the security package by name');
  assert.equal(byName.db.selected, undefined, 'everything pending is security = a full upgrade');
  assert.deepEqual(byName.pc1.selected, ['33333333-aaaa-bbbb-cccc-000000000001'], 'Windows: the update id');
  assert.ok(!byName['old-centos'], 'RHEL was not touched');
  const it = items(r.runId);
  assert.equal(it['old-centos'].outcome, 'skipped');
  assert.match(it['old-centos'].note, /not available for this system/);
  assert.ok(byName.web.by.startsWith('policy:'), 'the approval is the policy');
});

test('"everything": a full upgrade, and a restart only where one is needed and asked for', async () => {
  const f = fakes();
  const r = await svc.runPolicy(mkPolicy({ action: 'all', restart: 'if_needed' }), {}, f.deps);
  assert.ok(f.log.applied.every((a) => a.selected === undefined), 'nothing is narrowed down');
  assert.deepEqual(f.log.restarted.sort(), ['pc1', 'web'], 'only the two that asked for a restart');
  const it = items(r.runId);
  assert.equal(it.web.outcome, 'patched_restarted');
  assert.equal(it.db.outcome, 'patched');
  assert.equal(it.uptodate.outcome, 'up_to_date');
  // without the restart option: patched, with a note
  const g = fakes();
  const r2 = await svc.runPolicy(mkPolicy({ action: 'all', restart: 'none' }), {}, g.deps);
  assert.equal(g.log.restarted.length, 0);
  assert.match(items(r2.runId).web.note, /needs a restart/);
});

test('failures: a machine that cannot be checked or patched is a failure, the others carry on; the run says partial or failed', async () => {
  const f = fakes({ web: { os: 'debian', pk: [{ name: 'x', security: true }], throws: 'No saved credentials' }, db: { os: 'debian', pk: [{ name: 'y', security: true }], applyFails: true } });
  const r = await svc.runPolicy(mkPolicy({ action: 'all' }), {}, f.deps);
  const it = items(r.runId);
  assert.equal(it.web.outcome, 'failed');
  assert.match(it.web.note, /No saved credentials/);
  assert.equal(it.db.outcome, 'failed');
  assert.match(it.db.note, /dpkg was interrupted/);
  assert.equal(it.pc1.outcome, 'patched');
  assert.equal(r.status, 'partial');
  const all = fakes({ web: { os: 'debian', pk: [], throws: 'x' }, db: { os: 'debian', pk: [], throws: 'x' }, 'old-centos': { os: 'rhel', pk: [], throws: 'x' }, uptodate: { os: 'debian', pk: [], throws: 'x' }, pc1: { os: 'windows', pk: [], throws: 'x' } });
  assert.equal((await svc.runPolicy(mkPolicy(), {}, all.deps)).status, 'failed');
});

test('a hypervisor that cannot be listed is reported, not silently ignored', async () => {
  const f = fakes({ __errors: [{ connection: 'pve-down', error: 'connect ECONNREFUSED' }] });
  const r = await svc.runPolicy(mkPolicy({ action: 'check' }), {}, f.deps);
  assert.equal(r.status, 'partial');
  assert.match(items(r.runId)['pve-down'].note, /ECONNREFUSED/);
});

test('scope: everything except some, or only some', async () => {
  const f = fakes();
  const ex = await svc.runPolicy(mkPolicy({ action: 'check', exclude_targets: [TARGETS[0].key, machine.key] }), {}, f.deps);
  assert.deepEqual(Object.keys(items(ex.runId)).sort(), ['db', 'old-centos', 'uptodate']);
  const only = await svc.runPolicy(mkPolicy({ action: 'check', scope: 'selected', include_targets: [TARGETS[1].key] }), {}, f.deps);
  assert.deepEqual(Object.keys(items(only.runId)), ['db']);
  const none = await svc.runPolicy(mkPolicy({ action: 'check', scope: 'selected', include_targets: ['m:99999'] }), {}, f.deps);
  assert.equal(db.prepare('SELECT note FROM patch_policy_runs WHERE id = ?').get(none.runId).note, 'No machines matched this policy.');
});

test('the window: a machine whose turn comes after it closed is skipped, never started late', async () => {
  const f = fakes();
  const r = await svc.runPolicy(mkPolicy({ action: 'all', window_minutes: 0, parallel: 1 }), {}, f.deps);
  assert.equal(f.log.applied.length, 0);
  assert.ok(Object.values(items(r.runId)).every((i) => i.outcome === 'skipped' && /window/.test(i.note)));
});

test('parallel: never more machines at a time than the policy allows', async () => {
  const one = fakes(); await svc.runPolicy(mkPolicy({ action: 'check', parallel: 1 }), {}, one.deps);
  assert.equal(one.log.maxActive, 1);
  const three = fakes(); await svc.runPolicy(mkPolicy({ action: 'check', parallel: 3 }), {}, three.deps);
  assert.ok(three.log.maxActive >= 2 && three.log.maxActive <= 3, `max at a time was ${three.log.maxActive}`);
});

test('a machine that is already being patched or restarted is skipped', async () => {
  const f = fakes();
  db.prepare(`INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by) VALUES (?, 'pve1', 'qemu', '101', 'web', 'debian', 'running', '[]', 'x')`).run(connId);
  const r = await svc.runPolicy(mkPolicy({ action: 'check', scope: 'selected', include_targets: [TARGETS[0].key] }), {}, f.deps);
  assert.equal(items(r.runId).web.outcome, 'skipped');
  assert.match(items(r.runId).web.note, /Already being patched/);
});

test('the same policy is never run twice at once', async () => {
  const f = fakes();
  const id = mkPolicy({ action: 'check' });
  const [a, b] = await Promise.all([svc.runPolicy(id, {}, f.deps), svc.runPolicy(id, {}, f.deps)]);
  assert.equal([a, b].filter((x) => x.skipped).length, 1);
});

test('scheduler: runs what is due once, moves the next time on, records a late one as missed, switches a one-time policy off', async () => {
  const f = fakes();
  const now = Date.now();
  const due = mkPolicy({ action: 'check', next_run_at: new Date(now - 60000).toISOString() });
  const late = mkPolicy({ action: 'check', next_run_at: new Date(now - 3 * 3600000).toISOString() });
  const future = mkPolicy({ action: 'check', next_run_at: new Date(now + 3600000).toISOString() });
  const once = mkPolicy({ action: 'check', schedule_type: 'once', run_at: new Date(now - 30000).toISOString(), next_run_at: new Date(now - 30000).toISOString() });
  const off = mkPolicy({ action: 'check', enabled: 0, next_run_at: new Date(now - 60000).toISOString() });
  await Promise.all(await svc.tick(now, f.deps));
  const runsOf = (id) => db.prepare('SELECT status, trigger FROM patch_policy_runs WHERE policy_id = ?').all(id);
  assert.deepEqual(runsOf(due).map((r) => r.status), ['done']);
  assert.deepEqual(runsOf(late).map((r) => r.status), ['missed']);
  assert.deepEqual(runsOf(future), []);
  assert.deepEqual(runsOf(off), []);
  assert.deepEqual(runsOf(once).map((r) => r.status), ['done']);
  const next = (id) => db.prepare('SELECT next_run_at, enabled FROM patch_policies WHERE id = ?').get(id);
  assert.ok(Date.parse(next(due).next_run_at) > now, 'the next time is in the future');
  assert.ok(Date.parse(next(late).next_run_at) > now, 'a missed run does not stick');
  assert.deepEqual([next(once).next_run_at, next(once).enabled], [null, 0]);
  await Promise.all(await svc.tick(now, f.deps));
  assert.equal(runsOf(due).length, 1, 'the same occurrence does not fire twice');
});

test('after a restart of InfraLoom, runs that were in progress are marked failed', () => {
  const id = db.prepare("INSERT INTO patch_policy_runs (policy_name, status) VALUES ('x', 'running')").run().lastInsertRowid;
  svc.cleanupStale();
  const r = db.prepare('SELECT status, note FROM patch_policy_runs WHERE id = ?').get(id);
  assert.equal(r.status, 'failed');
  assert.match(r.note, /restarted/);
});
