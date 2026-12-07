'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startServer, clientsFor } = require('./_helpers');
const { startFakeOllama } = require('./_fakeOllama');
const { startFakeBookStack, TOKEN } = require('./_fakeBookStack');

let srv; let c; let ai; let bs;
test.before(async () => {
  ai = await startFakeOllama();
  bs = await startFakeBookStack();
  srv = await startServer({ ASSISTANT_EXPLAIN_COLLECT_MS: '300', ASSISTANT_EXPLAIN_MIN_GAP_MS: '1' });
  c = await clientsFor(srv);
  const r = await c.admin.put('/api/assistant/settings', { enabled: true, ollama_url: ai.url, model: 'qwen3:4b-instruct' });
  assert.equal(r.status, 200);
});
test.after(() => { srv?.stop(); ai?.close(); bs?.close(); });

const A = '/api/assistant';

async function chat(client, q) {
  const res = await fetch(`${srv.base}${A}/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: client.cookie }, body: JSON.stringify({ messages: [{ role: 'user', content: q }] }) });
  const events = (await res.text()).split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return { events, reply: events.filter((e) => e.type === 'token').map((e) => e.text).join(''), toolsOffered: ai.log.filter((b) => b.tools).at(-1)?.tools.map((t) => t.function.name) };
}
const lastToolResult = () => JSON.parse(ai.log.at(-1).messages.at(-1).content);

test('knowledge base settings: checked, the secret is masked and kept, and the connection test finds the runbook shelf', async () => {
  assert.equal((await c.admin.put(`${A}/settings`, { kb_url: 'bookstack.local' })).status, 400);
  assert.equal((await c.admin.put(`${A}/settings`, { kb_access: 'everyone' })).status, 400);
  const saved = await c.admin.put(`${A}/settings`, { kb_url: `${bs.url}/`, kb_token_id: TOKEN.id, kb_token_secret: TOKEN.secret, kb_shelf: 'jarvis' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.kb_url, bs.url); assert.equal(saved.body.kb_token_secret, '***');
  assert.ok(!JSON.stringify((await c.admin.get(`${A}/settings`)).body).includes(TOKEN.secret));
  const general = await c.viewer.get('/api/settings');
  assert.equal(general.status, 200);
  assert.ok(!JSON.stringify(general.body).includes(TOKEN.secret), 'the general settings list masks the BookStack secret too');
  assert.equal(general.body.assistant_kb_token_secret, '***');
  assert.equal((await c.admin.put(`${A}/settings`, { kb_token_secret: '***', name: 'Jarvis' })).status, 200, 'saving the mask keeps the secret');
  const t = (await c.admin.post(`${A}/kb-test`)).body;
  assert.deepEqual(t, { ok: true, shelf: 'jarvis', runbooks: ['BookStack', 'Plex'] });
  const bad = (await c.admin.post(`${A}/kb-test`, { kb_token_secret: 'wrong' })).body;
  assert.equal(bad.ok, false); assert.match(bad.error, /refused the token \(401\)/);
  assert.ok(bs.log.every((r) => r.method === 'GET'), 'only reads');
  const audit = JSON.stringify((await c.admin.get('/api/audit-log?limit=20')).body);
  assert.ok(audit.includes('kb_token_changed') && !audit.includes(TOKEN.secret));
});

test('only administrators get the wiki tools by default; "all" opens them to every role', async () => {
  const viewer = await chat(c.viewer, 'hello');
  assert.ok(!viewer.toolsOffered.includes('find_runbook'));
  assert.equal((await c.viewer.get(`${A}/status`)).body.knowledge, false);
  const admin = await chat(c.admin, 'hello');
  assert.ok(['find_runbook', 'search_knowledge', 'read_page'].every((t) => admin.toolsOffered.includes(t)));
  assert.match(ai.log.at(-1).messages[0].content, /call find_runbook with the service name/);
  // a model that names a tool it was not given is refused
  const sneaky = await chat(c.viewer, 'search_knowledge');
  assert.equal(sneaky.events.filter((e) => e.type === 'tool').length, 0, 'the viewer was not offered the tool, so it is not called');
  await c.admin.put(`${A}/settings`, { kb_access: 'all' });
  assert.equal((await c.viewer.get(`${A}/status`)).body.knowledge, true);
  assert.ok((await chat(c.viewer, 'hello')).toolsOffered.includes('read_page'));
  await c.admin.put(`${A}/settings`, { kb_access: 'admins' });
});

test('find_runbook returns the overview as text with its link, and the past incidents newest first', async () => {
  ai.state.toolArgs.find_runbook = { service: 'bookstack' };
  await chat(c.admin, 'find_runbook');
  const r = lastToolResult();
  assert.equal(r.runbook, 'BookStack');
  assert.equal(r.overview.title, 'Overview');
  assert.match(r.overview.text, /Runs on atlas, LXC 204/);
  assert.match(r.overview.text, /- Restart: pct exec 204 -- systemctl restart apache2/);
  assert.equal(r.overview.url, `${bs.url}/books/bookstack/page/overview`);
  assert.deepEqual(r.other_pages, [{ id: 12, title: '2026-12-05 – 502 Bad Gateway' }]);
  ai.state.toolArgs.find_runbook = { service: 'Wazuh' };
  await chat(c.admin, 'find_runbook');
  assert.deepEqual(lastToolResult().runbooks_available, ['BookStack', 'Plex']);
});

test('search_knowledge covers the whole wiki and read_page shortens long pages', async () => {
  ai.state.toolArgs.search_knowledge = { query: 'root disk' };
  await chat(c.admin, 'search_knowledge');
  const s = lastToolResult();
  assert.equal(s.results[0].title, 'Fix a full root disk on Debian'); assert.equal(s.results[0].book, 'Linux notes');
  assert.match(bs.log.filter((l) => l.path === '/api/search').at(-1).query, /type%3Apage/);
  ai.state.toolArgs.read_page = { id: 31 };
  await chat(c.admin, 'read_page');
  const p = lastToolResult();
  assert.equal(p.truncated, true); assert.equal(p.text.length, 5000); assert.match(p.text, /journalctl --vacuum-size=200M/);
  ai.state.toolArgs.read_page = { id: 'abc' };
  await chat(c.admin, 'read_page');
  assert.match(lastToolResult().error, /numeric id/);
});

test('every question is looked up in the wiki first, so a small model answers from the user\'s own pages', async () => {
  const r = await chat(c.admin, 'for Technitium DNS how to Adding a new Conditional Forwarder zone?');
  assert.equal(r.events.find((e) => e.type === 'tool')?.name, 'knowledge_lookup', 'the chat shows that the wiki was searched');
  const req = ai.log.filter((b) => b.tools).at(-1);
  const ctx = req.messages.find((m) => m.role === 'system' && m.content.startsWith('Found in your knowledge for this question'));
  assert.ok(ctx, 'the found pages are given to the model');
  assert.match(ctx.content, /Adding a new Conditional Forwarder zone/);
  assert.match(ctx.content, /Select Conditional Forwarder/);
  assert.match(ctx.content, /\/books\/linux-notes\/page\/conditional-forwarder/);
  assert.equal(req.messages.at(-1).role, 'user', 'the question stays last');
  assert.match(req.messages[0].content, /never say a question is\s+outside your scope/);
  const q = bs.log.filter((l) => l.path === '/api/search').at(-1).query;
  assert.ok(/technitium/.test(q) && /forwarder/.test(q) && !/how%20to/.test(q), 'searches with keywords, not the whole sentence');
  // users without the wiki get no lookup
  await chat(c.viewer, 'for Technitium DNS how to Adding a new Conditional Forwarder zone?');
  assert.ok(!ai.log.filter((b) => b.tools).at(-1).messages.some((m) => m.content?.startsWith?.('Found in your knowledge')));
});

test('BookStack being down or refusing the token is reported to the model, not crashed on', async () => {
  bs.state.failAuth = true;
  ai.state.toolArgs.find_runbook = { service: 'Plex' };
  const r = await chat(c.admin, 'find_runbook');
  bs.state.failAuth = false;
  assert.match(lastToolResult().error, /Access system API/);
  assert.equal(r.events.at(-1).type, 'done');
});

test('incident note: a draft from the conversation, nothing is written to BookStack', async () => {
  const before = bs.log.length;
  const r = await c.viewer.post(`${A}/incident-note`, { messages: [{ role: 'user', content: 'BookStack gave 502' }, { role: 'assistant', content: 'Start MariaDB: `pct start 203`' }] });
  assert.equal(r.status, 200); assert.match(r.body.note, /^# 2026-12-05 – 502 Bad Gateway/);
  const req = ai.log.at(-1);
  assert.match(req.messages[0].content, /TODO/); assert.match(req.messages[1].content, /t_viewer: BookStack gave 502/);
  assert.equal(bs.log.length, before);
  assert.equal((await c.viewer.post(`${A}/incident-note`, { messages: [] })).status, 400);
});

test('alert explanations: when turned on, a real monitor going down is followed by one explanation message', async () => {
  const tcp = net.createServer((s) => s.end());
  test.after(() => tcp.close());
  await new Promise((r) => tcp.listen(0, '127.0.0.1', r));
  const port = tcp.address().port;
  const mon = await c.admin.post('/api/monitors', { label: 'find_runbook target', type: 'tcp', target: '127.0.0.1', port, interval_s: 2 });
  assert.equal(mon.status, 201);
  const waitFor = async (fn, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 250)); } return false; };
  const status = async () => (await c.admin.get('/api/monitors')).body.monitors?.find((m) => m.id === mon.body.monitor.id)?.last_status;
  assert.ok(await waitFor(async () => (await status()) === 'up'), 'monitor came up');

  await c.admin.put(`${A}/settings`, { explain_enabled: true });
  ai.state.toolArgs.find_runbook = { service: 'BookStack' };
  tcp.close();
  const bellHas = async (t) => JSON.stringify((await c.admin.get('/api/notifications')).body).includes(t);
  assert.ok(await waitFor(() => bellHas('monitor DOWN')), 'the alert itself went out');
  assert.ok(await waitFor(() => bellHas('about the alert above')), 'the explanation followed');
  const explainReq = ai.log.filter((b) => b.tools && /Alerts:/.test(b.messages.at(-1)?.content || '') ).at(-1);
  assert.ok(explainReq, 'the model was asked to explain');
  assert.ok(explainReq.tools.some((t) => t.function.name === 'find_runbook'), 'explanations may read the runbooks');
  const n = (await c.admin.get('/api/notifications')).body.notifications.filter((x) => x.event_type === 'assistant_alert_explanation');
  assert.equal(n.length, 1); assert.match(n[0].message, /Tool find_runbook said:/);
  const rules = (await c.admin.get('/api/settings/notification-rules')).body;
  assert.ok(rules.eventTypes.some((e) => e.id === 'assistant_alert_explanation'));
  await c.admin.put(`${A}/settings`, { explain_enabled: false });
});

test('explain-test writes an explanation for a made-up alert without sending it', async () => {
  assert.equal((await c.viewer.post(`${A}/explain-test`, { message: 'x' })).status, 403);
  const before = (await c.admin.get('/api/notifications')).body.notifications.length;
  const r = (await c.admin.post(`${A}/explain-test`, { message: 'monitor DOWN: BookStack' })).body;
  assert.ok(r.text);
  assert.equal((await c.admin.get('/api/notifications')).body.notifications.length, before);
});
