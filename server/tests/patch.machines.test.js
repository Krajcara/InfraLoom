'use strict';

// Standalone Windows machines: who may add them, what is validated, that the password never leaves the server, the connection test
// against a fake WinRM endpoint (good login, wrong password, a non-administrator), a check of updates, and the restart default by kind.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3-multiple-ciphers');
const { startServer, clientsFor } = require('./_helpers');
const { startFakeWinrm } = require('./_fakeWinrm');

const KEY = crypto.randomBytes(32).toString('hex');
const ID1 = '22222222-aaaa-bbbb-cccc-000000000001';
let srv; let c; let store; let fake;
const M = '/api/patch-management/machines';

test.before(async () => {
  fake = await startFakeWinrm({ updates: [{ id: ID1, kb: 'KB5044273', mb: '512.3', sec: true, reboot: true, title: '2024-10 Cumulative Update' }] });
  srv = await startServer({ DB_ENCRYPTION_KEY: KEY });
  c = await clientsFor(srv);
  store = new Database(path.join(srv.dir, 'infraloom.db'));
  store.pragma(`key='${KEY}'`);
});
test.after(() => { store?.close(); srv?.stop(); fake?.stop(); });

const good = (extra = {}) => ({ name: `pc-${Math.random().toString(36).slice(2, 8)}`, host: '127.0.0.1', kind: 'server', username: 'admin', password: 'secret', port: fake.port, ...extra });

test('only administrators add, change and delete machines; everybody signed in can read them', async () => {
  assert.equal((await c.anon.get(M)).status, 401);
  assert.equal((await c.viewer.post(M, good())).status, 403);
  assert.equal((await c.operator.post(M, good())).status, 403);
  const made = await c.admin.post(M, good({ name: 'srv-ad' }));
  assert.equal(made.status, 201);
  const id = made.body.machine.id;
  assert.equal((await c.viewer.get(M)).status, 200);
  assert.equal((await c.operator.put(`${M}/${id}`, { notes: 'x' })).status, 403);
  assert.equal((await c.viewer.del(`${M}/${id}`)).status, 403);
  assert.equal((await c.admin.del(`${M}/${id}`)).status, 200);
  assert.equal((await c.admin.del(`${M}/${id}`)).status, 404);
});

test('the password is never returned, and an update without one keeps it', async () => {
  const made = await c.admin.post(M, good({ name: 'pw-test' }));
  assert.equal(made.body.machine.password, undefined);
  assert.equal(made.body.machine.has_password, true);
  const id = made.body.machine.id;
  const list = await c.viewer.get(M);
  assert.ok(!JSON.stringify(list.body).includes('secret'));
  await c.admin.put(`${M}/${id}`, { notes: 'hello', password: '' });
  await c.admin.put(`${M}/${id}`, { notes: 'again', password: '***' });
  assert.equal(store.prepare('SELECT password FROM machines WHERE id = ?').get(id).password, 'secret');
  await c.admin.put(`${M}/${id}`, { password: 'new-one' });
  assert.equal(store.prepare('SELECT password FROM machines WHERE id = ?').get(id).password, 'new-one');
  const log = store.prepare("SELECT details FROM audit_log WHERE action = 'patch.machine_update' AND entity_id = ? ORDER BY id DESC").get(String(id));
  assert.ok(!log.details.includes('new-one'), 'the audit log has no password');
});

test('bad input is refused', async () => {
  for (const bad of [{ name: '' }, { host: 'bad host!' }, { host: 'a;b' }, { kind: 'laptop' }, { port: 0 }, { port: 70000 }, { port: 'x' }, { use_https: 'yes' }, { username: '' }, { password: undefined }, { force_close: 'no' }]) {
    const r = await c.admin.post(M, { ...good(), ...bad });
    assert.equal(r.status, 400, JSON.stringify(bad));
  }
  const dup = good({ name: 'dup-name' });
  assert.equal((await c.admin.post(M, dup)).status, 201);
  assert.equal((await c.admin.post(M, { ...dup, name: 'DUP-NAME' })).status, 409, 'names are unique, ignoring case');
});

test('defaults follow the kind and HTTPS: servers close applications, workstations do not; HTTPS moves the port to 5986', async () => {
  const srvM = (await c.admin.post(M, { ...good(), port: undefined })).body.machine;
  assert.equal(srvM.force_close, true);
  assert.equal(srvM.port, 5985);
  const ws = (await c.admin.post(M, { ...good({ kind: 'workstation', use_https: true }), port: undefined })).body.machine;
  assert.equal(ws.force_close, false);
  assert.equal(ws.port, 5986);
  assert.equal(ws.use_https, true);
  const flipped = (await c.admin.put(`${M}/${ws.id}`, { use_https: false })).body.machine;
  assert.equal(flipped.port, 5985, 'the default port follows the switch');
  const custom = (await c.admin.post(M, good({ use_https: true, port: 9443 }))).body.machine;
  assert.equal((await c.admin.put(`${M}/${custom.id}`, { use_https: false })).body.machine.port, 9443, 'a custom port is left alone');
});

