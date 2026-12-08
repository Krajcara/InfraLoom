'use strict';

// Patch Management over HTTP on a real throw-away server: who may approve, what an invalid selection does, what a run looks like to the
// browser. The machines themselves do not exist here, so an approved run fails when it tries to reach them — which is fine: what is checked
// is the decision to start (the status code and the audit log), not the update.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3-multiple-ciphers');
const { startServer, clientsFor } = require('./_helpers');

const KEY = crypto.randomBytes(32).toString('hex');
let srv; let c; let store; let connId;
const ID1 = '11111111-aaaa-bbbb-cccc-000000000001';
const ID2 = '11111111-aaaa-bbbb-cccc-000000000002';

test.before(async () => {
  srv = await startServer({ DB_ENCRYPTION_KEY: KEY });
  c = await clientsFor(srv);
  store = new Database(path.join(srv.dir, 'infraloom.db'));
  store.pragma(`key='${KEY}'`);
  connId = store.prepare("INSERT INTO hypervisor_connections (type, name, url) VALUES ('proxmox', 'pve', 'https://pve.invalid:8006')").run().lastInsertRowid;
});
test.after(() => { store?.close(); srv?.stop(); });

const mkRun = (os, packages, extra = {}) => store.prepare(
  `INSERT INTO patch_runs (connection_id, node, guest_type, vmid, vm_name, os_family, status, packages_affected, held_back, triggered_by)
   VALUES (?, 'pve1', ?, ?, 'box', ?, 'awaiting_approval', ?, ?, 'tester')`
).run(connId, os === 'windows' ? 'qemu' : 'lxc', String(100 + Math.floor(Math.random() * 1e6)), os, JSON.stringify(packages), extra.held ? JSON.stringify(extra.held) : null).lastInsertRowid;

const LIN = [{ name: 'curl', current_version: '1', new_version: '2' }, { name: 'libssl3t64', current_version: '1', new_version: '2' }];
const WIN = [{ name: 'Cumulative update', id: ID1, kb: 'KB1', security: true, reboot: true }, { name: 'Defender definitions', id: ID2, kb: 'KB2' }];
const P = '/api/patch-management';

test('a run shows what was kept back, and the selection once there is one', async () => {
  const id = mkRun('debian', LIN, { held: ['libfoo2'] });
  const r = await c.viewer.get(`${P}/runs/${id}`);
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.run.held_back, ['libfoo2']);
  assert.equal(r.body.run.selected_packages, null);
  assert.equal(r.body.run.packages_affected.length, 2);
});

test('only administrators approve; operators and viewers may not, and the run stays as it was', async () => {
  const id = mkRun('debian', LIN);
  assert.equal((await c.anon.post(`${P}/runs/${id}/approve`, {})).status, 401);
  assert.equal((await c.viewer.post(`${P}/runs/${id}/approve`, {})).status, 403);
  assert.equal((await c.operator.post(`${P}/runs/${id}/approve`, { selected: ['curl'] })).status, 403);
  assert.equal(store.prepare('SELECT status FROM patch_runs WHERE id = ?').get(id).status, 'awaiting_approval');
});

test('an empty, foreign or malformed selection is a 400 and starts nothing', async () => {
  const id = mkRun('debian', LIN);
  for (const selected of [[], ['nginx'], ['curl; reboot'], 'curl', [1], { curl: true }]) {
    const r = await c.admin.post(`${P}/runs/${id}/approve`, { selected });
    assert.equal(r.status, 400, JSON.stringify(selected));
    assert.ok(r.body.error);
  }
  assert.equal(store.prepare('SELECT status FROM patch_runs WHERE id = ?').get(id).status, 'awaiting_approval');
  const w = mkRun('windows', WIN);
  assert.equal((await c.admin.post(`${P}/runs/${w}/approve`, { selected: ["x'; calc; '"] })).status, 400);
  assert.equal((await c.admin.post(`${P}/runs/${w}/approve`, { selected: [ID1.slice(0, 12)] })).status, 400);
  assert.equal(store.prepare('SELECT status FROM patch_runs WHERE id = ?').get(w).status, 'awaiting_approval');
});

test('a valid selection is accepted: the answer says how many of how many, and the audit log keeps which', async () => {
  const id = mkRun('debian', LIN);
  const r = await c.admin.post(`${P}/runs/${id}/approve`, { selected: ['libssl3t64'] });
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.selected, r.body.of], [1, 2]);
  const audit = (await c.admin.get('/api/audit-log?limit=100')).body;
  const entry = JSON.stringify(audit);
  assert.ok(entry.includes('patch.approve'));
  assert.ok(entry.includes('libssl3t64'), 'the chosen package is in the audit log');
  // the run leaves "awaiting approval" and records what was chosen (the machine is unreachable here, so it ends as failed)
  let run;
  for (let i = 0; i < 40; i++) {
    run = store.prepare('SELECT status, selected_packages FROM patch_runs WHERE id = ?').get(id);
    if (run.status === 'failed') break;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  assert.equal(run.status, 'failed');
  assert.deepEqual(JSON.parse(run.selected_packages), ['libssl3t64']);
});

test('approving with no selection still means everything, as before', async () => {
  const id = mkRun('debian', LIN);
  const r = await c.admin.post(`${P}/runs/${id}/approve`, {});
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.selected, r.body.of], [2, 2]);
});

test('a run that is not waiting for approval cannot be approved again', async () => {
  const id = mkRun('debian', LIN);
  store.prepare("UPDATE patch_runs SET status = 'completed' WHERE id = ?").run(id);
  assert.equal((await c.admin.post(`${P}/runs/${id}/approve`, { selected: ['curl'] })).status, 400);
});
