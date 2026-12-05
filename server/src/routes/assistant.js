'use strict';

const express = require('express');
const { requireAuth, requireRole } = require('../middleware/auth');
const { writeAuditLog } = require('../middleware/audit');
const assistant = require('../services/assistant');

const router = express.Router();
router.use(requireAuth);

const admin = requireRole('superadmin', 'admin');

// GET /api/assistant/status — every signed-in user: is the chat on, and what is it called
router.get('/status', (req, res) => {
  const s = assistant.getSettings();
  res.json({ enabled: s.enabled, name: s.name });
});

// GET /api/assistant/settings — administrators
router.get('/settings', admin, (req, res) => {
  res.json(assistant.getSettings());
});

// PUT /api/assistant/settings — administrators
router.put('/settings', admin, (req, res) => {
  const b = req.body || {};
  const input = {};
  for (const k of ['enabled', 'name', 'ollama_url', 'model', 'num_ctx', 'report_enabled', 'report_time']) if (k in b) input[k] = b[k];
  let saved;
  try {
    saved = assistant.saveSettings(input);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  writeAuditLog({
    user_id: req.user.id, username: req.user.username, action: 'assistant.settings_update', module: 'assistant',
    details: { enabled: saved.enabled, ollama_url: saved.ollama_url, model: saved.model, report_enabled: saved.report_enabled, report_time: saved.report_time },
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
