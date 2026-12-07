'use strict';

// IP addresses: a small register of which address belongs to what (devices, VMs, containers, services), per network,
// with the DHCP pool and the static range of each network. "Is this address free?" is answered from the register
// AND from everything else InfraLoom knows (network scanner, routers/switches/access points, monitors, hypervisor
// connections), because an address can be in use without anyone having written it down.

const db = require('../db/database');

class IpError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ── IPv4 helpers ──

function toInt(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(ip || '').trim());
  if (!m) return null;
  const p = m.slice(1).map(Number);
  if (p.some((x) => x > 255)) return null;
  return ((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3];
}
const toIp = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');

function normIp(ip) {
  if (ip == null || String(ip).trim() === '') throw new IpError('Give an IPv4 address, e.g. 192.168.0.17.');
  const n = toInt(ip);
  if (n == null) throw new IpError(`"${ip}" is not an IPv4 address.`);
  return toIp(n);
}

function parseCidr(cidr) {
  const m = /^(.+)\/(\d{1,2})$/.exec(String(cidr || '').trim());
  if (!m) throw new IpError('A network must look like 192.168.0.0/24.');
  const base = toInt(m[1]);
  const bits = Number(m[2]);
  if (base == null || bits < 16 || bits > 30) throw new IpError('A network must look like 192.168.0.0/24 (prefix /16 to /30).');
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  const network = (base & mask) >>> 0;
  return { cidr: `${toIp(network)}/${bits}`, network, broadcast: (network | (~mask >>> 0)) >>> 0, bits };
}

function rangeOf(start, end, net, what) {
  if (!start && !end) return null;
  const a = toInt(start);
  const b = toInt(end);
  if (a == null || b == null) throw new IpError(`The ${what} must be two addresses, e.g. 192.168.0.100 – 192.168.0.200.`);
  if (a > b) throw new IpError(`The ${what} starts after it ends.`);
  if (a <= net.network || b >= net.broadcast) throw new IpError(`The ${what} must be inside ${net.cidr}.`);
  return [a, b];
}

// ── networks ──

function listNetworks() {
  return db.prepare('SELECT * FROM ip_networks ORDER BY id').all();
}

function saveNetwork(input, id) {
  const net = parseCidr(input.cidr);
  const name = String(input.name || '').trim().slice(0, 60) || net.cidr;
  const dhcp = rangeOf(input.dhcp_start, input.dhcp_end, net, 'DHCP range');
  const stat = rangeOf(input.static_start, input.static_end, net, 'static range');
  const gw = input.gateway ? normIp(input.gateway) : null;
  const dup = db.prepare('SELECT id FROM ip_networks WHERE cidr = ? AND id IS NOT ?').get(net.cidr, id ?? null);
  if (dup) throw new IpError('This network is already set up.', 409);
  const vals = [net.cidr, name, gw, dhcp && toIp(dhcp[0]), dhcp && toIp(dhcp[1]), stat && toIp(stat[0]), stat && toIp(stat[1])];
  if (id) {
    if (!db.prepare('SELECT 1 FROM ip_networks WHERE id = ?').get(id)) throw new IpError('Network not found.', 404);
    db.prepare('UPDATE ip_networks SET cidr = ?, name = ?, gateway = ?, dhcp_start = ?, dhcp_end = ?, static_start = ?, static_end = ? WHERE id = ?').run(...vals, id);
    return db.prepare('SELECT * FROM ip_networks WHERE id = ?').get(id);
  }
  const newId = db.prepare('INSERT INTO ip_networks (cidr, name, gateway, dhcp_start, dhcp_end, static_start, static_end) VALUES (?, ?, ?, ?, ?, ?, ?)').run(...vals).lastInsertRowid;
  return db.prepare('SELECT * FROM ip_networks WHERE id = ?').get(newId);
}

function deleteNetwork(id) {
  if (!db.prepare('DELETE FROM ip_networks WHERE id = ?').run(id).changes) throw new IpError('Network not found.', 404);
}

