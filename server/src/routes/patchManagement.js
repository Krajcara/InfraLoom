'use strict';

const express = require('express');
const db = require('../db/database');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const patchService = require('../services/patchService');
const restartService = require('../services/patchRestartService');
const { winrmHint, SETUP_HTTP, SETUP_HTTPS, PROBE_SCRIPT, parseProbe } = require('../lib/winrmHints');
const { resolveSelection } = require('../lib/patchSelect');
const proxmox = require('../lib/proxmoxClient');
const hyperv = require('../lib/hypervClient');
const esxi = require('../lib/esxiClient');

const router = express.Router();
router.use(requireAuth);

const parseJson = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
/** A run as the client sees it: JSON columns parsed, restart flag as true/false/null. */
function shapeRun(r) {
  return {
    ...r,
    packages_affected: JSON.parse(r.packages_affected || '[]'),
    selected_packages: parseJson(r.selected_packages),
    held_back: parseJson(r.held_back) || [],
    blockers: parseJson(r.blockers),
    paused_units: parseJson(r.paused_units) || [],
    failure_reason: parseJson(r.failure_reason),
    reboot_packages: parseJson(r.reboot_packages) || [],
    reboot_required: r.reboot_required == null ? null : !!r.reboot_required,
    restart_force: r.restart_force == null ? null : !!r.restart_force,
  };
}

/** A machine as the client sees it: never the password. */
function shapeMachine(m) {
  const { password, ...rest } = m;
  return { ...rest, use_https: !!m.use_https, force_close: !!m.force_close, has_password: !!password };
}
function lastRunSummary(lastRun) {
  if (!lastRun) return null;
  const packages = JSON.parse(lastRun.packages_affected || '[]');
  return {
    id: lastRun.id, status: lastRun.status, os_family: lastRun.os_family, packages: packages.length, installed: (parseJson(lastRun.selected_packages) || packages).length,
    reboot_required: lastRun.reboot_required == null ? null : !!lastRun.reboot_required, checked_at: lastRun.created_at, restart_state: lastRun.restart_state || null, restart_at: lastRun.restart_at || null,
  };
}

