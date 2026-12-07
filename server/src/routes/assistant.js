'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const assistant = require('../services/assistant');
const avatar = require('../services/assistant/avatar');

const router = express.Router();
router.use(requireAuth);

const admin = requireRole('superadmin', 'admin');

// GET /api/assistant/status — every signed-in user: is the chat on, what is it called, its picture, may this user use the wiki
router.get('/status', (req, res) => {
  const s = assistant.getSettings();
  const av = avatar.info();
  res.json({ enabled: s.enabled, name: s.name, avatar: av ? `/api/assistant/avatar?v=${av.version}` : null, knowledge: s.enabled && assistant.toolsFor(req.user).some((t) => ['find_runbook', 'search_files'].includes(t.function.name)) });
});

// GET /api/assistant/avatar — the assistant's picture (every signed-in user)
router.get('/avatar', (req, res) => {
  const a = avatar.get();
  if (!a) return res.status(404).json({ error: 'No picture set' });
  res.setHeader('Content-Type', a.type);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.send(a.data);
});

// POST /api/assistant/avatar — administrators: the picture as the request body (PNG, JPEG or WebP, up to 512 KB)
router.post('/avatar', admin, express.raw({ type: () => true, limit: '1mb' }), (req, res) => {
  let saved;
  try {
    saved = avatar.save(req.body);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'assistant.avatar_update', module: 'assistant', details: { type: saved.type, bytes: saved.bytes }, ip_address: req.ip });
  res.json({ ok: true, avatar: `/api/assistant/avatar?v=${saved.version}` });
});

// DELETE /api/assistant/avatar — administrators: back to the default icon
router.delete('/avatar', admin, (req, res) => {
  avatar.remove();
  writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'assistant.avatar_remove', module: 'assistant', ip_address: req.ip });
  res.json({ ok: true });
});

// GET /api/assistant/settings — administrators
router.get('/settings', admin, (req, res) => {
  res.json(assistant.getSettings());
});

// PUT /api/assistant/settings — administrators
router.put('/settings', admin, (req, res) => {
  const b = req.body || {};
  const input = {};
  for (const k of ['enabled', 'name', 'ollama_url', 'model', 'num_ctx', 'report_enabled', 'report_time', 'explain_enabled', 'kb_url', 'kb_token_id', 'kb_token_secret', 'kb_shelf', 'kb_access']) {
    if (k in b) input[k] = b[k];
  }
  let saved;
  try {
    saved = assistant.saveSettings(input);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  writeAuditLog({
    user_id: req.user.id, username: req.user.username, action: 'assistant.settings_update', module: 'assistant',
    details: {
      enabled: saved.enabled, ollama_url: saved.ollama_url, model: saved.model, report_enabled: saved.report_enabled, report_time: saved.report_time,
      explain_enabled: saved.explain_enabled, kb_url: saved.kb_url, kb_shelf: saved.kb_shelf, kb_access: saved.kb_access,
      kb_token_changed: 'kb_token_secret' in input && input.kb_token_secret !== '***',
    },
    ip_address: req.ip,
  });
  res.json(saved);
});

// POST /api/assistant/test — administrators: can InfraLoom reach Ollama, and does it have the model?
router.post('/test', admin, async (req, res) => {
  const s = assistant.getSettings();
  const url = req.body?.ollama_url || s.ollama_url;
  const model = req.body?.model || s.model;
  res.json(await assistant.check(url, model));
});

// Notes the assistant remembers — administrators see, add and delete them
router.get('/notes', admin, (req, res) => {
  res.json({ notes: assistant.notes.list(), max: assistant.notes.MAX_NOTES });
});
router.post('/notes', admin, (req, res) => {
  try {
    const r = assistant.notes.add(req.body?.text, req.user);
    if (r.duplicate) return res.status(409).json({ error: 'This is already remembered.' });
    res.status(201).json(r);
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});
router.delete('/notes/:id', admin, (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id) || !assistant.notes.remove(id, req.user)) return res.status(404).json({ error: 'Note not found' });
  res.json({ ok: true });
});