test('connection test: good login, wrong password, not an administrator, nothing listening', async () => {
  const id = (await c.admin.post(M, good())).body.machine.id;
  assert.equal((await c.operator.post(`${M}/${id}/test`, {})).status, 403);
  const ok = (await c.admin.post(`${M}/${id}/test`, {})).body;
  assert.equal(ok.ok, true);
  assert.deepEqual([ok.computer, ok.os, ok.admin, ok.updateService], ['WS01', 'Microsoft Windows Server 2022 Standard', true, 'Running']);
  assert.deepEqual(ok.warnings, []);
  assert.ok(fake.seen.auth.includes(`Basic ${Buffer.from('admin:secret').toString('base64')}`));

  const wrong = (await c.admin.post(M, good({ password: 'nope' }))).body.machine.id;
  const w = (await c.admin.post(`${M}/${wrong}/test`, {})).body;
  assert.equal(w.ok, false);
  assert.match(w.error, /401/);
  assert.match(w.hint, /Basic authentication|user name and password/);

  const dead = (await c.admin.post(M, good({ port: 1 }))).body.machine.id;
  const d = (await c.admin.post(`${M}/${dead}/test`, {})).body;
  assert.equal(d.ok, false);
  assert.ok(d.hint, 'there is a hint for a refused connection');

  const nonAdmin = await startFakeWinrm({ admin: false });
  const na = (await c.admin.post(M, good({ port: nonAdmin.port }))).body.machine.id;
  const n = (await c.admin.post(`${M}/${na}/test`, {})).body;
  nonAdmin.stop();
  assert.equal(n.ok, true);
  assert.equal(n.admin, false);
  assert.match(n.warnings[0], /not an administrator/);
});

test('a check of a machine lists its updates; the run belongs to the machine, and shows up in the overview', async () => {
  const m = (await c.admin.post(M, good({ name: 'check-me' }))).body.machine;
  assert.equal((await c.viewer.post(`${M}/${m.id}/dry-run`, {})).status, 403);
  const r = await c.operator.post(`${M}/${m.id}/dry-run`, {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.run.status, 'awaiting_approval');
  assert.equal(r.body.run.os_family, 'windows');
  assert.equal(r.body.run.connection_id, null);
  assert.equal(r.body.run.machine_id, m.id);
  assert.equal(r.body.run.vm_name, 'check-me');
  assert.deepEqual(r.body.run.packages_affected.map((p) => [p.id, p.kb, p.security, p.reboot]), [[ID1, 'KB5044273', true, true]]);
  const ov = await c.viewer.get('/api/patch-management/overview');
  const row = ov.body.machines.find((x) => x.id === m.id);
  assert.equal(row.lastRun.status, 'awaiting_approval');
  assert.equal(row.lastRun.packages, 1);
  assert.equal(row.password, undefined);
});

test('restart of a machine: /f follows the machine, a restart can be planned and cancelled, and deleting the machine removes its runs', async () => {
  const ws = (await c.admin.post(M, good({ name: 'ws-restart', kind: 'workstation' }))).body.machine;
  const run = store.prepare(`INSERT INTO patch_runs (machine_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, triggered_by, reboot_required)
    VALUES (?, 'machine', 'machine', ?, 'ws-restart', 'windows', 'completed', '[]', 't', 1)`).run(ws.id, String(ws.id)).lastInsertRowid;
  const at = new Date(Date.now() + 3600000).toISOString();
  const r = await c.admin.post(`/api/patch-management/runs/${run}/restart`, { when: 'at', at });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.run.restart_force, false, 'a workstation does not force applications closed by default');
  assert.equal((await c.admin.post(`/api/patch-management/runs/${run}/restart`, { when: 'at', at })).status, 409);
  assert.equal((await c.admin.post(`/api/patch-management/runs/${run}/restart/cancel`, {})).status, 200);
  await c.admin.put(`${M}/${ws.id}`, { force_close: true });
  assert.equal((await c.admin.post(`/api/patch-management/runs/${run}/restart`, { when: 'at', at })).body.run.restart_force, true);
  await c.admin.del(`${M}/${ws.id}`);
  assert.equal(store.prepare('SELECT COUNT(*) n FROM patch_runs WHERE id = ?').get(run).n, 0);
});

test('guest WinRM credentials accept HTTPS and the default port follows it', async () => {
  const connId = store.prepare("INSERT INTO hypervisor_connections (type, name, url) VALUES ('hyperv', 'hv', 'http://hv.invalid')").run().lastInsertRowid;
  const url = `/api/hypervisors/connections/${connId}/vms/vm1/winrm-credentials`;
  assert.equal((await c.admin.put(url, { host: '10.0.0.7', username: 'a', password: 'p', use_https: 'yes' })).status, 400);
  assert.equal((await c.admin.put(url, { host: '10.0.0.7', username: 'a', password: 'p', use_https: true })).status, 200);
  const got = (await c.admin.get(url)).body;
  assert.equal(got.use_https, true);
  assert.equal(got.port, 5986);
  assert.equal(got.password, undefined);
});