function networkFor(n) {
  for (const row of listNetworks()) {
    const net = parseCidr(row.cidr);
    if (n >= net.network && n <= net.broadcast) return { row, net };
  }
  return null;
}

const inRange = (n, a, b) => a && b && n >= toInt(a) && n <= toInt(b);

// ── the register ──

const KINDS = ['device', 'vm', 'lxc', 'service', 'reserved'];

function listAddresses({ q } = {}) {
  let rows = db.prepare('SELECT * FROM ip_addresses').all();
  if (q) {
    const s = String(q).toLowerCase().trim();
    rows = rows.filter((r) => [r.ip, r.name, r.kind, r.node, r.vmid, r.mac, r.notes].some((v) => v != null && String(v).toLowerCase().includes(s)));
  }
  return rows.sort((a, b) => toInt(a.ip) - toInt(b.ip));
}

function getByIp(ip) {
  return db.prepare('SELECT * FROM ip_addresses WHERE ip = ?').get(normIp(ip));
}

function clean(input, existing = {}) {
  const ip = normIp(input.ip ?? existing.ip);
  const n = toInt(ip);
  const where = networkFor(n);
  if (!where) throw new IpError(`${ip} is not in any of your networks (${listNetworks().map((r) => r.cidr).join(', ') || 'none set up yet'}).`);
  if (n === where.net.network || n === where.net.broadcast) throw new IpError(`${ip} is the network or broadcast address of ${where.row.cidr}.`);
  const name = String(input.name ?? existing.name ?? '').trim();
  if (!name) throw new IpError('Give the address a name (what uses it).');
  if (name.length > 80) throw new IpError('A name can have at most 80 characters.');
  const kind = String(input.kind ?? existing.kind ?? 'device').toLowerCase().trim();
  if (!KINDS.includes(kind)) throw new IpError(`Type must be one of: ${KINDS.join(', ')}.`);
  const vmidRaw = input.vmid !== undefined ? input.vmid : existing.vmid;
  const vmid = vmidRaw === null || vmidRaw === '' || vmidRaw === undefined ? null : parseInt(vmidRaw, 10);
  if (vmid !== null && (!Number.isFinite(vmid) || vmid < 100 || vmid > 999999999)) throw new IpError('VMID must be a number like 500.');
  const node = String(input.node ?? existing.node ?? '').trim().slice(0, 40) || null;
  const macRaw = String(input.mac ?? existing.mac ?? '').trim();
  const mac = macRaw ? macRaw.toLowerCase().replace(/-/g, ':') : null;
  if (mac && !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/.test(mac)) throw new IpError('MAC address must look like aa:bb:cc:dd:ee:ff.');
  const notes = String(input.notes ?? existing.notes ?? '').trim().slice(0, 300) || null;
  return { ip, name, kind, node, vmid, mac, notes };
}