// Confirm / Cancel a change the assistant prepared (only the user who asked, within 15 minutes)
router.post('/actions/:id/confirm', (req, res) => {
  try {
    res.json(require('../services/assistant/actions').confirm(req.params.id, req.user, req.ip));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});
router.post('/actions/:id/cancel', (req, res) => {
  try {
    res.json(require('../services/assistant/actions').cancel(req.params.id, req.user));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// POST /api/assistant/kb-test — administrators: does the BookStack token work, and is the runbook shelf there?
router.post('/kb-test', admin, async (req, res) => {
  res.json(await assistant.knowledge.test(req.body || {}));
});

// POST /api/assistant/explain-test — administrators: write an explanation for a made-up alert (not sent anywhere)
router.post('/explain-test', admin, async (req, res) => {
  const message = String(req.body?.message || '').trim().slice(0, 300);
  if (!message) return res.status(400).json({ error: 'Give the text of an alert to explain.' });
  try {
    const text = await require('../services/assistant/explain').explain([{ message, eventType: 'monitor_down', at: new Date() }]);
    res.json({ text });
  } catch (err) {
    res.json({ error: err.cause?.code ? `Cannot reach Ollama (${err.cause.code})` : err.message });
  }
});

// POST /api/assistant/incident-note — every signed-in user: a draft wiki page from the conversation (nothing is written)
router.post('/incident-note', async (req, res) => {
  try {
    const r = await assistant.incidentNote({ history: req.body?.messages, user: req.user });
    writeAuditLog({ user_id: req.user.id, username: req.user.username, action: 'assistant.incident_note', module: 'assistant', ip_address: req.ip });
    res.json(r);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.cause?.code ? `Cannot reach Ollama (${err.cause.code})` : err.message });
  }
});

// POST /api/assistant/report — administrators: build the daily report now; { send: true } also sends it
router.post('/report', admin, async (req, res) => {
  const send = req.body?.send === true;
  const r = send ? await assistant.sendReport() : await assistant.buildReport();
  writeAuditLog({
    user_id: req.user.id, username: req.user.username, action: send ? 'assistant.report_send' : 'assistant.report_preview', module: 'assistant',
    details: { ai: r.ai }, ip_address: req.ip,
  });
  res.json(r);
});

// POST /api/assistant/chat — every signed-in user. Body: { messages: [{ role: 'user'|'assistant', content }] }.
// The answer is streamed as NDJSON lines: { type: 'tool', name } | { type: 'token', text } | { type: 'done', tools } | { type: 'error', error }.
router.post('/chat', async (req, res) => {
  const s = assistant.getSettings();
  if (!s.enabled) return res.status(409).json({ error: 'The assistant is turned off.' });
  const history = req.body?.messages;
  try {
    assistant.validateHistory(history);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const question = Array.isArray(history) ? String(history[history.length - 1]?.content || '').slice(0, 500) : '';

  res.status(200);
  res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no'); // tell a reverse proxy (nginx / NPM) not to hold the stream back
  const send = (obj) => {
    if (res.writableEnded) return;
    res.write(JSON.stringify(obj) + '\n');
    if (typeof res.flush === 'function') res.flush(); // compression middleware buffers otherwise
  };

  const abort = new AbortController();
  res.on('close', () => { if (!res.writableEnded) abort.abort(); });

  try {
    const r = await assistant.chat({ history, user: req.user, signal: abort.signal, onEvent: (e) => send(e) });
    send({ type: 'done', tools: r.tools });
    writeAuditLog({
      user_id: req.user.id, username: req.user.username, action: 'assistant.chat', module: 'assistant',
      details: { question, tools: r.tools, tokens: r.tokens }, ip_address: req.ip,
    });
  } catch (err) {
    const msg = err.name === 'AbortError' || err.message === 'cancelled' ? 'cancelled' : err.cause?.code ? `Cannot reach Ollama (${err.cause.code})` : err.message;
    send({ type: 'error', error: msg });
    writeAuditLog({
      user_id: req.user.id, username: req.user.username, action: 'assistant.chat_failed', module: 'assistant',
      details: { question, error: msg }, ip_address: req.ip,
    });
  }
  res.end();
});

module.exports = router;
