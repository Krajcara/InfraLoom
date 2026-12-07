'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { tempEnv } = require('./_helpers');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infraloom-ipam-'));
Object.assign(process.env, tempEnv(dir));
const db = require('../src/db/database');
const pve = require('../src/lib/proxmoxClient');
const ipam = require('../src/services/ipam');
test.after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('IPv4 helpers', () => {
  const { toInt, toIp, parseCidr } = ipam._internal;
  assert.equal(toIp(toInt('192.168.0.17')), '192.168.0.17');
  assert.equal(toInt('192.168.0.256'), null);
  assert.equal(toInt('1.2.3'), null);
  assert.deepEqual(parseCidr('192.168.0.77/24'), { cidr: '192.168.0.0/24', network: toInt('192.168.0.0'), broadcast: toInt('192.168.0.255'), bits: 24 });
  assert.throws(() => parseCidr('192.168.0.0/8'), /prefix/);
});

test('import from Proxmox offers guests with a known address in your networks, and marks what is already registered', async () => {
  ipam.saveNetwork({ cidr: '192.168.0.0/24', dhcp_start: '192.168.0.100', dhcp_end: '192.168.0.200', static_start: '192.168.0.1', static_end: '192.168.0.30' });
  ipam.createAddress({ ip: '192.168.0.16', name: 'ai', kind: 'lxc', node: 'ares', vmid: 500 }, { username: 'admin' });
  ipam.createAddress({ ip: '192.168.0.2', name: 'technitium', kind: 'lxc' }, { username: 'admin' });
  db.prepare("INSERT INTO hypervisor_connections (type, name, url, username, token_id, api_token) VALUES ('proxmox', 'Krajcara', 'http://x', 'root@pam', 'x', 'y')").run();
  const orig = { s: pve.fetchNodesSummary, d: pve.fetchNodeDetail };
  pve.fetchNodesSummary = async () => [{ node: 'ares', status: 'online' }, { node: 'zeus', status: 'offline' }];
  pve.fetchNodeDetail = async () => ({
    lxc: [
      { vmid: 500, name: 'ai', type: 'lxc', ip: '192.168.0.16' },
      { vmid: 501, name: 'technitium2', type: 'lxc', ip: '192.168.0.17' },
      { vmid: 502, name: 'dhcp-ct', type: 'lxc', ip: null },
      { vmid: 503, name: 'other-net', type: 'lxc', ip: '10.1.0.7' },
      { vmid: 504, name: 'clash', type: 'lxc', ip: '192.168.0.2' },
    ],
    vms: [{ vmid: 600, name: 'win', type: 'qemu', ip: '192.168.0.25' }],
  });
  try {
    const r = await ipam.proxmoxCandidates();
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.candidates.map((x) => [x.ip, x.name, x.kind, x.vmid, x.registered]), [
      ['192.168.0.2', 'clash', 'lxc', 504, 'already registered for technitium'],
      ['192.168.0.16', 'ai', 'lxc', 500, 'same'],
      ['192.168.0.17', 'technitium2', 'lxc', 501, null],
      ['192.168.0.25', 'win', 'vm', 600, null],
    ]);
  } finally {
    pve.fetchNodesSummary = orig.s; pve.fetchNodeDetail = orig.d;
  }
});

test('a change prepared by the assistant takes the node and type from Proxmox and warns about a wrong node or name', async () => {
  const actions = require('../src/services/assistant/actions');
  const orig = { s: pve.fetchNodesSummary, g: pve.listGuestsBasic };
  pve.fetchNodesSummary = async () => [{ node: 'atlas', status: 'online' }, { node: 'ares', status: 'online' }];
  pve.listGuestsBasic = async (conn, node) => (node === 'ares' ? [{ vmid: 501, name: 'technitium2', type: 'lxc', status: 'running' }] : []);
  try {
    const user = { id: 1, username: 'admin', role: 'superadmin' };
    const a = await actions.prepareIpChange({ action: 'add', ip: '192.168.0.21', name: 'technitium2' }, user, { message: 'reserve 192.168.0.21 for technitium2, CT 501' });
    assert.equal(a.summary, 'Add 192.168.0.21 → technitium2 (lxc, node ares, VMID 501)');
    const b = await actions.prepareIpChange({ action: 'add', ip: '192.168.0.22', name: 'dns2', node: 'zeus', vmid: 501 }, user, { message: 'x' });
    assert.ok(b.warnings.some((w) => /VMID 501 on node ares, not zeus/.test(w)));
    assert.ok(b.warnings.some((w) => /Proxmox calls VMID 501 "technitium2"/.test(w)));
    const c = await actions.prepareIpChange({ action: 'add', ip: '192.168.0.23', name: 'ghost', vmid: 999 }, user, { message: 'x' });
    assert.ok(c.warnings.some((w) => /VMID 999 was not found in Proxmox/.test(w)));
  } finally {
    pve.fetchNodesSummary = orig.s; pve.listGuestsBasic = orig.g;
  }
});