const HOST_RE = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/;
/** Checks the fields of a machine. `partial` = an update (only given fields are checked). Returns { error } or { values }. */
function validateMachine(body, partial) {
  const b = body || {};
  const v = {};
  const has = (k) => b[k] !== undefined;
  if (!partial || has('name')) {
    const name = typeof b.name === 'string' ? b.name.trim() : '';
    if (!name || name.length > 100) return { error: 'A name of 1 to 100 characters is required.' };
    v.name = name;
  }
  if (!partial || has('host')) {
    const host = typeof b.host === 'string' ? b.host.trim() : '';
    if (!HOST_RE.test(host)) return { error: 'A host name or IP address is required (letters, digits, dots and dashes).' };
    v.host = host;
  }
  if (!partial || has('kind')) {
    const kind = b.kind === undefined ? 'server' : b.kind;
    if (!['server', 'workstation'].includes(kind)) return { error: 'kind must be "server" or "workstation".' };
    v.kind = kind;
  }
  if (has('use_https')) { if (typeof b.use_https !== 'boolean') return { error: 'use_https must be true or false.' }; v.use_https = b.use_https ? 1 : 0; }
  if (has('port')) {
    const port = Number(b.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return { error: 'port must be a number from 1 to 65535.' };
    v.port = port;
  }
  if (has('username')) {
    const u = typeof b.username === 'string' ? b.username.trim() : '';
    if (!u || u.length > 200) return { error: 'A user name is required.' };
    v.username = u;
  } else if (!partial) return { error: 'A user name is required.' };
  if (has('password')) {
    if (typeof b.password !== 'string' || b.password.length > 500) return { error: 'The password must be text.' };
    if (b.password !== '' && b.password !== '***') v.password = b.password; // empty or *** = keep the saved one
  } else if (!partial) return { error: 'A password is required.' };
  if (has('force_close')) { if (typeof b.force_close !== 'boolean') return { error: 'force_close must be true or false.' }; v.force_close = b.force_close ? 1 : 0; }
  if (has('notes')) { if (b.notes != null && (typeof b.notes !== 'string' || b.notes.length > 1000)) return { error: 'notes must be text of at most 1000 characters.' }; v.notes = b.notes || null; }
  return { values: v };
}


function getConnection(id) {
  return db.prepare('SELECT * FROM hypervisor_connections WHERE id = ?').get(id);
}

// GET /api/patch-management/overview — every hypervisor connection, grouped
// by node, with each guest's most recent known patch status (not a live
// check — that's what "Check for updates" / "Check all" are for).
router.get('/overview', async (req, res) => {
  const connections = db.prepare('SELECT * FROM hypervisor_connections WHERE enabled = 1').all();

  const results = await Promise.allSettled(
    connections.map(async (conn) => {
      if (conn.type === 'esxi') {
        // Structure is ready, but actual patch checking for ESXi isn't implemented yet.
        const nodes = await esxi.fetchNodesSummary(conn);
        return {
          connectionId: conn.id, connectionName: conn.name, connectionType: conn.type, supported: false,
          nodes: nodes.map((n) => ({ node: n.node, online: n.status === 'online', guestCount: n.vm_count || 0, guests: [] })),
        };
      }

      if (conn.type === 'hyperv') {
        const summary = await hyperv.fetchNodesSummary(conn);
        const node = summary[0];
        if (!node || node.status !== 'online') {
          return { connectionId: conn.id, connectionName: conn.name, connectionType: conn.type, supported: true, nodes: [{ node: 'host', online: false, guests: [] }] };
        }
        const detail = await hyperv.fetchNodeDetail(conn);
        const guests = detail.vms.filter((vm) => vm.status === 'running').map((vm) => ({ vmid: vm.vmid, name: vm.name, type: 'vm', ip: vm.ip, os: vm.os }));
        return { connectionId: conn.id, connectionName: conn.name, connectionType: conn.type, supported: true, nodes: [{ node: 'host', online: true, guests }] };
      }

      const nodes = await proxmox.fetchNodesSummary(conn);
      const nodeResults = await Promise.all(
        nodes.map(async (node) => {
          if (node.status !== 'online') return { node: node.node, online: false, guests: [] };
          const guests = await proxmox.listGuestsBasic(conn, node.node);
          return { node: node.node, online: true, guests: guests.filter((g) => g.status === 'running') };
        })
      );
      return { connectionId: conn.id, connectionName: conn.name, connectionType: conn.type, supported: true, nodes: nodeResults };
    })
  );

  // Most recent patch_runs row per (connection, node, vmid) — one query, not N+1.
  const allRuns = db.prepare('SELECT * FROM patch_runs ORDER BY created_at DESC').all();
  const latestByGuest = new Map();
  for (const r of allRuns) {
    const key = r.machine_id ? `machine:${r.machine_id}` : `${r.connection_id}:${r.node}:${r.vmid}`;
    if (!latestByGuest.has(key)) latestByGuest.set(key, r);
  }

  const output = results.map((r, i) => {
    if (r.status === 'rejected') {
      return { connectionId: connections[i].id, connectionName: connections[i].name, connectionType: connections[i].type, error: r.reason.message };
    }
    const val = r.value;
    val.nodes.forEach((n) => {
      n.guests.forEach((g) => {
        const key = `${val.connectionId}:${n.node}:${g.vmid}`;
        const lastRun = latestByGuest.get(key);
        g.lastRun = lastRun
          ? { id: lastRun.id, status: lastRun.status, os_family: lastRun.os_family, packages: JSON.parse(lastRun.packages_affected || '[]').length, installed: (parseJson(lastRun.selected_packages) || JSON.parse(lastRun.packages_affected || '[]')).length, reboot_required: lastRun.reboot_required == null ? null : !!lastRun.reboot_required, checked_at: lastRun.created_at, restart_state: lastRun.restart_state || null, restart_at: lastRun.restart_at || null }
          : null;
        g.force_close = restartService.getForceClose(val.connectionId, g.vmid);
      });
    });
    return val;
  });

  const machines = db.prepare('SELECT * FROM machines ORDER BY name COLLATE NOCASE').all().map((m) => ({ ...shapeMachine(m), lastRun: lastRunSummary(latestByGuest.get(`machine:${m.id}`)) }));
  res.json({ connections: output, machines });
});

// GET /api/patch-management/connections/:id/guests — running QEMU+LXC guests eligible for patching
router.get('/connections/:id/guests', async (req, res) => {
  const conn = getConnection(req.params.id);
  if (!conn) return res.status(404).json({ error: 'Not found' });
  if (!['proxmox', 'hyperv'].includes(conn.type)) return res.status(400).json({ error: 'Patch Management supports Proxmox and Hyper-V connections' });

  try {
    if (conn.type === 'proxmox') {
      const nodes = await proxmox.fetchNodesSummary(conn);
      const guests = [];
      for (const node of nodes) {
        if (node.status !== 'online') continue;
        const detail = await proxmox.fetchNodeDetail(conn, node.node);
        for (const vm of [...detail.vms, ...detail.lxc]) {
          if (vm.status !== 'running') continue;
          guests.push({ node: node.node, vmid: vm.vmid, name: vm.name, type: vm.type, ip: vm.ip });
        }
      }
      return res.json({ guests });
    }

    // Hyper-V — always one 'host' node, guests are always type 'vm'
    const detail = await hyperv.fetchNodeDetail(conn);
    const guests = detail.vms
      .filter((vm) => vm.status === 'running')
      .map((vm) => ({ node: 'host', vmid: vm.vmid, name: vm.name, type: 'vm', ip: vm.ip, os: vm.os }));
    res.json({ guests });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});


// ── standalone machines ──

// GET /api/patch-management/machines/setup-help — the PowerShell that prepares a Windows machine for WinRM
router.get('/machines/setup-help', (req, res) => res.json({ http: SETUP_HTTP, https: SETUP_HTTPS }));

router.get('/machines', (req, res) => {
  res.json({ machines: db.prepare('SELECT * FROM machines ORDER BY name COLLATE NOCASE').all().map(shapeMachine) });
});

router.post('/machines', requireRole('superadmin', 'admin'), (req, res) => {
  const { error, values: v } = validateMachine(req.body, false);
  if (error) return res.status(400).json({ error });
  const useHttps = v.use_https || 0;
  const row = {
    name: v.name, host: v.host, kind: v.kind, use_https: useHttps, port: v.port || (useHttps ? 5986 : 5985), username: v.username, password: v.password || '',
    force_close: v.force_close !== undefined ? v.force_close : v.kind === 'server' ? 1 : 0, notes: v.notes || null,
  };
  if (!row.password) return res.status(400).json({ error: 'A password is required.' });
  try {
    const r = db.prepare(`INSERT INTO machines (name, host, kind, use_https, port, username, password, force_close, notes) VALUES (@name,@host,@kind,@use_https,@port,@username,@password,@force_close,@notes)`).run(row);
    writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.machine_create', module: 'patch_management', entity_id: r.lastInsertRowid, details: { name: row.name, host: row.host, kind: row.kind, https: !!useHttps }, ip_address: req.ip });
    res.status(201).json({ machine: shapeMachine(db.prepare('SELECT * FROM machines WHERE id = ?').get(r.lastInsertRowid)) });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(409).json({ error: 'A machine with this name already exists.' });
    throw err;
  }
});

router.put('/machines/:id', requireRole('superadmin', 'admin'), (req, res) => {
  const cur = db.prepare('SELECT * FROM machines WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found' });
  const { error, values: v } = validateMachine(req.body, true);
  if (error) return res.status(400).json({ error });
  // Switching HTTPS on or off without naming a port moves the port with it, as long as it still has the old default.
  if (v.use_https !== undefined && v.port === undefined && cur.port === (cur.use_https ? 5986 : 5985)) v.port = v.use_https ? 5986 : 5985;
  const keys = Object.keys(v);
  if (!keys.length) return res.json({ machine: shapeMachine(cur) });
  try {
    db.prepare(`UPDATE machines SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = datetime('now') WHERE id = @id`).run({ ...v, id: cur.id });
  } catch (err) {
    if (/UNIQUE/i.test(err.message)) return res.status(409).json({ error: 'A machine with this name already exists.' });
    throw err;
  }
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.machine_update', module: 'patch_management', entity_id: cur.id, details: { fields: keys.filter((k) => k !== 'password'), password_changed: keys.includes('password') }, ip_address: req.ip });
  res.json({ machine: shapeMachine(db.prepare('SELECT * FROM machines WHERE id = ?').get(cur.id)) });
});

router.delete('/machines/:id', requireRole('superadmin', 'admin'), (req, res) => {
  const cur = db.prepare('SELECT * FROM machines WHERE id = ?').get(req.params.id);
  if (!cur) return res.status(404).json({ error: 'Not found' });
  db.prepare('DELETE FROM machines WHERE id = ?').run(cur.id); // its patch runs go with it
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.machine_delete', module: 'patch_management', entity_id: cur.id, details: { name: cur.name, host: cur.host }, ip_address: req.ip });
  res.json({ ok: true });
});

// POST /api/patch-management/machines/:id/test — can InfraLoom log in, is it an administrator, is the update service there
router.post('/machines/:id/test', requireRole('superadmin', 'admin'), async (req, res) => {
  const m = db.prepare('SELECT * FROM machines WHERE id = ?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  const started = Date.now();
  try {
    const r = await patchService.runWinrm(patchService.machineCreds(m), PROBE_SCRIPT, { timeoutMs: 30000 });
    const info = parseProbe(r.stdout);
    if (!info) return res.json({ ok: false, error: 'The machine answered, but not as expected.', hint: 'Is this a Windows machine with PowerShell?', ms: Date.now() - started });
    const warnings = [];
    if (!info.admin) warnings.push('This account is not an administrator on the machine — Windows Update needs one. For a local (non-domain) account Windows also limits remote administrators: set LocalAccountTokenFilterPolicy to 1 under HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System, or use the built-in Administrator or a domain account.');
    if (info.updateService === 'missing') warnings.push('The Windows Update service was not found on this machine.');
    res.json({ ok: true, ...info, warnings, ms: Date.now() - started });
  } catch (err) {
    res.json({ ok: false, error: err.message.slice(0, 300), hint: winrmHint(err.message, { https: !!m.use_https, port: m.port }), ms: Date.now() - started });
  }
});

// POST /api/patch-management/machines/:id/dry-run
router.post('/machines/:id/dry-run', requireRole('superadmin', 'admin', 'operator'), async (req, res) => {
  const m = db.prepare('SELECT * FROM machines WHERE id = ?').get(req.params.id);
  if (!m) return res.status(404).json({ error: 'Not found' });
  if (m.os_family !== 'windows') return res.status(400).json({ error: 'Only Windows machines can be checked so far.' });
  try {
    const run = await patchService.runDryRun({ machineId: m.id, node: 'machine', guestType: 'machine', vmid: String(m.id), vmName: m.name, guestHost: m.host, triggeredBy: req.user.username });
    writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.dry_run', module: 'patch_management', entity_id: run.id, details: { machine: m.name, os_family: run.os_family }, ip_address: req.ip });
    res.json({ run: shapeRun(run) });
  } catch (err) {
    res.status(500).json({ error: err.message, hint: winrmHint(err.message, { https: !!m.use_https, port: m.port }) });
  }
});

// POST /api/patch-management/bulk-dry-run — { guests: [{connectionId, node, type, vmid, name}] }
// Runs multiple dry-runs with limited concurrency, streaming progress over
// Socket.io as each one finishes (used by "Check all" per node / per OS).
router.post('/bulk-dry-run', requireRole('superadmin', 'admin', 'operator'), async (req, res) => {
  const guests = req.body?.guests;
  if (!Array.isArray(guests) || guests.length === 0) return res.status(400).json({ error: 'guests array is required' });
  if (guests.length > 50) return res.status(400).json({ error: 'Too many guests in one batch (max 50)' });

  const batchId = `bulk-${Date.now()}`;
  res.json({ ok: true, batchId, total: guests.length });

  const io = global.io;
  const CONCURRENCY = 4;
  let index = 0;
  let completed = 0;

  async function worker() {
    while (index < guests.length) {
      const g = guests[index++];
      const conn = getConnection(g.connectionId);
      try {
        if (!conn) throw new Error('Connection not found');
        const run = await patchService.runDryRun({
          connectionId: conn.id, conn, node: g.node, guestType: g.type, vmid: g.vmid, vmName: g.name,
          guestHost: g.ip, hintOs: g.os, triggeredBy: req.user.username,
        });
        completed++;
        if (io) io.emit('patch:bulk-progress', { batchId, completed, total: guests.length, guest: g, run: shapeRun(run) });
      } catch (err) {
        completed++;
        if (io) io.emit('patch:bulk-progress', { batchId, completed, total: guests.length, guest: g, error: err.message });
      }
    }
  }

  const workers = Array.from({ length: Math.min(CONCURRENCY, guests.length) }, () => worker());
  Promise.all(workers).then(() => {
    if (io) io.emit('patch:bulk-complete', { batchId });
  });
});

// POST /api/patch-management/connections/:id/:node/:type/:vmid/dry-run
router.post('/connections/:id/:node/:type/:vmid/dry-run', requireRole('superadmin', 'admin', 'operator'), async (req, res) => {
  const { node, type, vmid } = req.params;
  if (!['qemu', 'lxc', 'vm'].includes(type)) return res.status(400).json({ error: 'Invalid guest type' });

  const conn = getConnection(req.params.id);
  if (!conn) return res.status(404).json({ error: 'Not found' });

  try {
    const run = await patchService.runDryRun({
      connectionId: conn.id, conn, node, guestType: type, vmid, vmName: req.body?.name,
      guestHost: req.body?.ip, hintOs: req.body?.os, triggeredBy: req.user.username,
    });
    writeAuditLog({
      user_id: req.user.id, username: req.user.username, action: 'patch.dry_run',
      module: 'patch_management', entity_id: run.id, details: { node, type, vmid, os_family: run.os_family }, ip_address: req.ip,
    });
    res.json({ run: shapeRun(run) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/patch-management/runs/:id/approve
router.post('/runs/:id/approve', requireRole('superadmin', 'admin'), async (req, res) => {
  const run = db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Not found' });
  if (run.status !== 'awaiting_approval') return res.status(400).json({ error: `Run is not awaiting approval (status: ${run.status})` });

  // Which updates: a list of ids from the check (package names, or Windows update ids). Omitted = everything that was pending.
  const selected = req.body?.selected ?? undefined;
  let selection;
  try {
    selection = resolveSelection(run.os_family, JSON.parse(run.packages_affected || '[]'), selected);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message });
  }

  res.json({ ok: true, message: 'Patch run approved and started', selected: selection.ids.length, of: JSON.parse(run.packages_affected || '[]').length });
  writeAuditLog({
    user_id: req.user.id, username: req.user.username, action: 'patch.approve',
    module: 'patch_management', entity_id: run.id,
    details: { vmid: run.vmid, os_family: run.os_family, pause_updaters: req.body?.pauseUpdaters === true, selected: selection.ids.length, of: JSON.parse(run.packages_affected || '[]').length, ...(selection.all ? {} : { selection: selection.ids.slice(0, 50) }) },
    ip_address: req.ip,
  });

  try {
    await patchService.applyPatches(run.id, req.user.username, { pauseUpdaters: req.body?.pauseUpdaters === true, selected: selection.all ? undefined : selection.ids });
  } catch (err) {
    console.error('[PatchManagement] Apply failed:', err.message);
  }
});

// POST /api/patch-management/runs/:id/cancel — only while still awaiting approval
router.post('/runs/:id/cancel', requireRole('superadmin', 'admin', 'operator'), (req, res) => {
  patchService.cancelRun(req.params.id);
  res.json({ ok: true });
});

// POST /api/patch-management/runs/:id/restart — { when: 'now' | 'at', at?: ISO time, force?: boolean (Windows: close applications) }
router.post('/runs/:id/restart', requireRole('superadmin', 'admin'), (req, res) => {
  const { when, at, force } = req.body || {};
  if (!['now', 'at'].includes(when)) return res.status(400).json({ error: "when must be 'now' or 'at'" });
  if (when === 'at' && typeof at !== 'string') return res.status(400).json({ error: 'A restart time is required when "when" is "at"' });
  if (force !== undefined && typeof force !== 'boolean') return res.status(400).json({ error: 'force must be true or false' });
  try {
    const run = restartService.scheduleRestart(req.params.id, { at: when === 'at' ? at : undefined, force, by: req.user.username });
    writeAuditLog({
      user_id: req.user.id, username: req.user.username, action: 'patch.restart_schedule', module: 'patch_management', entity_id: run.id,
      details: { vmid: run.vmid, when, restart_at: run.restart_at, force: run.restart_force == null ? null : !!run.restart_force }, ip_address: req.ip,
    });
    res.json({ ok: true, run: shapeRun(run) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/patch-management/runs/:id/restart/cancel — only while it is still waiting for its time
router.post('/runs/:id/restart/cancel', requireRole('superadmin', 'admin'), (req, res) => {
  if (!restartService.cancelRestart(req.params.id)) return res.status(400).json({ error: 'There is no waiting restart to cancel (it may have started already).' });
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.restart_cancel', module: 'patch_management', entity_id: Number(req.params.id), details: {}, ip_address: req.ip });
  res.json({ ok: true });
});

// GET/PUT /api/patch-management/guest-settings/:connectionId/:vmid — Windows: close applications that block a restart (/f)
router.get('/guest-settings/:connectionId/:vmid', (req, res) => {
  res.json({ force_close: restartService.getForceClose(Number(req.params.connectionId), req.params.vmid) });
});
router.put('/guest-settings/:connectionId/:vmid', requireRole('superadmin', 'admin'), (req, res) => {
  const v = req.body?.force_close;
  if (typeof v !== 'boolean') return res.status(400).json({ error: 'force_close must be true or false' });
  const conn = getConnection(req.params.connectionId);
  if (!conn) return res.status(404).json({ error: 'Not found' });
  restartService.setForceClose(conn.id, req.params.vmid, v);
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'patch.guest_settings', module: 'patch_management', entity_id: conn.id, details: { vmid: req.params.vmid, force_close: v }, ip_address: req.ip });
  res.json({ ok: true, force_close: v });
});

// GET /api/patch-management/runs/:id
router.get('/runs/:id', (req, res) => {
  const run = db.prepare('SELECT * FROM patch_runs WHERE id = ?').get(req.params.id);
  if (!run) return res.status(404).json({ error: 'Not found' });
  res.json({ run: shapeRun(run) });
});

// GET /api/patch-management/runs?connection_id=&status=&limit=
router.get('/runs', (req, res) => {
  const { connection_id, status, limit } = req.query;
  let sql = 'SELECT * FROM patch_runs WHERE 1=1';
  const params = [];
  if (connection_id) {
    sql += ' AND connection_id = ?';
    params.push(connection_id);
  }
  if (status) {
    sql += ' AND status = ?';
    params.push(status);
  }
  sql += ' ORDER BY created_at DESC LIMIT ?';
  params.push(Math.min(parseInt(limit, 10) || 50, 200));

  const runs = db.prepare(sql).all(...params);
  res.json({ runs: runs.map(shapeRun) });
});

module.exports = router;
