'use strict';

// Tools the assistant may call. Every tool is READ-ONLY and returns only what any signed-in user can already see on
// the pages (no passwords, tokens, API keys or SNMP secrets), already condensed for a small language model: short
// strings and counts instead of raw rows. Nothing here changes anything — no power actions, no patching, no edits.

const db = require('../../db/database');
const { expiryState, daysUntil, NOT_PAUSED_SQL } = require('../../lib/licenceExpiry');
const maintenance = require('../maintenanceService');

// ── helpers ─────────────────────────────────────────────────────────────────

/** SQLite datetime('now') values are UTC without a zone marker: "2026-12-05 15:04:05". */
function parseUtc(sql) {
  if (!sql) return null;
  const t = Date.parse(String(sql).includes('T') ? sql : String(sql).replace(' ', 'T') + 'Z');
  return Number.isNaN(t) ? null : t;
}

function ago(sql) {
  const t = parseUtc(sql);
  if (t == null) return 'never';
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return 'just now';
  if (min < 120) return `${min} min ago`;
  if (min < 2880) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago`;
}

function localTime(sql) {
  const t = parseUtc(sql);
  if (t == null) return sql || '-';
  return new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
}

const clampInt = (v, min, max, def) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

const like = (s) => `%${String(s).trim().toLowerCase().replace(/[%_]/g, '')}%`;

function tableExists(name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

// ── network devices (same status rules as the device pages and the TV dashboard) ──

const DEVICE_TABLES = { routers: 'routers', switches: 'switches', access_points: 'access_points' };

function deviceRows(table) {
  const extra =
    table === 'routers'
      ? 'NULL AS discovered_from_router_id, NULL AS discovered_missing_at, NULL AS controller_status'
      : 'd.discovered_from_router_id, d.discovered_missing_at, d.controller_status';
  return db
    .prepare(
      `SELECT d.id, d.name, d.brand, d.model, d.ip_address, d.monitor_id, m.last_status, m.last_latency_ms, m.last_checked_at, ${extra}
       FROM ${table} d LEFT JOIN monitors m ON m.id = d.monitor_id ORDER BY d.name`
    )
    .all()
    .map((d) => {
      const viaFortigate = !!d.discovered_from_router_id;
      const raw = viaFortigate ? (d.discovered_missing_at ? 'down' : d.controller_status) : d.last_status;
      return {
        name: d.name,
        ip: d.ip_address && d.ip_address !== '0.0.0.0' ? d.ip_address : null,
        model: [d.brand, d.model].filter(Boolean).join(' ') || null,
        status: raw === 'up' ? 'up' : raw === 'down' ? 'down' : 'unknown',
        source: viaFortigate ? 'reported by FortiGate' : 'ping',
        last_checked: viaFortigate ? null : ago(d.last_checked_at),
      };
    });
}

// ── tool implementations ────────────────────────────────────────────────────

function overview() {
  const monitors = db
    .prepare('SELECT label, last_status, ssl_days FROM monitors WHERE enabled = 1 AND hidden = 0')
    .all();
  const count = (list) => ({
    total: list.length,
    up: list.filter((x) => x.status === 'up').length,
    not_up: list.filter((x) => x.status !== 'up').length,
  });
  const mon = monitors.map((m) => ({ name: m.label, status: m.last_status || 'unknown' }));

  const problems = [];
  for (const m of mon) if (m.status !== 'up') problems.push(`Monitor "${m.name}" is ${m.status}`);

  const devices = {};
  for (const [kind, table] of Object.entries(DEVICE_TABLES)) {
    const list = deviceRows(table);
    if (!list.length) continue;
    devices[kind] = count(list);
    for (const d of list) if (d.status !== 'up') problems.push(`${kind.replace('_', ' ').replace(/s$/, '')} "${d.name}"${d.ip ? ` (${d.ip})` : ''} is ${d.status}`);
  }

  const ups = db.prepare('SELECT name, last_status FROM ups_devices WHERE enabled = 1').all();
  for (const u of ups) if (u.last_status && u.last_status !== 'online') problems.push(`UPS "${u.name}" is ${u.last_status.replace('_', ' ')}`);

  // Active usage / health alerts (hypervisor thresholds, network device health) — the same state the alerts come from.
  if (tableExists('hypervisor_threshold_state')) {
    for (const s of db.prepare("SELECT kind, subject, level, detail FROM hypervisor_threshold_state WHERE level <> 'ok'").all()) {
      problems.push(`Hypervisor ${s.level === 'crit' ? 'CRITICAL' : 'warning'}: ${s.detail || `${s.kind} ${s.subject}`}`);
    }
  }
  if (tableExists('device_health_state')) {
    for (const s of db.prepare("SELECT device_table, kind, subject, level, detail FROM device_health_state WHERE level <> 'ok'").all()) {
      problems.push(`Device health ${s.level === 'crit' ? 'CRITICAL' : 'warning'}: ${s.detail || `${s.kind} ${s.subject}`}`);
    }
  }

  const ssl = monitors.filter((m) => m.ssl_days != null && m.ssl_days <= 14).map((m) => `${m.label}: ${m.ssl_days} days`);
  const lic = db
    .prepare(`SELECT vendor, licence_type, expiry_date, billing_period FROM licences WHERE hidden = 0 AND ${NOT_PAUSED_SQL} AND expiry_date IS NOT NULL`)
    .all()
    .map((l) => ({ ...l, ...expiryState(l.expiry_date, l.billing_period) }))
    .filter((l) => l.status === 'expiring' || l.status === 'expired')
    .sort((a, b) => a.days - b.days)
    .map((l) => `${l.vendor}${l.licence_type ? ' ' + l.licence_type : ''}: ${l.days < 0 ? `expired ${-l.days} days ago` : `${l.days} days left`}`);

  const pendingPatches = db
    .prepare(
      "SELECT COUNT(*) AS n FROM patch_runs WHERE id IN (SELECT MAX(id) FROM patch_runs GROUP BY connection_id, node, vmid) AND status = 'awaiting_approval'"
    )
    .get().n;
  const windows = maintenance.activeWindows().map((w) => `${w.target_label || w.target_type} until ${localTime(w.ends_at)}${w.reason ? ` (${w.reason})` : ''}`);
  const net = db.prepare('SELECT COUNT(*) AS total, SUM(CASE WHEN is_online = 1 THEN 1 ELSE 0 END) AS online FROM network_devices WHERE is_archived = 0').get();

  return {
    problems: problems.length ? problems : 'none — everything InfraLoom tracks is up',
    monitors: count(mon),
    ...devices,
    ...(ups.length ? { ups: { total: ups.length, on_mains: ups.filter((u) => u.last_status === 'online').length } } : {}),
    ...(ssl.length ? { ssl_expiring_14_days: ssl } : {}),
    ...(lic.length ? { licences_expiring: lic } : {}),
    ...(pendingPatches ? { patch_runs_awaiting_approval: pendingPatches } : {}),
    ...(windows.length ? { active_maintenance: windows } : {}),
    scanned_network_devices: { total: net.total || 0, online: net.online || 0 },
  };
}

function listMonitors({ status, name } = {}) {
  let sql = 'SELECT label, type, target, port, last_status, last_latency_ms, last_checked_at, ssl_days, ssl_error FROM monitors WHERE enabled = 1 AND hidden = 0';
  const args = [];
  if (status) { sql += ' AND last_status = ?'; args.push(String(status).toLowerCase().trim()); }
  if (name) { sql += ' AND lower(label) LIKE ?'; args.push(like(name)); }
  const rows = db.prepare(sql + ' ORDER BY label LIMIT 100').all(...args);
  if (!rows.length) return { monitors: [], note: 'No monitor matches.' };
  return {
    monitors: rows.map((m) => ({
      name: m.label,
      type: m.type,
      target: m.port ? `${m.target}:${m.port}` : m.target,
      status: m.last_status || 'unknown',
      latency_ms: m.last_latency_ms,
      last_checked: ago(m.last_checked_at),
      ...(m.ssl_days != null ? { ssl_days_left: m.ssl_days } : {}),
      ...(m.ssl_error ? { ssl_error: m.ssl_error } : {}),
    })),
  };
}

function monitorHistory({ name, hours } = {}) {
  if (!name) return { error: 'Give the name (or part of the name) of a monitor.' };
  const h = clampInt(hours, 1, 168, 24);
  const matches = db.prepare('SELECT id, label, last_status FROM monitors WHERE lower(label) LIKE ? ORDER BY hidden, label LIMIT 5').all(like(name));
  if (!matches.length) return { error: `No monitor named like "${name}".` };
  if (matches.length > 1 && !matches.some((m) => m.label.toLowerCase() === String(name).toLowerCase().trim())) {
    return { error: `Several monitors match "${name}": ${matches.map((m) => m.label).join(', ')}. Ask with the exact name.` };
  }
  const m = matches.find((x) => x.label.toLowerCase() === String(name).toLowerCase().trim()) || matches[0];
  const since = new Date(Date.now() - h * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  const checks = db
    .prepare('SELECT status, latency_ms, error_msg, checked_at FROM monitor_checks WHERE monitor_id = ? AND checked_at >= ? ORDER BY checked_at ASC')
    .all(m.id, since);
  if (!checks.length) return { monitor: m.label, hours: h, note: 'No checks recorded in this period.' };

  const up = checks.filter((c) => c.status === 'up');
  const outages = [];
  let cur = null;
  for (const c of checks) {
    if (c.status !== 'up') {
      if (!cur) cur = { from: c.checked_at, to: c.checked_at, error: c.error_msg };
      else cur.to = c.checked_at;
    } else if (cur) {
      outages.push(cur);
      cur = null;
    }
  }
  if (cur) outages.push({ ...cur, ongoing: true });
  const lat = up.map((c) => c.latency_ms).filter((x) => x != null);

  return {
    monitor: m.label,
    current_status: m.last_status || 'unknown',
    hours: h,
    checks: checks.length,
    uptime_percent: Math.round((up.length / checks.length) * 1000) / 10,
    ...(lat.length ? { avg_latency_ms: Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) } : {}),
    outages: outages.length
      ? outages.slice(-10).map((o) => `${localTime(o.from)} – ${o.ongoing ? 'still down' : localTime(o.to)}${o.error ? ` (${String(o.error).slice(0, 120)})` : ''}`)
      : 'none',
  };
}

function listNetworkDevices({ kind, status } = {}) {
  const kinds = kind ? [String(kind).toLowerCase().trim()] : Object.keys(DEVICE_TABLES);
  const out = {};
  for (const k of kinds) {
    const table = DEVICE_TABLES[k];
    if (!table) return { error: `Unknown kind "${kind}". Use routers, switches or access_points.` };
    let list = deviceRows(table);
    if (status) list = list.filter((d) => d.status === String(status).toLowerCase().trim());
    out[k] = list.map((d) => `${d.name}${d.ip ? ` (${d.ip})` : ''}: ${d.status}${d.model ? `, ${d.model}` : ''}${d.source !== 'ping' ? `, ${d.source}` : d.last_checked ? `, checked ${d.last_checked}` : ''}`);
  }
  return out;
}

function listUps() {
  const rows = db.prepare('SELECT name, location, last_status, last_reading, last_polled_at FROM ups_devices WHERE enabled = 1 ORDER BY name').all();
  if (!rows.length) return { ups: [], note: 'No UPS is set up.' };
  return {
    ups: rows.map((u) => {
      let r = null;
      try { r = u.last_reading ? JSON.parse(u.last_reading) : null; } catch { /* corrupt reading: no numbers */ }
      const live = r && u.last_status !== 'offline';
      return {
        name: u.name,
        ...(u.location ? { location: u.location } : {}),
        status: u.last_status || 'unknown',
        ...(live && r.charge_pct != null ? { battery_percent: r.charge_pct } : {}),
        ...(live && r.runtime_min != null ? { runtime_min: r.runtime_min } : {}),
        ...(live && r.output_load_pct != null ? { load_percent: r.output_load_pct } : {}),
        last_polled: ago(u.last_polled_at),
      };
    }),
  };
}

async function hypervisors({ node } = {}) {
  const clients = { proxmox: require('../../lib/proxmoxClient'), hyperv: require('../../lib/hypervClient'), esxi: require('../../lib/esxiClient') };
  const conns = db.prepare('SELECT * FROM hypervisor_connections WHERE enabled = 1 ORDER BY name').all();
  if (!conns.length) return { note: 'No hypervisor connection is set up.' };
  const wanted = node ? String(node).toLowerCase().trim() : null;
  const nodes = [];
  const errors = [];

  await Promise.all(
    conns.map(async (conn) => {
      const client = clients[conn.type];
      if (!client) return;
      try {
        const list = await client.fetchNodesSummary(conn);
        for (const n of list) {
          if (wanted && n.node.toLowerCase() !== wanted) continue;
          const row = {
            node: n.node,
            connection: conn.name,
            type: conn.type,
            status: n.status,
            cpu_percent: n.cpu_usage,
            ram_percent: n.mem_usage,
            ram: `${n.mem_used_gb} of ${n.mem_max_gb} GB`,
            root_disk_percent: n.disk_usage,
            guests: `${n.running_count} running of ${(n.vm_count || 0) + (n.lxc_count || 0)} (${n.vm_count || 0} VMs, ${n.lxc_count || 0} containers)`,
          };
          if (wanted && conn.type === 'proxmox' && n.status === 'online') {
            const [guests, storages] = await Promise.all([
              client.listGuestsBasic(conn, n.node).catch(() => []),
              client.fetchStorages(conn, [n.node]).then((s) => s.items || s).catch(() => []),
            ]);
            row.guest_list = guests.map((g) => `${g.vmid} ${g.name} (${g.type === 'lxc' ? 'container' : 'VM'}): ${g.status}`);
            if (Array.isArray(storages)) {
              row.storages = storages
                .filter((s) => s.enabled !== 0)
                .map((s) => {
                  const total = s.total || 0;
                  const used = s.used || 0;
                  return total
                    ? `${s.storage}: ${Math.round((used / total) * 100)}% used, ${((total - used) / 1073741824).toFixed(1)} GB free of ${(total / 1073741824).toFixed(1)} GB`
                    : `${s.storage}: ${s.active ? 'active' : 'inactive'}`;
                });
            }
          }
          nodes.push(row);
        }
      } catch (err) {
        errors.push(`${conn.name}: ${err.message}`);
      }
    })
  );

  nodes.sort((a, b) => a.node.localeCompare(b.node));
  if (wanted && !nodes.length && !errors.length) return { error: `No node named "${node}".` };
  return { nodes, ...(errors.length ? { unreachable: errors } : {}) };
}

function expiring({ days } = {}) {
  const d = clampInt(days, 1, 365, 30);
  const ssl = db
    .prepare('SELECT label, ssl_days, ssl_expiry FROM monitors WHERE enabled = 1 AND ssl_days IS NOT NULL AND ssl_days <= ? ORDER BY ssl_days')
    .all(d)
    .map((m) => `${m.label}: ${m.ssl_days < 0 ? 'EXPIRED' : `${m.ssl_days} days left`}`);
  const licences = db
    .prepare(`SELECT vendor, licence_type, expiry_date, billing_period FROM licences WHERE hidden = 0 AND ${NOT_PAUSED_SQL} AND expiry_date IS NOT NULL`)
    .all()
    .map((l) => ({ ...l, days: daysUntil(l.expiry_date) }))
    .filter((l) => l.days <= d)
    .sort((a, b) => a.days - b.days)
    .map((l) => `${l.vendor}${l.licence_type ? ' ' + l.licence_type : ''}: ${l.days < 0 ? `expired ${-l.days} days ago` : `expires ${l.expiry_date} (${l.days} days)`}${l.billing_period ? `, renews ${l.billing_period}` : ''}`);
  const entra = db
    .prepare('SELECT app_name, secret_expiry FROM entra_apps WHERE hidden = 0 AND secret_expiry IS NOT NULL')
    .all()
    .map((a) => ({ ...a, days: daysUntil(a.secret_expiry) }))
    .filter((a) => a.days <= d)
    .sort((a, b) => a.days - b.days)
    .map((a) => `${a.app_name}: client secret ${a.days < 0 ? `expired ${-a.days} days ago` : `expires ${a.secret_expiry} (${a.days} days)`}`);
  return {
    within_days: d,
    ssl_certificates: ssl.length ? ssl : 'none',
    licences: licences.length ? licences : 'none',
    entra_id_secrets: entra.length ? entra : 'none',
  };
}

function recentEvents({ hours, limit } = {}) {
  const h = clampInt(hours, 1, 168, 24);
  const n = clampInt(limit, 1, 50, 25);
  const since = new Date(Date.now() - h * 3600000).toISOString().replace('T', ' ').slice(0, 19);
  const rows = db
    .prepare("SELECT event_type, severity, message, created_at FROM app_notifications WHERE created_at >= ? AND (event_type IS NULL OR event_type <> 'assistant_daily_report') ORDER BY id DESC LIMIT ?")
    .all(since, n);
  return {
    hours: h,
    events: rows.length ? rows.map((r) => `${localTime(r.created_at)} — ${String(r.message).slice(0, 300)}`) : 'none',
  };
}

// What changed recently: InfraLoom's audit log plus the Proxmox task history, merged by time. Audit details are
// reduced to a few harmless fields and anything that looks like a secret is dropped.
const SAFE_DETAIL_KEYS = ['name', 'label', 'target', 'host', 'hostname', 'ip', 'ip_address', 'vmid', 'node', 'type', 'kind', 'enabled', 'status', 'model', 'version', 'title', 'vendor', 'domain', 'username', 'role', 'count'];
const SECRETISH = /pass|secret|token|key|community|auth|cookie|session|otp|totp|hash/i;
const NOISY_TASKS = new Set(['vncproxy', 'spiceproxy', 'vncshell', 'termproxy', 'vzshell', 'qmtermproxy']);
const TASK_LABELS = {
  qmstart: 'VM start', qmstop: 'VM stop', qmshutdown: 'VM shutdown', qmreboot: 'VM reboot', qmreset: 'VM reset', qmcreate: 'VM create',
  qmdestroy: 'VM delete', qmigrate: 'VM migrate', qmclone: 'VM clone', qmconfig: 'VM config change', qmsnapshot: 'VM snapshot',
  vzstart: 'container start', vzstop: 'container stop', vzshutdown: 'container shutdown', vzreboot: 'container reboot', vzcreate: 'container create',
  vzdestroy: 'container delete', vzmigrate: 'container migrate', vzclone: 'container clone', vzsnapshot: 'container snapshot',
  vzdump: 'backup', qmrestore: 'VM restore', vzrestore: 'container restore', startall: 'start all guests', stopall: 'stop all guests',
  aptupdate: 'package list update', srvreload: 'service reload', srvrestart: 'service restart', imgcopy: 'disk copy', move_volume: 'disk move',
};

function safeDetails(raw) {
  if (!raw) return '';
  let d;
  try { d = JSON.parse(raw); } catch { return ''; }
  if (!d || typeof d !== 'object') return '';
  const parts = [];
  for (const k of SAFE_DETAIL_KEYS) {
    if (!(k in d) || SECRETISH.test(k)) continue;
    const v = d[k];
    if (v == null || typeof v === 'object') continue;
    parts.push(`${k}=${String(v).slice(0, 60)}`);
  }
  return parts.join(', ');
}

async function recentChanges({ hours, limit } = {}) {
  const h = clampInt(hours, 1, 168, 24);
  const n = clampInt(limit, 5, 60, 30);
  const sinceMs = Date.now() - h * 3600000;
  const since = new Date(sinceMs).toISOString().replace('T', ' ').slice(0, 19);
  const items = [];

  const audit = db
    .prepare("SELECT username, action, entity_type, entity_id, details, created_at FROM audit_log WHERE created_at >= ? AND action NOT LIKE 'assistant.chat%' ORDER BY id DESC LIMIT 200")
    .all(since);
  for (const a of audit) {
    const what = [a.entity_type, a.entity_id].filter(Boolean).join(' ');
    const extra = safeDetails(a.details);
    items.push({ t: parseUtc(a.created_at), text: `${a.username || 'system'}: ${a.action}${what ? ` (${what})` : ''}${extra ? ` — ${extra}` : ''}`, source: 'InfraLoom' });
  }

  const errors = [];
  const pve = require('../../lib/proxmoxClient');
  for (const conn of db.prepare("SELECT * FROM hypervisor_connections WHERE enabled = 1 AND type = 'proxmox'").all()) {
    try {
      for (const t of await pve.fetchClusterTasks(conn)) {
        if (NOISY_TASKS.has(t.type) || !t.starttime || t.starttime * 1000 < sinceMs) continue;
        const label = TASK_LABELS[t.type] || t.type;
        const status = t.endtime ? (t.status === 'OK' ? 'OK' : `FAILED: ${String(t.status || '').slice(0, 80)}`) : 'running';
        items.push({ t: t.starttime * 1000, text: `${t.node}: ${label}${t.id ? ` ${t.id}` : ''} by ${t.user || '?'} — ${status}`, source: `Proxmox ${conn.name}` });
      }
    } catch (err) {
      errors.push(`${conn.name}: ${err.message}`);
    }
  }

  items.sort((a, b) => b.t - a.t);
  const fmt = (t) => new Date(t).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
  return {
    hours: h,
    changes: items.length ? items.slice(0, n).map((i) => `${fmt(i.t)} [${i.source}] ${i.text}`) : 'none recorded',
    ...(items.length > n ? { note: `${items.length - n} older changes not shown` } : {}),
    ...(errors.length ? { unreachable: errors } : {}),
  };
}

// ── definitions (Ollama / OpenAI function format) ───────────────────────────

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const DEFINITIONS = [
  fn(
    'get_overview',
    'Overall state of everything InfraLoom monitors: a list of current problems (monitors, network devices or UPS not up, ' +
      'hypervisor and device health alerts), counts per category, SSL certificates and licences expiring soon, patch runs awaiting approval ' +
      'and active maintenance windows. Use it first for "is everything OK?", "what is down?", "any problems?".'
  ),
  fn('list_monitors', 'Uptime monitors (HTTP, TCP, ping, DNS ...) with target, status, latency, last check and SSL days left. Optional filters.', {
    status: { type: 'string', enum: ['up', 'down', 'degraded'], description: 'Only monitors with this status' },
    name: { type: 'string', description: 'Part of the monitor name' },
  }),
  fn('monitor_history', 'Uptime percentage, average latency and outages of ONE monitor over the last hours.', {
    name: { type: 'string', description: 'Monitor name (or a unique part of it)' },
    hours: { type: 'integer', description: 'How many hours back, 1-168 (default 24)' },
  }, ['name']),
  fn('list_network_devices', 'Routers, switches and access points with IP, model and status. Optional filters.', {
    kind: { type: 'string', enum: ['routers', 'switches', 'access_points'], description: 'Only this kind of device' },
    status: { type: 'string', enum: ['up', 'down', 'unknown'], description: 'Only devices with this status' },
  }),
  fn('list_ups', 'UPS units: status (online, on battery, low battery, offline), battery charge, runtime and load.'),
  fn(
    'get_hypervisors',
    'Hypervisor nodes (Proxmox, Hyper-V, ESXi), live: status, CPU, RAM, root disk and guest counts. ' +
      'With a node name it also lists that node\'s VMs/containers and storages (Proxmox).',
    { node: { type: 'string', description: 'Optional: one node, e.g. atlas' } }
  ),
  fn('list_expiring', 'SSL certificates, licences and Entra ID client secrets that expire within the given number of days.', {
    days: { type: 'integer', description: 'Days ahead, 1-365 (default 30)' },
  }),
  fn(
    'recent_changes',
    'What changed recently: actions in InfraLoom (audit log: who changed what) and Proxmox tasks (VMs/containers started, stopped, ' +
      'created, deleted, migrated, backups, with who and whether it failed). Use it for "what changed?", "what did I do yesterday?", ' +
      'and to see if something changed just before a problem started.',
    {
      hours: { type: 'integer', description: 'How many hours back, 1-168 (default 24)' },
      limit: { type: 'integer', description: 'Maximum number of changes, 5-60 (default 30)' },
    }
  ),
  fn('recent_events', 'Alerts and notifications InfraLoom recorded recently (monitor down/up, UPS, health alerts, new devices ...).', {
    hours: { type: 'integer', description: 'How many hours back, 1-168 (default 24)' },
    limit: { type: 'integer', description: 'Maximum number of events, 1-50 (default 25)' },
  }),
];

const HANDLERS = {
  get_overview: overview,
  list_monitors: listMonitors,
  monitor_history: monitorHistory,
  list_network_devices: listNetworkDevices,
  list_ups: listUps,
  get_hypervisors: hypervisors,
  list_expiring: expiring,
  recent_events: recentEvents,
  recent_changes: recentChanges,
};

/** Runs one tool. Errors are returned to the model as data, never thrown. `allowed` is the list of tool names this
 * caller was offered — a tool the model was not given is refused even if it names one. */
async function runTool(name, args, allowed, extra = {}) {
  if (allowed && !allowed.includes(name)) return { error: `Tool not available: ${name}` };
  const h = extra[name] || HANDLERS[name] || require('./knowledge').HANDLERS[name] || require('./files').HANDLERS[name] || require('./ipTools').READ_HANDLERS[name];
  if (!h) return { error: `Unknown tool: ${name}` };
  try {
    return await h(args && typeof args === 'object' ? args : {});
  } catch (err) {
    return { error: err.message };
  }
}

module.exports = { DEFINITIONS, runTool, overview, expiring, recentEvents, recentChanges, _internal: { parseUtc, ago } };
