'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, clientsFor } = require('./_helpers');
const { startFakeOllama } = require('./_fakeOllama');

let srv; let c; let ai;
test.before(async () => {
  ai = await startFakeOllama();
  srv = await startServer();
  c = await clientsFor(srv);
  assert.equal((await c.admin.put('/api/assistant/settings', { enabled: true, ollama_url: ai.url, model: 'qwen3:4b-instruct' })).status, 200);
});
test.after(() => { srv?.stop(); ai?.close(); });

const F = '/api/assistant/files';
const upload = (client, name, body, query = '') =>
  fetch(`${srv.base}${F}/upload${query}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Filename': encodeURIComponent(name), Cookie: client.cookie }, body });
async function chat(client, q) {
  const res = await fetch(`${srv.base}/api/assistant/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: client.cookie }, body: JSON.stringify({ messages: [{ role: 'user', content: q }] }) });
  return (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

let dns; let linux; let fileId;

test('only administrators manage the files', async () => {
  for (const cl of [c.viewer, c.operator]) {
    assert.equal((await cl.get(F)).status, 403);
    assert.equal((await cl.post(`${F}/folders`, { name: 'x' })).status, 403);
    assert.equal((await upload(cl, 'a.txt', 'hello')).status, 403);
  }
  assert.equal((await c.anon.get(F)).status, 401);
});

test('folders: create, nest, rename, refuse duplicates and loops, delete only when empty', async () => {
  dns = (await c.admin.post(`${F}/folders`, { name: 'DNS' })).body;
  linux = (await c.admin.post(`${F}/folders`, { name: 'Linux' })).body;
  const sub = (await c.admin.post(`${F}/folders`, { name: 'Technitium', parent_id: dns.id })).body;
  assert.equal(sub.parent_id, dns.id);
  assert.equal((await c.admin.post(`${F}/folders`, { name: 'dns' })).status, 409);
  assert.equal((await c.admin.post(`${F}/folders`, { name: 'a/b' })).status, 400);
  assert.equal((await c.admin.post(`${F}/folders`, { name: 'x', parent_id: 999 })).status, 404);
  assert.equal((await c.admin.put(`${F}/folders/${dns.id}`, { parent_id: sub.id })).status, 400, 'no folder inside itself');
  assert.equal((await c.admin.put(`${F}/folders/${sub.id}`, { name: 'Technitium DNS' })).body.name, 'Technitium DNS');
  const tmp = (await c.admin.post(`${F}/folders`, { name: 'Tmp' })).body;
  assert.equal((await c.admin.del(`${F}/folders/${tmp.id}`)).status, 200);
  assert.equal((await c.admin.del(`${F}/folders/${dns.id}`)).status, 409, 'not empty');
});

test('files: upload, create, edit, move, rename, download and delete', async () => {
  const up = await upload(c.admin, 'conditional-forwarder.md', '# Conditional Forwarder in Technitium\n1. Zones → Add Zone\n2. Select Conditional Forwarder\n3. Add Record → Type FWD', `?folder_id=${dns.id}`);
  assert.equal(up.status, 201);
  fileId = (await up.json()).id;
  assert.equal((await upload(c.admin, 'conditional-forwarder.md', 'again', `?folder_id=${dns.id}`)).status, 409);
  const replaced = await upload(c.admin, 'conditional-forwarder.md', '# Conditional Forwarder in Technitium\n1. Zones → Add Zone\n2. Select Conditional Forwarder\n3. Add Record → Type FWD\n4. Test with nslookup', `?folder_id=${dns.id}&overwrite=1`);
  assert.equal(replaced.status, 200); assert.equal((await replaced.json()).replaced, true);
  assert.equal((await upload(c.admin, 'photo.png', 'x')).status, 400);
  assert.equal((await upload(c.admin, 'bin.txt', Buffer.from([0x41, 0, 0x42]))).status, 400);

  const created = await c.admin.post(F, { folder_id: linux.id, name: 'disk-full.txt', content: 'Run du -xh / | sort -h | tail\njournalctl --vacuum-size=200M' });
  assert.equal(created.status, 201); assert.equal(created.body.path, 'Linux/disk-full.txt');
  const edited = await c.admin.put(`${F}/${created.body.id}`, { content: 'Check with df -h first.\nRun du -xh / | sort -h | tail', name: 'full-disk.txt' });
  assert.equal(edited.body.name, 'full-disk.txt'); assert.match(edited.body.content, /df -h/); assert.equal(edited.body.updated_by, 'admin');
  const moved = await c.admin.put(`${F}/${created.body.id}`, { folder_id: null });
  assert.equal(moved.body.path, 'full-disk.txt');

  const list = (await c.admin.get(F)).body;
  assert.deepEqual(list.folders.map((f) => f.name).sort(), ['DNS', 'Linux', 'Technitium DNS']);
  assert.ok(list.files.every((f) => f.content === undefined), 'the list has no file contents');
  assert.equal(list.files.find((f) => f.id === fileId).folder_id, dns.id);

  const dl = await fetch(`${srv.base}${F}/${fileId}/download`, { headers: { Cookie: c.admin.cookie } });
  assert.equal(dl.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.match(dl.headers.get('content-disposition'), /attachment; filename\*=UTF-8''conditional-forwarder\.md/);
  assert.match(await dl.text(), /Test with nslookup/);

  const scratch = (await c.admin.post(F, { name: 'scratch.txt', content: 'x' })).body;
  assert.equal((await c.admin.del(`${F}/${scratch.id}`)).status, 200);
  assert.equal((await c.admin.get(`${F}/${scratch.id}`)).status, 404);
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=60')).body);
  for (const a of ['assistant.folder_create', 'assistant.file_upload', 'assistant.file_replace', 'assistant.file_update', 'assistant.file_delete']) assert.ok(audit.includes(a), a);
});

test('files that contain passwords, tokens or keys are refused; the word alone is fine', async () => {
  const bad = await c.admin.post(F, { name: 'creds.txt', content: 'NAS\nadmin password: Hunter2!\nok' });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /line 2/);
  assert.equal((await upload(c.admin, 'key.txt', '-----BEGIN OPENSSH PRIVATE KEY-----\nabc')).status, 400);
  assert.equal((await c.admin.post(F, { name: 'gh.txt', content: 'token ghp_abcdefghijklmnopqrstuvwxyz012345' })).status, 400);
  assert.equal((await c.admin.post(F, { name: 'reset.txt', content: 'How to reset the admin password: open Settings → Users.' })).status, 201, 'instructions after "password:" are fine');
  assert.equal((await c.admin.post(F, { name: 'wifi.txt', content: 'wifi\npassword: sunshine' })).status, 400, 'a lone value after "password:" is refused');
  assert.equal((await c.admin.post(F, { name: 'reset2.txt', content: 'To reset the admin password, open Settings and choose Users.' })).status, 201);
  assert.equal((await c.admin.put(`${F}/${fileId}`, { content: 'token = abcdef123' })).status, 400);
});

test('the assistant searches the files for every question and can read them; who gets them follows the access setting', async () => {
  const ev = await chat(c.admin, 'How do I add a conditional forwarder in Technitium?');
  assert.deepEqual(ev.find((e) => e.type === 'tool'), { type: 'tool', name: 'knowledge_lookup', args: { wiki: false, files: true } });
  const req = ai.log.filter((b) => b.tools).at(-1);
  const ctx = req.messages.find((m) => m.role === 'system' && m.content.startsWith('Found in your knowledge'));
  assert.ok(ctx); assert.match(ctx.content, /\[file \d+\] DNS\/conditional-forwarder\.md/); assert.match(ctx.content, /Select Conditional Forwarder/);
  assert.match(ctx.content, /\[file \d+\] DNS\/conditional-forwarder\.md — \/assistant-files\?file=\d+/, 'files come with an in-app link');
  assert.match(req.messages[0].content, /end with exactly one short line: "Source: \[title\]\(link\)"/);
  assert.match(req.messages[0].content, /Never write file:\/\/ links/);
  assert.ok(req.tools.some((t) => t.function.name === 'read_file'));
  assert.match(req.messages[0].content, /text note files uploaded to InfraLoom/);

  ai.state.toolArgs.search_files = { query: 'disk full' };
  await chat(c.admin, 'search_files');
  const s = JSON.parse(ai.log.at(-1).messages.at(-1).content);
  assert.equal(s.results[0].file, 'full-disk.txt');
  ai.state.toolArgs.read_file = { id: fileId };
  await chat(c.admin, 'read_file');
  assert.match(JSON.parse(ai.log.at(-1).messages.at(-1).content).text, /Test with nslookup/);

  await chat(c.viewer, 'How do I add a conditional forwarder in Technitium?');
  const v = ai.log.filter((b) => b.tools).at(-1);
  assert.ok(!v.tools.some((t) => t.function.name === 'search_files'), 'viewers do not get the files by default');
  assert.ok(!v.messages.some((m) => m.content?.startsWith?.('Found in your knowledge')));
  await c.admin.put('/api/assistant/settings', { kb_access: 'all' });
  assert.equal((await c.viewer.get('/api/assistant/status')).body.knowledge, true);
  await c.admin.put('/api/assistant/settings', { kb_access: 'admins' });
});
