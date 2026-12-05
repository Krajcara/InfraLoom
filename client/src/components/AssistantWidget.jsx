import { Fragment, useEffect, useRef, useState } from 'react';
import { Bot, Send, Square, Trash2, X } from 'lucide-react';
import { api } from '../api';

// Floating chat with the assistant (a local model behind Ollama, read-only tools). Shown only when an
// administrator has turned it on in Settings → Assistant. The conversation lives in this browser tab only.

const STORE_KEY = 'infraloom_assistant_chat';

const TOOL_LABELS = {
  get_overview: 'Checking the overall state',
  list_monitors: 'Reading the uptime monitors',
  monitor_history: 'Reading the monitor history',
  list_network_devices: 'Reading the network devices',
  list_ups: 'Reading the UPS units',
  get_hypervisors: 'Asking the hypervisors',
  list_expiring: 'Checking what expires',
  recent_events: 'Reading recent alerts',
};

const SUGGESTIONS = [
  'Is everything OK?',
  'What happened in the last 24 hours?',
  'What expires in the next 30 days?',
  'How are the hypervisors doing?',
];

function loadChat() {
  try {
    const v = JSON.parse(sessionStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function saveChat(messages) {
  try {
    sessionStorage.setItem(STORE_KEY, JSON.stringify(messages.slice(-40)));
  } catch {
    /* storage full or blocked: the chat still works, it just is not kept */
  }
}

// ── a very small Markdown subset, rendered as React elements (never as HTML) ──

function inline(text) {
  const parts = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    parts.push(tok.startsWith('**') ? <strong key={m.index}>{tok.slice(2, -2)}</strong> : <code key={m.index}>{tok.slice(1, -1)}</code>);
    last = m.index + tok.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function Markdown({ text }) {
  const blocks = [];
  let list = null;
  const flush = () => {
    if (list) blocks.push(list);
    list = null;
  };
  text.split('\n').forEach((raw, i) => {
    const line = raw.trimEnd();
    const bullet = /^\s*[-*•]\s+(.*)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || numbered) {
      const type = bullet ? 'ul' : 'ol';
      if (!list || list.type !== type) { flush(); list = { type, items: [], key: i }; }
      list.items.push((bullet || numbered)[1]);
      return;
    }
    flush();
    if (!line.trim()) return;
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    blocks.push({ type: heading ? 'h' : 'p', text: heading ? heading[1] : line, key: i });
  });
  flush();
  return (
    <>
      {blocks.map((b) => {
        if (b.type === 'ul' || b.type === 'ol') {
          const Tag = b.type;
          return <Tag key={b.key}>{b.items.map((it, j) => <li key={j}>{inline(it)}</li>)}</Tag>;
        }
        if (b.type === 'h') return <p key={b.key}><strong>{inline(b.text)}</strong></p>;
        return <p key={b.key}>{inline(b.text)}</p>;
      })}
    </>
  );
}

// ── the widget ──

export default function AssistantWidget() {
  const [status, setStatus] = useState(null);
  const [open, setOpen] = useState(false);
  const [messages, setMessages] = useState(loadChat);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState(null);
  const abortRef = useRef(null);
  const listRef = useRef(null);
  const inputRef = useRef(null);

  useEffect(() => {
    api.get('/assistant/status').then(setStatus).catch(() => setStatus(null));
  }, []);

  useEffect(() => { saveChat(messages); }, [messages]);

  useEffect(() => {
    if (listRef.current) listRef.current.scrollTop = listRef.current.scrollHeight;
  }, [messages, activity, open]);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (!status?.enabled) return null;

  function patchLast(fn) {
    setMessages((prev) => {
      const copy = prev.slice();
      copy[copy.length - 1] = fn(copy[copy.length - 1]);
      return copy;
    });
  }

  async function send(text) {
    const question = (text ?? input).trim();
    if (!question || busy) return;
    setInput('');
    const history = [...messages.filter((m) => !m.error), { role: 'user', content: question }];
    setMessages([...messages, { role: 'user', content: question }, { role: 'assistant', content: '', tools: [] }]);
    setBusy(true);
    setActivity('Thinking');
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    try {
      const res = await fetch('/api/assistant/chat', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: history.map(({ role, content }) => ({ role, content })) }),
        signal: ctrl.signal,
      });
      if (!res.ok || !res.body) {
        let msg = `Request failed (${res.status})`;
        try { msg = (await res.json()).error || msg; } catch { /* no JSON body */ }
        throw new Error(msg);
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const handle = (line) => {
        if (!line.trim()) return;
        const e = JSON.parse(line);
        if (e.type === 'token') {
          setActivity(null);
          patchLast((m) => ({ ...m, content: m.content + e.text }));
        } else if (e.type === 'tool') {
          setActivity(TOOL_LABELS[e.name] || `Using ${e.name}`);
          patchLast((m) => ({ ...m, tools: [...(m.tools || []), e.name] }));
        } else if (e.type === 'error') {
          throw new Error(e.error);
        }
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          handle(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
        }
      }
      handle(buffer);
    } catch (err) {
      const stopped = err.name === 'AbortError' || err.message === 'cancelled';
      patchLast((m) => ({ ...m, content: m.content || (stopped ? 'Stopped.' : `Sorry, something went wrong: ${err.message}`), error: !m.content }));
    } finally {
      setBusy(false);
      setActivity(null);
      abortRef.current = null;
    }
  }

  function stop() {
    abortRef.current?.abort();
  }

  function clear() {
    if (busy) stop();
    setMessages([]);
  }

  function onKey(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  return (
    <>
      {!open && (
        <button className="assistant-fab" onClick={() => setOpen(true)} title={`Ask ${status.name}`} aria-label={`Open ${status.name}`}>
          <Bot size={22} />
        </button>
      )}
      {open && (
        <section className="assistant-panel" aria-label={`${status.name} chat`}>
          <header className="assistant-head">
            <Bot size={18} />
            <strong>{status.name}</strong>
            <span className="muted assistant-sub">read-only assistant</span>
            <button className="btn-link" onClick={clear} title="Clear the conversation" aria-label="Clear the conversation"><Trash2 size={15} /></button>
            <button className="btn-link" onClick={() => setOpen(false)} title="Close" aria-label="Close"><X size={16} /></button>
          </header>

          <div className="assistant-messages" ref={listRef}>
            {messages.length === 0 && (
              <div className="assistant-empty">
                <p className="muted">Ask about monitors, network devices, UPS, hypervisors, certificates, licences or recent alerts.</p>
                <div className="assistant-suggestions">
                  {SUGGESTIONS.map((s) => <button key={s} className="assistant-chip" onClick={() => send(s)}>{s}</button>)}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`assistant-msg ${m.role}${m.error ? ' failed' : ''}`}>
                {m.role === 'assistant' && m.tools?.length > 0 && (
                  <div className="assistant-tools">
                    {[...new Set(m.tools)].map((t) => <span key={t} className="assistant-tool">{TOOL_LABELS[t] || t}</span>)}
                  </div>
                )}
                {m.role === 'assistant' ? (m.content ? <Markdown text={m.content} /> : null) : m.content.split('\n').map((l, j) => <Fragment key={j}>{j > 0 && <br />}{l}</Fragment>)}
              </div>
            ))}
            {busy && activity && <div className="assistant-activity muted">{activity}…</div>}
          </div>

          <div className="assistant-input">
            <textarea
              ref={inputRef}
              rows={2}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={onKey}
              placeholder="Ask a question… (Enter to send)"
              aria-label="Your question"
              maxLength={2000}
            />
            {busy ? (
              <button onClick={stop} title="Stop" aria-label="Stop"><Square size={16} /></button>
            ) : (
              <button onClick={() => send()} disabled={!input.trim()} title="Send" aria-label="Send"><Send size={16} /></button>
            )}
          </div>
        </section>
      )}
    </>
  );
}
