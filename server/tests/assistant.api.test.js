'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startServer, clientsFor } = require('./_helpers');
const { startFakeOllama } = require('./_fakeOllama');

let srv; let c; let ai;
test.before(async () => {
  srv = await startServer(); c = await clientsFor(srv);
  ai = await startFakeOllama();
});
test.after(() => { srv?.stop(); ai?.close(); });

const A = '/api/assistant';

/** Sends a chat and reads the NDJSON stream into a list of events. */
async function chat(client, messages) {
  const res = await fetch(`${srv.base}${A}/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: client.cookie },
    body: JSON.stringify({ messages }),
  });
  const text = await res.text();
  if (!res.headers.get('content-type')?.includes('ndjson')) return { status: res.status, body: JSON.parse(text || '{}') };
  const events = text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { status: res.status, events, reply: events.filter((e) => e.type === 'token').map((e) => e.text).join('') };
}

const ask = (q) => [{ role: 'user', content: q }];

test('the assistant is off by default; only administrators see and change its settings', async () => {
  assert.equal((await c.anon.get(`${A}/status`)).status, 401);
  assert.deepEqual((await c.viewer.get(`${A}/status`)).body, { enabled: false, name: 'Jarvis', avatar: null, knowledge: false });
  assert.equal((await c.viewer.get(`${A}/settings`)).status, 403);
  assert.equal((await c.operator.put(`${A}/settings`, { enabled: true })).status, 403);
  const off = await chat(c.viewer, ask('hello'));
  assert.equal(off.status, 409);
});

test('settings are checked, saved and written to the audit log', async () => {
  const bad = await c.admin.put(`${A}/settings`, { ollama_url: 'ftp://x' });
  assert.equal(bad.status, 400); assert.match(bad.body.error, /http:\/\//);
  assert.equal((await c.admin.put(`${A}/settings`, { report_time: '7:30' })).status, 400);
  assert.equal((await c.admin.put(`${A}/settings`, { model: 'two words' })).status, 400);
  const ok = await c.admin.put(`${A}/settings`, { enabled: true, ollama_url: `${ai.url}/`, model: 'qwen3:4b-instruct', name: 'Jarvis' });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.ollama_url, ai.url, 'trailing slash removed');
  assert.equal(ok.body.enabled, true);
  assert.deepEqual((await c.viewer.get(`${A}/status`)).body, { enabled: true, name: 'Jarvis', avatar: null, knowledge: false });
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=50')).body);
  assert.ok(audit.includes('assistant.settings_update'));
});

test('the connection test reports a missing model and an unreachable Ollama', async () => {
  assert.equal((await c.viewer.post(`${A}/test`)).status, 403);
  assert.deepEqual((await c.admin.post(`${A}/test`)).body.ok, true);
  const missing = (await c.admin.post(`${A}/test`, { model: 'llama9' })).body;
  assert.equal(missing.ok, false); assert.match(missing.error, /does not have the model "llama9"/);
  const down = (await c.admin.post(`${A}/test`, { ollama_url: 'http://127.0.0.1:1' })).body;
  assert.equal(down.ok, false); assert.match(down.error, /Cannot reach Ollama/);
});

test('a chat streams tool use and the answer; the model gets the tools, the time and who is asking', async () => {
  await c.admin.post('/api/monitors', { label: 'BookStack', type: 'http', target: 'http://127.0.0.1:1' });
  const r = await chat(c.viewer, ask('use get_overview please'));
  assert.equal(r.status, 200);
  assert.deepEqual(r.events.filter((e) => e.type === 'tool').map((e) => e.name), ['get_overview']);
  assert.match(r.reply, /Tool get_overview said:/);
  assert.match(r.reply, /BookStack/, 'the overview names the monitor that is not up');
  assert.deepEqual(r.events.at(-1), { type: 'done', tools: ['get_overview'] });

  const first = ai.log.at(-2);
  assert.equal(first.stream, true);
  assert.ok(first.tools.length >= 8 && first.tools.every((t) => t.type === 'function'));
  assert.match(first.messages[0].content, /t_viewer \(role: viewer\)/);
  assert.match(first.messages[0].content, /Current date and time:/);
  assert.match(first.messages[0].content, /read-only/);
  assert.equal(first.options.num_ctx, 8192);

  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=50')).body);
  assert.ok(audit.includes('assistant.chat') && audit.includes('use get_overview please'));
});

test('tool results never carry passwords: a licence password stays out of what the model sees', async () => {
  const soon = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
  const lic = await c.admin.post('/api/licences', { vendor: 'GeForce', licence_type: 'Now', expiry_date: soon, licence_username: 'me', licence_password: 'Sup3rS3cret!', billing_period: 'monthly' });
  assert.equal(lic.status, 201);
  const r = await chat(c.viewer, ask('call list_expiring'));
  assert.match(r.reply, /GeForce Now/);
  const sent = JSON.stringify(ai.log.at(-1).messages);
  assert.ok(sent.includes('GeForce Now') && !sent.includes('Sup3rS3cret!') && !sent.includes('"me"'));
});

test('bad requests and model failures are answered, not crashed on', async () => {
  assert.equal((await chat(c.viewer, [])).status, 400);
  assert.equal((await chat(c.viewer, [{ role: 'assistant', content: 'hi' }])).status, 400);
  ai.state.toolArgs.monitor_history = { name: 'nope' };
  const unknown = await chat(c.viewer, ask('monitor_history'));
  assert.match(unknown.reply, /No monitor named like/);
  ai.state.fail = true;
  const failed = await chat(c.viewer, ask('hello'));
  assert.equal(failed.events.at(-1).type, 'error'); assert.match(failed.events.at(-1).error, /model crashed/);
  ai.state.fail = false;
});

test('daily report: preview with the model, plain fallback without it, and its own notification event', async () => {
  assert.equal((await c.viewer.post(`${A}/report`)).status, 403);
  const r = (await c.admin.post(`${A}/report`)).body;
  assert.equal(r.ai, true); assert.match(r.title, /daily report/); assert.equal(r.text, 'All systems are fine.\nNothing expires soon.');
  const reportReq = ai.log.at(-1);
  assert.equal(reportReq.tools, undefined); assert.match(reportReq.messages[1].content, /BookStack/);
  assert.ok(!JSON.stringify(reportReq).includes('Sup3rS3cret!'));

  ai.state.fail = true;
  const plain = (await c.admin.post(`${A}/report`)).body;
  ai.state.fail = false;
  assert.equal(plain.ai, false); assert.match(plain.text, /Problems \(\d+\):/); assert.match(plain.text, /Written without the AI summary/);

  const sent = (await c.admin.post(`${A}/report`, { send: true })).body;
  assert.equal(sent.ai, true);
  const bell = (await c.admin.get('/api/notifications')).body;
  assert.ok(JSON.stringify(bell).includes('daily report'));
  const rules = (await c.admin.get('/api/settings/notification-rules')).body;
  assert.ok(rules.eventTypes.some((e) => e.id === 'assistant_daily_report'));
});

test('every tool runs on a real database without errors', async () => {
  await c.admin.post('/api/routers', { name: 'hEX', ip_address: '127.0.0.1', brand: 'mikrotik' });
  await new Promise((r) => setTimeout(r, 1500)); // let the monitor worker record a check or two
  const tools = ai.log.find((b) => b.tools)?.tools.map((t) => t.function.name);
  assert.deepEqual(tools, ['get_overview', 'list_monitors', 'monitor_history', 'list_network_devices', 'list_ups', 'get_hypervisors', 'list_expiring', 'recent_changes', 'recent_events', 'check_ip', 'find_free_ips', 'list_ip_addresses']);
  ai.state.toolArgs.monitor_history = { name: 'BookStack', hours: 2 };
  ai.state.toolArgs.check_ip = { ip: '192.168.0.17' };
  for (const t of tools) {
    const r = await chat(c.operator, ask(t));
    const result = JSON.parse(ai.log.at(-1).messages.at(-1).content);
    assert.equal(result.error, undefined, `${t}: ${result.error}`);
    assert.equal(r.events.at(-1).type, 'done', t);
  }
  const devices = JSON.parse((await (async () => { await chat(c.operator, ask('list_network_devices')); return ai.log.at(-1).messages.at(-1).content; })()));
  assert.ok(devices.routers.some((d) => d.startsWith('hEX (127.0.0.1)')));
  const hv = JSON.parse((await (async () => { await chat(c.operator, ask('get_hypervisors')); return ai.log.at(-1).messages.at(-1).content; })()));
  assert.match(hv.note, /No hypervisor connection/);
});

test('the assistant picture: administrators upload PNG/JPEG/WebP, everyone signed in sees it, SVG and large files are refused', async () => {
  const up = (client, buf) => fetch(`${srv.base}${A}/avatar`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', Cookie: client.cookie }, body: buf });
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), Buffer.alloc(100, 1)]);
  assert.equal((await c.viewer.get(`${A}/avatar`)).status, 404);
  assert.equal((await up(c.viewer, webp)).status, 403);
  const bad = await up(c.admin, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'));
  assert.equal(bad.status, 400); assert.match((await bad.json()).error, /PNG, JPEG or WebP/);
  assert.equal((await up(c.admin, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(600 * 1024)]))).status, 400);
  const ok = await up(c.admin, webp);
  assert.equal(ok.status, 200);
  const st = (await c.viewer.get(`${A}/status`)).body;
  assert.match(st.avatar, /^\/api\/assistant\/avatar\?v=[0-9a-f]{12}$/);
  const img = await fetch(srv.base + st.avatar, { headers: { Cookie: c.viewer.cookie } });
  assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/webp');
  assert.ok(Buffer.from(await img.arrayBuffer()).equals(webp));
  assert.equal((await fetch(srv.base + st.avatar)).status, 401, 'not public');
  assert.equal((await c.admin.get('/api/settings')).body.assistant_avatar, undefined, 'the blob is not in the settings list');
  assert.equal((await c.admin.del(`${A}/avatar`)).status, 200);
  assert.equal((await c.viewer.get(`${A}/status`)).body.avatar, null);
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=20')).body);
  assert.ok(audit.includes('assistant.avatar_update') && audit.includes('assistant.avatar_remove'));
});

test('notes: an administrator says "remember", the note is saved and every later question sees it; others cannot', async () => {
  ai.state.toolArgs.remember_note = { text: 'Plex runs in LXC 301 on zeus.' };
  const v = await chat(c.viewer, ask('remember that remember_note Plex runs in LXC 301 on zeus'));
  assert.equal(v.events.filter((e) => e.type === 'tool').length, 0, 'viewers are not offered the tool');
  assert.ok(!ai.log.at(-1).tools.some((t) => t.function.name === 'remember_note'));
  await chat(c.admin, ask('what is remember_note?'));
  assert.ok(!ai.log.filter((b) => b.tools).at(-1).tools.some((t) => t.function.name === 'remember_note'), 'not offered without an explicit request');
  const r = await chat(c.admin, ask('Remember that remember_note Plex runs in LXC 301 on zeus'));
  assert.deepEqual(r.events.filter((e) => e.type === 'tool').map((e) => e.name), ['remember_note']);
  const list = (await c.admin.get(`${A}/notes`)).body;
  assert.deepEqual(list.notes.map((n) => n.text), ['Plex runs in LXC 301 on zeus.']);
  assert.equal(list.notes[0].created_by, 'admin');
  await chat(c.viewer, ask('where is plex?'));
  assert.match(ai.log.at(-1).messages[0].content, /Notes the administrator asked you to remember[\s\S]*Plex runs in LXC 301 on zeus\./);

  assert.equal((await c.viewer.get(`${A}/notes`)).status, 403);
  assert.equal((await c.operator.post(`${A}/notes`, { text: 'x' })).status, 403);
  assert.equal((await c.admin.post(`${A}/notes`, { text: 'The UPS is in the hallway.' })).status, 201);
  assert.equal((await c.admin.post(`${A}/notes`, { text: 'The UPS is in the hallway.' })).status, 409);
  assert.equal((await c.admin.post(`${A}/notes`, { text: 'wifi password is abc' })).status, 400);
  const id = (await c.admin.get(`${A}/notes`)).body.notes[0].id;
  assert.equal((await c.admin.del(`${A}/notes/${id}`)).status, 200);
  assert.equal((await c.admin.del(`${A}/notes/${id}`)).status, 404);
  assert.deepEqual((await c.admin.get(`${A}/notes`)).body.notes.map((n) => n.text), ['The UPS is in the hallway.']);
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=50')).body);
  assert.ok(audit.includes('assistant.note_add') && audit.includes('assistant.note_delete'));
});
