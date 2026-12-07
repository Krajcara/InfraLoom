'use strict';

// /api/ip-addresses — the IP address register. Everyone signed in may look; operators and administrators may change.

const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const ipam = require('../services/ipam');

const router = express.Router();
router.use(requireAuth);
const canEdit = requireRole('superadmin', 'admin', 'operator');
const admin = requireRole('superadmin', 'admin');

function audit(req, action, entity, details) {
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action, module: 'ip_addresses', entity_type: 'ip_address', entity_id: entity, details, ip_address: req.ip });
}

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof ipam.IpError) return res.status(err.status).json({ error: err.message });
    console.error('[ip-addresses]', err);
    res.status(500).json({ error: 'Something went wrong' });
  }
};

router.get('/', handle((req, res) => res.json({ addresses: ipam.listAddresses({ q: req.query.q }), networks: ipam.listNetworks(), kinds: ipam.KINDS })));
router.get('/check/:ip', handle((req, res) => res.json(ipam.check(req.params.ip))));
router.get('/free', handle((req, res) => res.json(ipam.freeAddresses({ count: req.query.count, cidr: req.query.network }))));

router.get('/export.txt', handle((req, res) => {
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="IP Table.txt"');
  res.send(ipam.toText());
}));
router.get('/export.csv', handle((req, res) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="ip-addresses.csv"');
  res.send(ipam.toCsv());
}));

router.post('/networks', admin, handle((req, res) => {
  const n = ipam.saveNetwork(req.body || {});
  audit(req, 'ip.network_create', n.cidr, { cidr: n.cidr });
  res.status(201).json(n);
}));
router.put('/networks/:id', admin, handle((req, res) => {
  const n = ipam.saveNetwork(req.body || {}, parseInt(req.params.id, 10));
  audit(req, 'ip.network_update', n.cidr, { cidr: n.cidr });
  res.json(n);
}));
router.delete('/networks/:id', admin, handle((req, res) => {
  ipam.deleteNetwork(parseInt(req.params.id, 10));
  audit(req, 'ip.network_delete', req.params.id);
  res.json({ ok: true });
}));

router.post('/', canEdit, handle((req, res) => {
  const a = ipam.createAddress(req.body || {}, req.user);
  audit(req, 'ip.create', a.ip, { ip: a.ip, name: a.name, kind: a.kind, vmid: a.vmid });
  res.status(201).json(a);
}));
router.put('/:id', canEdit, handle((req, res) => {
  const a = ipam.updateAddress(parseInt(req.params.id, 10), req.body || {}, req.user);
  audit(req, 'ip.update', a.ip, { ip: a.ip, name: a.name, kind: a.kind, vmid: a.vmid });
  res.json(a);
}));
router.delete('/:id', canEdit, handle((req, res) => {
  const a = ipam.deleteAddress(parseInt(req.params.id, 10));
  audit(req, 'ip.delete', a.ip, { ip: a.ip, name: a.name });
  res.json({ ok: true });
}));

// Import from Proxmox: GET shows what would be added, POST adds the chosen ones ({ items: [{ ip, name, kind, node, vmid }] }).
router.get('/import/proxmox', canEdit, handle(async (req, res) => res.json(await ipam.proxmoxCandidates())));
router.post('/import/proxmox', canEdit, handle((req, res) => {
  const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
  const added = [];
  const skipped = [];
  for (const it of items) {
    try {
      const a = ipam.createAddress({ ip: it.ip, name: it.name, kind: it.kind, node: it.node, vmid: it.vmid, notes: 'imported from Proxmox' }, req.user);
      added.push(a.ip);
    } catch (err) {
      skipped.push(`${it.ip}: ${err.message}`);
    }
  }
  if (added.length) audit(req, 'ip.import_proxmox', null, { count: added.length });
  res.json({ added, skipped });
}));

module.exports = router;
