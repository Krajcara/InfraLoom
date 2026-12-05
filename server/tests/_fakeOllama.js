'use strict';

// A fake Ollama: /api/tags and /api/chat (streamed or not). It follows a small script instead of a model:
// a question that mentions a tool name gets a call of that tool, a tool result gets a short answer that quotes it,
// and a request without tools (the daily report) gets a fixed report. Every request is written down.

const http = require('node:http');

function startFakeOllama({ models = ['qwen3:4b-instruct'] } = {}) {
  const state = { models, fail: false, toolArgs: {} };
  const log = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      if (state.fail) { res.writeHead(500, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'model crashed' })); }
      if (req.method === 'GET' && url.pathname === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ models: state.models.map((name) => ({ name })) }));
      }
      if (req.method !== 'POST' || url.pathname !== '/api/chat') { res.writeHead(404); return res.end(); }
      const body = JSON.parse(raw || '{}');
      log.push(body);
      const last = body.messages[body.messages.length - 1];
      let message;
      if (!body.tools && /incident notes/.test(body.messages[0].content)) {
        message = { role: 'assistant', content: '# 2026-12-05 – 502 Bad Gateway\n\n**Service:** BookStack\n\n**Cause:** TODO' };
      } else if (!body.tools) {
        message = { role: 'assistant', content: 'All systems are fine.\nNothing expires soon.' };
      } else if (last.role === 'user') {
        const tool = (body.tools || []).map((t) => t.function.name).find((n) => last.content.includes(n));
        message = tool
          ? { role: 'assistant', content: '', tool_calls: [{ function: { name: tool, arguments: state.toolArgs[tool] || {} } }] }
          : { role: 'assistant', content: 'Hello! Ask me about your infrastructure.' };
      } else if (last.role === 'tool') {
        message = { role: 'assistant', content: `Tool ${last.tool_name} said: ${String(last.content).slice(0, 200)}` };
      } else {
        message = { role: 'assistant', content: '?' };
      }
      if (!body.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ message, done: true, prompt_eval_count: 10, eval_count: 5 }));
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      if (message.tool_calls) res.write(JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: message.tool_calls }, done: false }) + '\n');
      for (const word of message.content.split(/(?<= )/)) if (word) res.write(JSON.stringify({ message: { role: 'assistant', content: word }, done: false }) + '\n');
      res.end(JSON.stringify({ message: { role: 'assistant', content: '' }, done: true, prompt_eval_count: 10, eval_count: 5 }) + '\n');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, log, state, close: () => server.close() })));
}

module.exports = { startFakeOllama };
