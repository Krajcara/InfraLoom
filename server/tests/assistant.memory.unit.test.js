'use strict';

// recent_changes (audit log + Proxmox tasks) and the assistant's notes, against a throw-away database.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { tempEnv } = require('./_helpers');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'infraloom-unit-'));
Object.assign(process.env, tempEnv(dir));
const db = require('../src/db/database');
const tools = require('../src/services/assistant/tools');
const notes = require('../src/services/assistant/notes');

let pve;
const now = Math.floor(Date.now() / 1000);
test.before(async () => {
  pve = http.createServer((req, res) => {
    if (req.url !== '/api2/json/cluster/tasks') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ data: [
      { upid: 'u1', node: 'atlas', type: 'vzshutdown', id: '204', user: 'root@pam', starttime: now - 600, endtime: now - 590, status: 'OK' },
      { upid: 'u2', node: 'atlas', type: 'vncproxy', id: '204', user: 'root@pam', starttime: now - 500, endtime: now - 400, status: 'OK' },
      { upid: 'u3', node: 'zeus', type: 'vzdump', id: '301', user: 'root@pam', starttime: now - 300, endtime: now - 200, status: 'job errors' },
      { upid: 'u4', node: 'ares', type: 'qmstart', id: '600', user: 'admin@pam', starttime: now - 60 },
      { upid: 'u5', node: 'atlas', type: 'vzstart', id: '200', user: 'root@pam', starttime: now - 9 * 86400, endtime: now - 9 * 86400, status: 'OK' },
    ] }));
  });
  await new Promise((r) => pve.listen(0, '127.0.0.1', r));
  db.prepare("INSERT INTO hypervisor_connections (type, name, url, username, token_id, api_token) VALUES ('proxmox', 'Krajcara', ?, 'root@pam', 'x', 'y')").run(`http://127.0.0.1:${pve.address().port}`);
  db.prepare("INSERT INTO hypervisor_connections (type, name, url, username, token_id, api_token) VALUES ('proxmox', 'Gone', 'http://127.0.0.1:1', 'root@pam', 'x', 'y')").run();
});
test.after(() => { pve?.close(); db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

const audit = (action, details, ago = 0) => db.prepare("INSERT INTO audit_log (username, action, entity_type, entity_id, details, created_at) VALUES ('admin', ?, 'monitor', '5', ?, datetime('now', ?))").run(action, JSON.stringify(details), `-${ago} minutes`);

test('recent_changes merges the audit log and Proxmox tasks, newest first, without noise or secrets', async () => {
  audit('monitor.update', { label: 'BookStack', password: 'Hunter2!', api_token: 'abc', target: 'http://192.168.0.40' }, 15);
  audit('assistant.chat', { question: 'hi' }, 1);
  audit('monitor.create', { label: 'Old' }, 60 * 30);
  const r = await tools.recentChanges({ hours: 24 });
  const text = r.changes.join('\n');
  assert.match(r.changes[0], /ares: VM start 600 by admin@pam — running/);
  assert.match(text, /zeus: backup 301 by root@pam — FAILED: job errors/);
  assert.match(text, /atlas: container shutdown 204 by root@pam — OK/);
  assert.match(text, /admin: monitor.update \(monitor 5\) — label=BookStack, target=http:\/\/192.168.0.40/);
  assert.ok(!/Hunter2|abc|vncproxy|VNC|assistant\.chat|monitor\.create|vzstart/.test(text), text);
  assert.match(r.unreachable[0], /^Gone:/);
  const pos = (re) => r.changes.findIndex((c) => re.test(c));
  assert.ok(pos(/VM start 600/) < pos(/backup 301/) && pos(/backup 301/) < pos(/container shutdown/) && pos(/container shutdown/) < pos(/monitor.update/), 'newest first');
});

test('notes: saved, deduplicated, limited, secrets refused, and given to the model as a block', () => {
  const admin = { id: null, username: 'admin', role: 'superadmin' };
  assert.equal(notes.add('The MariaDB for Technitium runs in LXC 203 on atlas.', admin).text, 'The MariaDB for Technitium runs in LXC 203 on atlas.');
  assert.equal(notes.add('the mariadb for technitium runs in lxc 203 on atlas.', admin).duplicate, true);
  assert.throws(() => notes.add('root password is Hunter2', admin), /must not contain passwords/);
  assert.throws(() => notes.add('key ghp_abcdefghijklmnopqrstuvwxyz0123456789ABCD', admin), /must not contain passwords/);
  assert.throws(() => notes.add('x'.repeat(301), admin), /at most 300/);
  assert.throws(() => notes.add('   ', admin), /empty/);
  assert.match(notes.promptBlock(), /Notes the administrator asked you to remember[\s\S]*- The MariaDB for Technitium runs in LXC 203 on atlas\./);
  const logged = db.prepare("SELECT * FROM audit_log WHERE action = 'assistant.note_add'").all();
  assert.equal(logged.length, 1);
});

test('the remember tool is offered only to administrators who ask for it in their own words', () => {
  const admin = { username: 'admin', role: 'admin' };
  assert.equal(notes.toolFor(admin, 'what is down?'), null);
  assert.equal(notes.toolFor({ username: 'v', role: 'viewer' }, 'remember that plex is on zeus'), null);
  assert.equal(notes.toolFor({ username: 'o', role: 'operator' }, 'remember that plex is on zeus'), null);
  for (const q of ['Remember that Plex runs on zeus', 'please note that the UPS is in the hallway', "don't forget NPMplus is LXC 201", 'zapamti da je plex na zeusu']) {
    assert.ok(notes.toolFor(admin, q), q);
  }
  const t = notes.toolFor(admin, 'remember: Plex runs in LXC 301 on zeus');
  assert.deepEqual(t.handler({ text: 'Plex runs in LXC 301 on zeus.' }), { saved: true, text: 'Plex runs in LXC 301 on zeus.' });
  assert.equal(t.handler({ text: 'Plex runs in LXC 301 on zeus.' }).saved, false);
  assert.match(t.handler({ text: 'my token is 123' }).error, /must not contain/);
});
