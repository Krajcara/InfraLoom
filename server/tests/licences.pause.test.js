'use strict';

// Pausing a licence over HTTP: roles, validation, effect on expiry warnings, lapse by date, renew clears the pause.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3-multiple-ciphers');
const { startServer, clientsFor } = require('./_helpers');

const KEY = crypto.randomBytes(32).toString('hex');
let srv; let c; let store;
const day = (offset) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);

test.before(async () => {
  srv = await startServer({ DB_ENCRYPTION_KEY: KEY });
  c = await clientsFor(srv);
  store = new Database(path.join(srv.dir, 'infraloom.db'));
  store.pragma(`key='${KEY}'`);
});
test.after(() => { store?.close(); srv?.stop(); });

async function mk(extra = {}) {
  const r = await c.admin.post('/api/licences', { vendor: 'V', licence_type: `T${Math.random()}`, expiry_date: day(2), billing_period: 'monthly', ...extra });
  assert.equal(r.status, 201);
  return r.body.id;
}
const get = async (id) => (await c.admin.get('/api/licences?show_hidden=true')).body.licences.find((l) => l.id === id);

test('viewer cannot pause or resume; operator can; unknown id is 404', async () => {
  const id = await mk();
  assert.equal((await c.anon.post(`/api/licences/${id}/pause`, {})).status, 401);
  assert.equal((await c.viewer.post(`/api/licences/${id}/pause`, {})).status, 403);
  assert.equal((await c.viewer.post(`/api/licences/${id}/resume`)).status, 403);
  assert.equal((await c.operator.post(`/api/licences/${id}/pause`, {})).status, 200);
  assert.equal((await c.operator.post(`/api/licences/${id}/resume`)).status, 200);
  assert.equal((await c.admin.post('/api/licences/999999/pause', {})).status, 404);
});

test('until must be a real date and not in the past', async () => {
  const id = await mk();
  for (const bad of ['2026-13-40', '2026-02-30', 'soon', '12/01/2027', day(-1), 5]) {
    assert.equal((await c.admin.post(`/api/licences/${id}/pause`, { until: bad })).status, 400, String(bad));
  }
  assert.equal((await get(id)).paused, false);
  assert.equal((await c.admin.post(`/api/licences/${id}/pause`, { until: day(60), reason: 'no budget' })).status, 200);
});

test('a paused licence shows as paused and leaves the expiry warnings; resume brings it back', async () => {
  const id = await mk({ expiry_date: day(1) });
  assert.equal((await get(id)).expiry_status, 'expiring');
  await c.admin.post(`/api/licences/${id}/pause`, { until: day(60), reason: 'not paying' });
  const l = await get(id);
  assert.equal(l.paused, true);
  assert.equal(l.expiry_status, 'paused');
  assert.equal(l.paused_until, day(60));
  assert.equal(l.pause_reason, 'not paying');
  const { SQL } = { SQL: "SELECT COUNT(*) n FROM licences WHERE id=? AND hidden = 0 AND " + require('../src/lib/licenceExpiry').NOT_PAUSED_SQL };
  assert.equal(store.prepare(SQL).get(id).n, 0);
  await c.admin.post(`/api/licences/${id}/resume`);
  const r = await get(id);
  assert.equal(r.paused, false);
  assert.equal(r.expiry_status, 'expiring');
  assert.equal(store.prepare(SQL).get(id).n, 1);
});

test('indefinite pause stays until resumed; a lapsed pause ends by itself and is flagged', async () => {
  const id = await mk();
  await c.admin.post(`/api/licences/${id}/pause`, {});
  assert.equal((await get(id)).paused, true);
  store.prepare('UPDATE licences SET paused_until=? WHERE id=?').run(day(-1), id);
  const l = await get(id);
  assert.equal(l.paused, false);
  assert.equal(l.pause_ended, true);
  assert.notEqual(l.expiry_status, 'paused');
  const sql = "SELECT COUNT(*) n FROM licences WHERE id=? AND " + require('../src/lib/licenceExpiry').NOT_PAUSED_SQL;
  assert.equal(store.prepare(sql).get(id).n, 1);
});

test('the last day of the pause is still paused; renew clears the pause', async () => {
  const id = await mk();
  await c.admin.post(`/api/licences/${id}/pause`, { until: day(0) });
  assert.equal((await get(id)).paused, true);
  await c.admin.post(`/api/licences/${id}/renew`, { expiry_date: day(30) });
  const l = await get(id);
  assert.equal(l.paused, false);
  assert.equal(l.pause_ended, false);
  assert.equal(l.paused_until, null);
});

test('pause and resume are written to the audit log', async () => {
  const id = await mk();
  await c.admin.post(`/api/licences/${id}/pause`, { reason: 'x' });
  await c.admin.post(`/api/licences/${id}/resume`);
  const rows = store.prepare("SELECT action FROM audit_log WHERE entity_type='licence' AND entity_id=? ORDER BY id").all(String(id)).map((r) => r.action);
  assert.ok(rows.includes('licence.pause') && rows.includes('licence.resume'), rows.join());
});

test('the public dashboard lists an expired licence but not a paused one', async () => {
  const a = await mk({ vendor: 'VisibleVendorX', expiry_date: day(-3) });
  const b = await mk({ vendor: 'PausedVendorX', expiry_date: day(-3) });
  await c.admin.post(`/api/licences/${b}/pause`, { until: day(0) });
  const r = await c.anon.get('/api/status/public/dashboard');
  assert.equal(r.status, 200);
  const text = JSON.stringify(r.body);
  assert.ok(text.includes('VisibleVendorX'), 'control: unpaused expired licence is listed');
  assert.ok(!text.includes('PausedVendorX'), 'paused licence (last day) must not be listed');
  store.prepare('UPDATE licences SET paused_until=? WHERE id=?').run(day(-1), b);
  assert.ok(JSON.stringify((await c.anon.get('/api/status/public/dashboard')).body).includes('PausedVendorX'), 'lapsed pause lists it again');
  assert.ok(a);
});
