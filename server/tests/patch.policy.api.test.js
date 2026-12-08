'use strict';

// Patch policies over HTTP: who may change them, what is refused, the next time, and a real "run now" against a fake WinRM computer.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3-multiple-ciphers');
const { startServer, clientsFor } = require('./_helpers');
const { startFakeWinrm } = require('./_fakeWinrm');

const KEY = crypto.randomBytes(32).toString('hex');
let srv; let c; let store; let fake; let machineId;
const P = '/api/patch-management/policies';
const ID1 = '44444444-aaaa-bbbb-cccc-000000000001';

test.before(async () => {
  fake = await startFakeWinrm({ updates: [{ id: ID1, kb: 'KB1', mb: '10', sec: true, reboot: false, title: 'Update one' }] });
  srv = await startServer({ DB_ENCRYPTION_KEY: KEY });
  c = await clientsFor(srv);
  store = new Database(path.join(srv.dir, 'infraloom.db'));
  store.pragma(`key='${KEY}'`);
  const m = await c.admin.post('/api/patch-management/machines', { name: 'pc-policy', host: '127.0.0.1', kind: 'server', username: 'admin', password: 'secret', port: fake.port });
  machineId = m.body.machine.id;
});
test.after(() => { store?.close(); srv?.stop(); fake?.stop(); });

let n = 0;
const body = (extra = {}) => ({ name: `pol-${++n}`, schedule_type: 'weekly', schedule_days: [0], schedule_time: '03:00', action: 'check', ...extra });

test('only administrators create, change, delete and run policies; everybody signed in can read them', async () => {
  assert.equal((await c.anon.get(P)).status, 401);
  assert.equal((await c.viewer.post(P, body())).status, 403);
  assert.equal((await c.operator.post(P, body())).status, 403);
  const made = await c.admin.post(P, body());
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.policy.id;
  assert.equal((await c.viewer.get(P)).status, 200);
  assert.equal((await c.viewer.get(`${P}/runs`)).status, 200);
  assert.equal((await c.operator.put(`${P}/${id}`, { enabled: false })).status, 403);
  assert.equal((await c.operator.post(`${P}/${id}/run`, {})).status, 403);
  assert.equal((await c.viewer.del(`${P}/${id}`)).status, 403);
  assert.equal((await c.admin.del(`${P}/${id}`)).status, 200);
  assert.equal((await c.admin.del(`${P}/${id}`)).status, 404);
});

test('what is stored: the next run is worked out, the schedule is described, defaults are applied', async () => {
  const r = (await c.admin.post(P, body({ schedule_type: 'daily', schedule_time: '23:59' }))).body.policy;
  assert.equal(r.restart, 'none');
  assert.equal(r.window_minutes, 120);
  assert.equal(r.parallel, 2);
  assert.equal(r.scope, 'all');
  assert.equal(r.schedule_text, 'Every day at 23:59');
  assert.ok(Date.parse(r.next_run_at) > Date.now() && Date.parse(r.next_run_at) < Date.now() + 25 * 3600000);
  const off = (await c.admin.put(`${P}/${r.id}`, { enabled: false })).body.policy;
  assert.equal(off.next_run_at, null, 'a disabled policy has no next run');
  assert.ok(Date.parse((await c.admin.put(`${P}/${r.id}`, { enabled: true })).body.policy.next_run_at) > Date.now());
});

test('bad input is refused', async () => {
  const bads = [
    { name: '' }, { schedule_type: 'hourly' }, { schedule_time: '25:00' }, { schedule_days: [] }, { schedule_days: [9] },
    { schedule_type: 'cron', cron: 'nope' }, { schedule_type: 'monthly', schedule_dom: 40 }, { schedule_type: 'once', run_at: '2020-01-01T00:00:00Z' },
    { action: 'everything' }, { restart: 'always' }, { action: 'check', restart: 'if_needed' }, { window_minutes: 5 }, { window_minutes: 5000 }, { window_minutes: 'x' },
    { parallel: 0 }, { parallel: 6 }, { scope: 'some' }, { scope: 'selected', include_targets: [] }, { include_targets: ['rm -rf'] }, { exclude_targets: [5] }, { enabled: 'yes' },
  ];
  for (const bad of bads) {
    const r = await c.admin.post(P, body(bad));
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.ok(r.body.error);
  }
  const dup = body({ name: 'same-name' });
  assert.equal((await c.admin.post(P, dup)).status, 201);
  assert.equal((await c.admin.post(P, { ...dup, name: 'SAME-NAME' })).status, 409);
});

test('a one-time policy that has run can be renamed but not switched back on without a new date', async () => {
  const soon = new Date(Date.now() + 3600000).toISOString();
  const p = (await c.admin.post(P, body({ schedule_type: 'once', run_at: soon }))).body.policy;
  store.prepare("UPDATE patch_policies SET run_at = ?, enabled = 0, next_run_at = NULL WHERE id = ?").run('2020-01-01T00:00:00.000Z', p.id);
  assert.equal((await c.admin.put(`${P}/${p.id}`, { name: 'renamed-once' })).status, 200);
  assert.equal((await c.admin.put(`${P}/${p.id}`, { enabled: true })).status, 400);
  assert.equal((await c.admin.put(`${P}/${p.id}`, { enabled: true, run_at: new Date(Date.now() + 7200000).toISOString() })).status, 200);
});

test('run now on a real (fake-WinRM) computer: the result is recorded with the machine, and survives deleting the policy', async () => {
  const p = (await c.admin.post(P, body({ scope: 'selected', include_targets: [`m:${machineId}`], action: 'check' }))).body.policy;
  const prev = await c.viewer.get(`${P}/${p.id}/preview`);
  assert.deepEqual(prev.body.targets.map((t) => t.key), [`m:${machineId}`]);
  const r = await c.admin.post(`${P}/${p.id}/run`, {});
  assert.equal(r.status, 200);
  let run;
  for (let i = 0; i < 100; i++) {
    run = (await c.viewer.get(`${P}/runs?policy_id=${p.id}`)).body.runs[0];
    if (run && run.status !== 'running') break;
    await new Promise((x) => setTimeout(x, 100));
  }
  assert.equal(run.status, 'done', JSON.stringify(run));
  assert.equal(run.trigger, 'manual');
  assert.deepEqual(run.summary, { checked: 1 });
  const detail = (await c.viewer.get(`${P}/runs/${run.id}`)).body;
  assert.equal(detail.items.length, 1);
  assert.equal(detail.items[0].target_label, 'pc-policy');
  assert.equal(detail.items[0].outcome, 'checked');
  assert.match(detail.items[0].note, /1 update/);
  assert.ok(detail.items[0].patch_run_id, 'linked to the check that was made');
  const audit = store.prepare("SELECT 1 FROM audit_log WHERE action = 'patch.policy_run' AND entity_id = ?").get(String(p.id));
  assert.ok(audit);
  await c.admin.del(`${P}/${p.id}`);
  assert.equal((await c.viewer.get(`${P}/runs/${run.id}`)).status, 200, 'the result stays');
  assert.equal((await c.viewer.get(`${P}/runs/${run.id}`)).body.run.policy_id, null);
});

test('the list of everything a policy could cover includes the standalone computers', async () => {
  const t = (await c.viewer.get(`${P}/targets`)).body;
  assert.ok(t.targets.some((x) => x.key === `m:${machineId}` && x.group === 'Standalone computers'));
});