function createAddress(input, user) {
  const v = clean(input);
  const taken = getByIp(v.ip);
  if (taken) throw new IpError(`${v.ip} is already registered for ${taken.name}.`, 409);
  const id = db
    .prepare('INSERT INTO ip_addresses (ip, name, kind, node, vmid, mac, notes, created_by, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(v.ip, v.name, v.kind, v.node, v.vmid, v.mac, v.notes, user.username, user.username).lastInsertRowid;
  return db.prepare('SELECT * FROM ip_addresses WHERE id = ?').get(id);
}

function updateAddress(id, input, user) {
  const cur = db.prepare('SELECT * FROM ip_addresses WHERE id = ?').get(id);
  if (!cur) throw new IpError('Address not found.', 404);
  const v = clean(input, cur);
  const other = getByIp(v.ip);
  if (other && other.id !== cur.id) throw new IpError(`${v.ip} is already registered for ${other.name}.`, 409);
  db.prepare("UPDATE ip_addresses SET ip = ?, name = ?, kind = ?, node = ?, vmid = ?, mac = ?, notes = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?")
    .run(v.ip, v.name, v.kind, v.node, v.vmid, v.mac, v.notes, user.username, cur.id);
  return db.prepare('SELECT * FROM ip_addresses WHERE id = ?').get(cur.id);
}

function deleteAddress(id) {
  const cur = db.prepare('SELECT * FROM ip_addresses WHERE id = ?').get(id);
  if (!cur) throw new IpError('Address not found.', 404);
  db.prepare('DELETE FROM ip_addresses WHERE id = ?').run(cur.id);
  return cur;
}

// ── who else uses an address (everything InfraLoom knows) ──

const SEEN_DAYS = 30;

function otherUses() {
  const uses = new Map(); // ip -> [descriptions]
  const add = (ip, what) => {
    const n = toInt(ip);
    if (n == null) return;
    const key = toIp(n);
    if (!uses.has(key)) uses.set(key, []);
    uses.get(key).push(what);
  };
  for (const t of ['routers', 'switches', 'access_points']) {
    for (const d of db.prepare(`SELECT name, ip_address FROM ${t}`).all()) add(d.ip_address, `${t.replace('_', ' ').replace(/s$/, '')} "${d.name}"`);
  }
  for (const d of db.prepare("SELECT ip, name, vendor, mac, is_online, last_seen FROM network_devices WHERE ip IS NOT NULL AND is_archived = 0 AND last_seen >= datetime('now', ?)").all(`-${SEEN_DAYS} days`)) {
    add(d.ip, `seen by the network scanner${d.is_online ? ' (online now)' : ` (last seen ${String(d.last_seen).slice(0, 10)})`}: ${d.name || d.vendor || d.mac}`);
  }
  for (const m of db.prepare('SELECT label, target FROM monitors WHERE enabled = 1').all()) {
    const host = String(m.target || '').replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, '');
    add(host, `monitor "${m.label}"`);
  }
  for (const h of db.prepare('SELECT name, url FROM hypervisor_connections').all()) {
    const host = String(h.url || '').replace(/^[a-z]+:\/\//i, '').replace(/[:/].*$/, '');
    add(host, `hypervisor connection "${h.name}"`);
  }
  return uses;
}

/** Everything known about one address. */
function check(ip) {
  const addr = normIp(ip);
  const n = toInt(addr);
  const where = networkFor(n);
  const reg = getByIp(addr);
  const others = otherUses().get(addr) || [];
  const out = { ip: addr };
  if (!where) {
    out.network = 'not in any of your networks';
  } else {
    out.network = where.row.cidr;
    if (n === where.net.network) out.special = 'network address (cannot be used)';
    if (n === where.net.broadcast) out.special = 'broadcast address (cannot be used)';
    if (where.row.gateway === addr) out.special = 'gateway of this network';
    if (inRange(n, where.row.dhcp_start, where.row.dhcp_end)) out.range = `inside the DHCP pool (${where.row.dhcp_start} – ${where.row.dhcp_end}): DHCP may give it to any device, do not use it as a static address`;
    else if (inRange(n, where.row.static_start, where.row.static_end)) out.range = `inside the static range (${where.row.static_start} – ${where.row.static_end})`;
    else out.range = 'outside the DHCP pool and the static range';
  }
  if (reg) out.registered = `${reg.name} (${reg.kind}${reg.node ? `, node ${reg.node}` : ''}${reg.vmid ? `, VMID ${reg.vmid}` : ''})${reg.notes ? ` — ${reg.notes}` : ''}`;
  if (others.length) out.also_seen = others;
  const free = !reg && !others.length && !out.special && where && !String(out.range).startsWith('inside the DHCP');
  out.verdict = free ? 'FREE' : reg ? 'TAKEN (registered)' : others.length ? 'IN USE (not registered)' : out.special ? 'NOT USABLE' : where ? 'NOT FOR STATIC USE (DHCP pool)' : 'NOT IN YOUR NETWORKS';
  return out;
}

/** Free addresses, from the static range first (or anywhere outside the DHCP pool). */
function freeAddresses({ count = 5, cidr } = {}) {
  const want = Math.min(Math.max(parseInt(count, 10) || 5, 1), 50);
  const nets = listNetworks().filter((r) => !cidr || r.cidr === parseCidr(cidr).cidr);
  if (!nets.length) return { error: 'No network is set up yet (IP addresses → Networks).' };
  const used = new Set(listAddresses().map((r) => r.ip));
  for (const k of otherUses().keys()) used.add(k);
  const result = [];
  for (const row of nets) {
    const net = parseCidr(row.cidr);
    const usable = (n) => n > net.network && n < net.broadcast && toIp(n) !== row.gateway && !inRange(n, row.dhcp_start, row.dhcp_end) && !used.has(toIp(n));
    const from = row.static_start ? toInt(row.static_start) : net.network + 1;
    const to = row.static_end ? toInt(row.static_end) : net.broadcast - 1;
    const found = [];
    for (let n = from; n <= to && found.length < want; n++) if (usable(n)) found.push(toIp(n));
    result.push({
      network: row.cidr,
      searched: row.static_start ? `static range ${row.static_start} – ${row.static_end}` : 'whole network outside the DHCP pool',
      free: found,
      ...(found.length < want && row.static_start ? { note: 'The static range has no more free addresses.' } : {}),
    });
  }
  return { networks: result };
}

// ── import from Proxmox: guests whose address is known (LXC static ip=, VM guest agent) ──

async function proxmoxCandidates() {
  const pve = require('../lib/proxmoxClient');
  const out = [];
  const errors = [];
  for (const conn of db.prepare("SELECT * FROM hypervisor_connections WHERE enabled = 1 AND type = 'proxmox'").all()) {
    try {
      const nodes = await pve.fetchNodesSummary(conn);
      for (const n of nodes.filter((x) => x.status === 'online')) {
        const d = await pve.fetchNodeDetail(conn, n.node);
        for (const g of [...(d.lxc || []), ...(d.vms || [])]) {
          if (!g.ip || toInt(g.ip) == null || !networkFor(toInt(g.ip))) continue;
          const reg = getByIp(g.ip);
          out.push({
            ip: toIp(toInt(g.ip)), name: g.name || `guest ${g.vmid}`, kind: g.type === 'lxc' ? 'lxc' : 'vm', node: n.node, vmid: g.vmid,
            registered: reg ? (reg.vmid === g.vmid ? 'same' : `already registered for ${reg.name}`) : null,
          });
        }
      }
    } catch (err) {
      errors.push(`${conn.name}: ${err.message}`);
    }
  }
  return { candidates: out.sort((a, b) => toInt(a.ip) - toInt(b.ip)), errors };
}

function toText() {
  const rows = listAddresses();
  const lines = ['IP Table', `Generated ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC`, ''];
  for (const net of listNetworks()) {
    lines.push(`Network ${net.cidr}${net.name !== net.cidr ? ` (${net.name})` : ''}${net.gateway ? `, gateway ${net.gateway}` : ''}`);
    if (net.dhcp_start) lines.push(`  DHCP pool: ${net.dhcp_start} - ${net.dhcp_end}`);
    if (net.static_start) lines.push(`  Static range: ${net.static_start} - ${net.static_end}`);
  }
  lines.push('');
  for (const r of rows) lines.push(`${r.ip.padEnd(16)} ${r.name}${r.kind !== 'device' ? ` [${r.kind}]` : ''}${r.node ? ` node ${r.node}` : ''}${r.vmid ? ` VMID ${r.vmid}` : ''}${r.notes ? ` — ${r.notes}` : ''}`);
  return lines.join('\n') + '\n';
}

function toCsv() {
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const rows = listAddresses();
  return ['ip,name,kind,node,vmid,mac,notes', ...rows.map((r) => [r.ip, r.name, r.kind, r.node, r.vmid, r.mac, r.notes].map(esc).join(','))].join('\n') + '\n';
}

module.exports = {
  IpError, KINDS, listNetworks, saveNetwork, deleteNetwork, listAddresses, getByIp, createAddress, updateAddress, deleteAddress,
  check, freeAddresses, proxmoxCandidates, toText, toCsv, normIp, validate: clean, _internal: { toInt, toIp, parseCidr },
};
