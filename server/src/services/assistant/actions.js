'use strict';

// Changes the assistant may only PREPARE: each one is stored as a pending action and shown in the chat as a card with
// Confirm / Cancel. It is carried out only when the same user confirms it within 15 minutes; everything is audited.

const crypto = require('crypto');
const db = require('../../db/database');
const ipam = require('../ipam');
const { writeAuditLog } = require('../../middleware/audit');

const TTL_MIN = 15;

class ActionError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

function prepareIpChange(args, user) {
  const action = String(args.action || '').toLowerCase();
  if (!['add', 'update', 'remove'].includes(action)) throw new ActionError('action must be add, update or remove');
  const ip = ipam.normIp(args.ip);
  const existing = ipam.getByIp(ip);
  const warnings = [];
  let payload;
  let summary;

  if (action === 'add') {
    if (existing) throw new ActionError(`${ip} is already registered for ${existing.name}. Use action "update" to change it.`);
    const v = ipam.validate({ ...args, ip });
    const c = ipam.check(ip);
    if (c.also_seen) warnings.push(`${ip} looks in use: ${c.also_seen.join('; ')}`);
    if (String(c.range || '').startsWith('inside the DHCP')) warnings.push(`${ip} is inside the DHCP pool`);
    if (c.special) warnings.push(`${ip} is the ${c.special}`);
    payload = { action, values: v };
    summary = `Add ${v.ip} → ${v.name} (${v.kind}${v.node ? `, node ${v.node}` : ''}${v.vmid ? `, VMID ${v.vmid}` : ''})${v.notes ? ` — ${v.notes}` : ''}`;
  } else if (action === 'update') {
    if (!existing) throw new ActionError(`${ip} is not registered yet. Use action "add".`);
    const changes = {};
    for (const k of ['name', 'kind', 'node', 'vmid', 'notes']) if (args[k] !== undefined && args[k] !== null && args[k] !== '') changes[k] = args[k];
    if (args.new_ip) changes.ip = args.new_ip;
    const v = ipam.validate(changes, existing);
    payload = { action, id: existing.id, values: v };
    summary = `Change ${ip} (${existing.name}) → ${v.ip !== ip ? `${v.ip}, ` : ''}${v.name} (${v.kind}${v.node ? `, node ${v.node}` : ''}${v.vmid ? `, VMID ${v.vmid}` : ''})`;
  } else {
    if (!existing) throw new ActionError(`${ip} is not registered, there is nothing to remove.`);
    payload = { action, id: existing.id };
    summary = `Remove ${ip} (${existing.name}) from the register`;
  }

  const id = crypto.randomBytes(12).toString('hex');
  db.prepare('INSERT INTO assistant_actions (id, user_id, username, kind, payload, summary) VALUES (?, ?, ?, ?, ?, ?)').run(id, user.id ?? null, user.username, 'ip', JSON.stringify(payload), summary);
  return { id, summary, warnings };
}

function load(id, user) {
  const a = db.prepare('SELECT * FROM assistant_actions WHERE id = ?').get(String(id));
  if (!a) throw new ActionError('This action does not exist.', 404);
  if (a.user_id !== (user.id ?? null) || a.username !== user.username) throw new ActionError('Only the user who asked for this change can confirm it.', 403);
  if (a.status !== 'pending') throw new ActionError(`This action is already ${a.status}.`, 409);
  const age = (Date.now() - Date.parse(a.created_at.replace(' ', 'T') + 'Z')) / 60000;
  if (age > TTL_MIN) {
    db.prepare("UPDATE assistant_actions SET status = 'cancelled', result = 'expired' WHERE id = ?").run(a.id);
    throw new ActionError(`This action expired (older than ${TTL_MIN} minutes). Ask again.`, 410);
  }
  return a;
}

function confirm(id, user, ip) {
  if (!['superadmin', 'admin'].includes(user?.role)) throw new ActionError('Only administrators can confirm changes.', 403);
  const a = load(id, user);
  const p = JSON.parse(a.payload);
  let result;
  try {
    if (p.action === 'add') {
      const r = ipam.createAddress(p.values, user);
      result = `Added ${r.ip} → ${r.name}.`;
      writeAuditLog({ user_id: user.id, username: user.username, action: 'ip.create', module: 'ip_addresses', entity_type: 'ip_address', entity_id: r.ip, details: { ip: r.ip, name: r.name, kind: r.kind, vmid: r.vmid, via: 'assistant' }, ip_address: ip });
    } else if (p.action === 'update') {
      const r = ipam.updateAddress(p.id, p.values, user);
      result = `Updated ${r.ip} → ${r.name}.`;
      writeAuditLog({ user_id: user.id, username: user.username, action: 'ip.update', module: 'ip_addresses', entity_type: 'ip_address', entity_id: r.ip, details: { ip: r.ip, name: r.name, kind: r.kind, vmid: r.vmid, via: 'assistant' }, ip_address: ip });
    } else {
      const r = ipam.deleteAddress(p.id);
      result = `Removed ${r.ip} (${r.name}).`;
      writeAuditLog({ user_id: user.id, username: user.username, action: 'ip.delete', module: 'ip_addresses', entity_type: 'ip_address', entity_id: r.ip, details: { ip: r.ip, name: r.name, via: 'assistant' }, ip_address: ip });
    }
  } catch (err) {
    db.prepare("UPDATE assistant_actions SET status = 'failed', result = ? WHERE id = ?").run(err.message, a.id);
    throw new ActionError(err.message, err.status === 409 ? 409 : 400);
  }
  db.prepare("UPDATE assistant_actions SET status = 'done', result = ? WHERE id = ?").run(result, a.id);
  return { status: 'done', result };
}

function cancel(id, user) {
  const a = load(id, user);
  db.prepare("UPDATE assistant_actions SET status = 'cancelled' WHERE id = ?").run(a.id);
  return { status: 'cancelled' };
}

module.exports = { prepareIpChange, confirm, cancel, ActionError, TTL_MIN };
