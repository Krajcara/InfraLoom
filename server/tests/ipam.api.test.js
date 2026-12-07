'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, clientsFor, Client } = require('./_helpers');
const { startFakeOllama } = require('./_fakeOllama');

let srv; let c; let ai;
test.before(async () => {
  ai = await startFakeOllama();
  srv = await startServer();
  c = await clientsFor(srv);
  await c.admin.put('/api/assistant/settings', { enabled: true, ollama_url: ai.url, model: 'qwen3:4b-instruct' });
});
test.after(() => { srv?.stop(); ai?.close(); });

const I = '/api/ip-addresses';
async function chat(client, q) {
  const res = await fetch(`${srv.base}/api/assistant/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: client.cookie }, body: JSON.stringify({ messages: [{ role: 'user', content: q }] }) });
  return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const post = (client, path) => fetch(`${srv.base}${path}`, { method: 'POST', headers: { Cookie: client.cookie } });

test('networks: only administrators set them up; DHCP pool and static range must fit the network', async () => {
  assert.equal((await c.operator.post(`${I}/networks`, { cidr: '192.168.0.0/24' })).status, 403);
  assert.equal((await c.admin.post(`${I}/networks`, { cidr: '192.168.0.0/33' })).status, 400);
  assert.equal((await c.admin.post(`${I}/networks`, { cidr: '192.168.0.0/24', dhcp_start: '192.168.1.100', dhcp_end: '192.168.1.200' })).status, 400);
  assert.equal((await c.admin.post(`${I}/networks`, { cidr: '192.168.0.0/24', dhcp_start: '192.168.0.200', dhcp_end: '192.168.0.100' })).status, 400);
  const n = await c.admin.post(`${I}/networks`, { cidr: '192.168.0.7/24', name: 'Home', gateway: '192.168.0.1', dhcp_start: '192.168.0.100', dhcp_end: '192.168.0.200', static_start: '192.168.0.1', static_end: '192.168.0.30' });
  assert.equal(n.status, 201); assert.equal(n.body.cidr, '192.168.0.0/24');
  assert.equal((await c.admin.post(`${I}/networks`, { cidr: '192.168.0.0/24' })).status, 409);
});

test('the register: add, refuse duplicates and bad input, edit, search, delete; viewers can only look', async () => {
  const hex = await c.operator.post(I, { ip: '192.168.0.1', name: 'MikroTik hEX', kind: 'device', mac: 'AA-BB-CC-DD-EE-01' });
  assert.equal(hex.status, 201); assert.equal(hex.body.mac, 'aa:bb:cc:dd:ee:01');
  assert.equal((await c.admin.post(I, { ip: '192.168.0.1', name: 'dup' })).status, 409);
  assert.equal((await c.admin.post(I, { ip: '10.9.9.9', name: 'x' })).status, 400, 'not in any network');
  assert.equal((await c.admin.post(I, { ip: '192.168.0.255', name: 'x' })).status, 400, 'broadcast');
  assert.equal((await c.admin.post(I, { ip: '192.168.0.300', name: 'x' })).status, 400);
  assert.equal((await c.admin.post(I, { ip: '192.168.0.5', name: '' })).status, 400);
  assert.equal((await c.admin.post(I, { ip: '192.168.0.5', name: 'x', kind: 'toaster' })).status, 400);
  assert.equal((await c.viewer.post(I, { ip: '192.168.0.5', name: 'x' })).status, 403);
  const ai16 = (await c.admin.post(I, { ip: '192.168.0.16', name: 'ai', kind: 'lxc', node: 'ares', vmid: 500 })).body;
  assert.equal((await c.admin.put(`${I}/${ai16.id}`, { notes: 'Ollama + Open WebUI' })).body.notes, 'Ollama + Open WebUI');
  const list = (await c.viewer.get(`${I}?q=ares`)).body;
  assert.deepEqual(list.addresses.map((a) => a.ip), ['192.168.0.16']);
  const tmp = (await c.admin.post(I, { ip: '192.168.0.29', name: 'tmp' })).body;
  assert.equal((await c.admin.del(`${I}/${tmp.id}`)).status, 200);
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=40')).body);
  for (const a of ['ip.network_create', 'ip.create', 'ip.update', 'ip.delete']) assert.ok(audit.includes(a), a);
});

test('check and free addresses use the register, the DHCP pool, the static range and what InfraLoom already knows', async () => {
  await c.admin.post('/api/routers', { name: 'hEX ping', ip_address: '192.168.0.2', brand: 'mikrotik' });
  const chk = async (ip) => (await c.viewer.get(`${I}/check/${ip}`)).body;
  assert.equal((await chk('192.168.0.1')).verdict, 'TAKEN (registered)');
  assert.equal((await chk('192.168.0.2')).verdict, 'IN USE (not registered)');
  assert.match((await chk('192.168.0.2')).also_seen[0], /router "hEX ping"/);
  assert.equal((await chk('192.168.0.150')).verdict, 'NOT FOR STATIC USE (DHCP pool)');
  assert.equal((await chk('192.168.0.3')).verdict, 'FREE');
  assert.match((await chk('192.168.0.3')).range, /inside the static range/);
  assert.equal((await chk('10.1.0.7')).verdict, 'NOT IN YOUR NETWORKS');
  assert.equal((await c.viewer.get(`${I}/check/abc`)).status, 400);
  const free = (await c.viewer.get(`${I}/free?count=3`)).body.networks[0];
  assert.deepEqual(free.free, ['192.168.0.3', '192.168.0.4', '192.168.0.5']);
  assert.match(free.searched, /static range 192.168.0.1 – 192.168.0.30/);
  const txt = await (await fetch(`${srv.base}${I}/export.txt`, { headers: { Cookie: c.viewer.cookie } })).text();
  assert.match(txt, /^IP Table/); assert.match(txt, /192\.168\.0\.16\s+ai \[lxc\] node ares VMID 500 — Ollama \+ Open WebUI/);
  assert.match(txt, /DHCP pool: 192\.168\.0\.100 - 192\.168\.0\.200/);
  const csv = await (await fetch(`${srv.base}${I}/export.csv`, { headers: { Cookie: c.viewer.cookie } })).text();
  assert.match(csv, /^ip,name,kind,node,vmid,mac,notes\n192\.168\.0\.1,MikroTik hEX,device,,,aa:bb:cc:dd:ee:01,/);
});

test('the assistant reads the register for everyone; only an administrator who asks gets a change prepared, and only Confirm saves it', async () => {
  ai.state.toolArgs.check_ip = { ip: '192.168.0.17' };
  await chat(c.viewer, 'is 192.168.0.17 free? check_ip');
  assert.equal(JSON.parse(ai.log.at(-1).messages.at(-1).content).verdict, 'FREE');
  ai.state.toolArgs.find_free_ips = { count: 2 };
  await chat(c.viewer, 'find_free_ips');
  assert.deepEqual(JSON.parse(ai.log.at(-1).messages.at(-1).content).networks[0].free, ['192.168.0.3', '192.168.0.4']);
  assert.match(ai.log.at(-1).messages[0].content, /never decide yourself whether an address is free/);

  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.17', name: 'technitium2', kind: 'lxc', node: 'ares', vmid: 501 };
  const viewer = await chat(c.viewer, 'reserve 192.168.0.17 for technitium2 propose_ip_change');
  assert.ok(!viewer.some((e) => e.type === 'confirm'), 'viewers cannot prepare changes');
  const noAsk = await chat(c.admin, 'what is propose_ip_change?');
  assert.ok(!noAsk.some((e) => e.type === 'confirm'), 'not offered without a request to change something');

  const ev = await chat(c.admin, 'reserve 192.168.0.17 for technitium2 on ares, LXC 501 propose_ip_change');
  const card = ev.find((e) => e.type === 'confirm');
  assert.ok(card, 'the chat gets a Confirm card');
  assert.equal(card.summary, 'Add 192.168.0.17 → technitium2 (lxc, node ares, VMID 501)');
  assert.equal((await c.viewer.get(`${I}/check/192.168.0.17`)).body.verdict, 'FREE', 'nothing saved before Confirm');

  assert.equal((await post(c.operator, `/api/assistant/actions/${card.id}/confirm`)).status, 403, 'operators cannot confirm');
  const u = await c.admin.post('/api/users', { username: 't_admin2', full_name: 'second admin', email: 'a2@test.rs', role: 'admin' });
  const admin2 = await new Client(srv.base).login('t_admin2', u.body.temporaryPassword);
  const other = await post(admin2, `/api/assistant/actions/${card.id}/confirm`);
  assert.equal(other.status, 403); assert.match((await other.json()).error, /Only the user who asked/);
  const ok = await post(c.admin, `/api/assistant/actions/${card.id}/confirm`);
  assert.equal(ok.status, 200); assert.deepEqual(await ok.json(), { status: 'done', result: 'Added 192.168.0.17 → technitium2.' });
  assert.equal((await c.viewer.get(`${I}/check/192.168.0.17`)).body.verdict, 'TAKEN (registered)');
  assert.equal((await post(c.admin, `/api/assistant/actions/${card.id}/confirm`)).status, 409, 'only once');
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=10')).body);
  assert.ok(audit.includes('ip.create') && audit.includes('assistant'), 'the change is in the audit log, marked as made through the assistant');

  ai.state.toolArgs.propose_ip_change = { action: 'remove', ip: '192.168.0.17' };
  const rm = (await chat(c.admin, 'remove 192.168.0.17 propose_ip_change')).find((e) => e.type === 'confirm');
  assert.equal(rm.summary, 'Remove 192.168.0.17 (technitium2) from the register');
  assert.equal((await post(c.admin, `/api/assistant/actions/${rm.id}/cancel`)).status, 200);
  assert.equal((await post(c.admin, `/api/assistant/actions/${rm.id}/confirm`)).status, 409, 'cancelled stays cancelled');
  assert.equal((await c.viewer.get(`${I}/check/192.168.0.17`)).body.verdict, 'TAKEN (registered)');

  // what a small model really did: VMID left out, the request repeated in the notes
  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.18', name: 'AI', kind: 'lxc', node: 'ares', notes: 'AI on Ares, lxc 500' };
  const fixed = (await chat(c.admin, 'add 192.168.0.18 for AI on Ares, lxc 500 propose_ip_change')).find((e) => e.type === 'confirm');
  assert.equal(fixed.summary, 'Add 192.168.0.18 → AI (lxc, node ares, VMID 500)', 'VMID taken from the user\'s words, the repeated note dropped');
  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.19', name: 'win', notes: 'test machine for updates' };
  const vm = (await chat(c.admin, 'reserve 192.168.0.19 for win, VM 600 propose_ip_change')).find((e) => e.type === 'confirm');
  assert.equal(vm.summary, 'Add 192.168.0.19 → win (vm, VMID 600) — test machine for updates', 'a real note stays');

  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.150', name: 'printer' };
  const warn = (await chat(c.admin, 'add 192.168.0.150 for the printer propose_ip_change')).find((e) => e.type === 'confirm');
  assert.match(warn.warnings[0], /inside the DHCP pool/);
  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.1', name: 'again' };
  await chat(c.admin, 'add 192.168.0.1 propose_ip_change');
  assert.match(JSON.parse(ai.log.at(-1).messages.at(-1).content).error, /already registered for MikroTik hEX/);
});

test('an address in use but not registered (e.g. a Proxmox node) can be added through the assistant', async () => {
  ai.state.toolArgs.check_ip = { ip: '192.168.0.2' };
  await chat(c.admin, 'add 192.168.0.2, this is the hEX check_ip');
  const req = ai.log.at(-1);
  assert.match(req.messages[0].content, /call propose_ip_change in this answer/);
  assert.doesNotMatch(req.messages[0].content, /All your tools are read-only\. You cannot/);
  assert.ok(!req.messages.some((m) => m.role === 'system' && /Found in your knowledge/.test(m.content)), 'no knowledge lookup for a change');
  const res = JSON.parse(req.messages.at(-1).content);
  assert.equal(res.verdict, 'IN USE (not registered)');
  assert.match(res.note, /adding it is correct/);

  ai.state.toolArgs.propose_ip_change = { action: 'add', ip: '192.168.0.2', name: 'hEX ping', kind: 'device' };
  const card = (await chat(c.admin, 'add 192.168.0.2, this is the hEX propose_ip_change')).find((e) => e.type === 'confirm');
  assert.ok(card, 'a Confirm card is shown');
  assert.match(card.warnings.join(' '), /fine if it is this same device/);

  await chat(c.viewer, 'is 192.168.0.2 free? check_ip');
  assert.match(ai.log.at(-1).messages[0].content, /All your tools are read-only/, 'a plain question keeps the read-only rule');
});
