'use strict';

// Minimal Ollama client: POST /api/chat with tools, optionally streamed (NDJSON). No extra dependencies.

const TIMEOUT_MS = 5 * 60 * 1000; // a small GPU may need a while to load the model the first time

function baseUrl(url) {
  return String(url || '').trim().replace(/\/+$/, '');
}

/**
 * One chat call. With onToken, the reply is streamed and onToken(text) is called for every piece of text.
 * Resolves to { message: { role, content, tool_calls? }, prompt_eval_count, eval_count }.
 */
async function chat({ url, model, messages, tools, onToken, options, signal }) {
  const res = await fetch(`${baseUrl(url)}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages, tools, stream: !!onToken, options }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let msg = body;
    try { msg = JSON.parse(body).error || body; } catch { /* not JSON */ }
    throw new Error(`Ollama returned ${res.status}${msg ? `: ${String(msg).slice(0, 200)}` : ''}`);
  }
  if (!onToken) return res.json();

  // Streamed: one JSON object per line; text arrives in message.content, tool calls usually in one chunk.
  const message = { role: 'assistant', content: '', tool_calls: [] };
  const counts = { prompt_eval_count: 0, eval_count: 0 };
  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (line) => {
    if (!line.trim()) return;
    const part = JSON.parse(line);
    if (part.error) throw new Error(`Ollama: ${part.error}`);
    if (part.message?.content) {
      message.content += part.message.content;
      onToken(part.message.content);
    }
    if (part.message?.tool_calls?.length) message.tool_calls.push(...part.message.tool_calls);
    if (part.done) {
      counts.prompt_eval_count = part.prompt_eval_count || 0;
      counts.eval_count = part.eval_count || 0;
    }
  };
  for await (const chunk of res.body) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      handle(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  handle(buffer);
  if (!message.tool_calls.length) delete message.tool_calls;
  return { message, ...counts };
}

/** Checks that Ollama answers and has the model. Resolves to { ok, models, error? }. */
async function check(url, model) {
  try {
    const res = await fetch(`${baseUrl(url)}/api/tags`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return { ok: false, error: `Ollama returned ${res.status}` };
    const models = ((await res.json()).models || []).map((m) => m.name);
    const has = models.some((m) => m === model || m === `${model}:latest`);
    return has ? { ok: true, models } : { ok: false, models, error: `Ollama does not have the model "${model}". It has: ${models.join(', ') || 'none'}` };
  } catch (err) {
    return { ok: false, error: `Cannot reach Ollama at ${baseUrl(url)}: ${err.cause?.code || err.message}` };
  }
}

module.exports = { chat, check };
