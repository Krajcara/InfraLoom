import { Fragment, useEffect, useRef, useState } from 'react';
import { Bot, Copy, FileText, Send, Square, Trash2, X } from 'lucide-react';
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
  recent_changes: 'Checking what changed',
  remember_note: 'Saving a note',
  search_files: 'Searching your files',
  knowledge_lookup: 'Looking in your notes',
  check_ip: 'Checking the address',
  find_free_ips: 'Looking for free addresses',
  list_ip_addresses: 'Reading the IP register',
  propose_ip_change: 'Preparing the change',
  read_file: 'Reading a file',
  find_runbook: 'Opening the runbook',
  search_knowledge: 'Searching the wiki',
  read_page: 'Reading a wiki page',
};

const SUGGESTIONS = [
  'Is everything OK?',
  'What happened in the last 24 hours?',
  'What expires in the next 30 days?',
  'How are the hypervisors doing?',
  'What changed in the last 24 hours?',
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

const safeUrl = (u) => /^https?:\/\//i.test(u);
const internalPath = (u) => /^\/(?!\/)[\w\-./?=&%#]*$/.test(u); // links inside InfraLoom, e.g. /assistant-files?file=12

function inline(text) {
  const parts = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^\s)]+\)|https?:\/\/[^\s<>()]+[^\s<>().,;:!?'"])/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) parts.push(<strong key={m.index}>{tok.slice(2, -2)}</strong>);
    else if (tok.startsWith('`')) parts.push(<code key={m.index}>{tok.slice(1, -1)}</code>);
    else if (tok.startsWith('[')) {
      const [, label, href] = /^\[([^\]]+)\]\((.+)\)$/.exec(tok);
      if (safeUrl(href)) parts.push(<a key={m.index} href={href} target="_blank" rel="noreferrer">{label}</a>);
      else if (internalPath(href)) parts.push(<a key={m.index} href={href}>{label}</a>);
      else parts.push(label); // anything else (file://, javascript: ...) is shown as plain text
    } else parts.push(<a key={m.index} href={tok} target="_blank" rel="noreferrer">{tok}</a>);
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
  const [copied, setCopied] = useState(null);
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
    const history = [...messages.filter((m) => !m.error && !m.note), { role: 'user', content: question }];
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
        } else if (e.type === 'confirm') {
          patchLast((m) => ({ ...m, actions: [...(m.actions || []), { id: e.id, summary: e.summary, warnings: e.warnings || [], status: 'pending' }] }));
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

  async function decide(msgIndex, actionId, verb) {
    const setStatus = (patch) =>
      setMessages((prev) => prev.map((m, i) => (i !== msgIndex ? m : { ...m, actions: m.actions.map((a) => (a.id === actionId ? { ...a, ...patch } : a)) })));
    setStatus({ status: 'working' });
    try {
      const r = await api.post(`/assistant/actions/${actionId}/${verb}`, {});
      setStatus({ status: r.status, result: r.result || (r.status === 'cancelled' ? 'Cancelled — nothing was changed.' : '') });
    } catch (err) {
      setStatus({ status: 'failed', result: err.message });
    }
  }

  async function draftNote() {
    if (busy) return;
    const convo = messages.filter((m) => !m.error && !m.note).map(({ role, content }) => ({ role, content }));
    setBusy(true);
    setActivity('Writing the incident note');
    try {
      const r = await api.post('/assistant/incident-note', { messages: convo });
      setMessages((prev) => [...prev, { role: 'assistant', content: r.note, note: true }]);
    } catch (err) {
      setMessages((prev) => [...prev, { role: 'assistant', content: `Could not write the note: ${err.message}`, error: true }]);
    } finally {
      setBusy(false);
      setActivity(null);
    }
  }

  async function copy(text, i) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(i);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      /* clipboard blocked (plain http): the text can still be selected by hand */
    }
  }

  const canDraft = messages.some((m) => m.role === 'assistant' && !m.note && !m.error && m.content);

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
        <button className={`assistant-fab${status.avatar ? ' has-avatar' : ''}`} onClick={() => setOpen(true)} title={`Ask ${status.name}`} aria-label={`Open ${status.name}`}>
          {status.avatar ? <img src={status.avatar} alt="" /> : <Bot size={22} />}
        </button>
      )}
      {open && (
        <section className="assistant-panel" aria-label={`${status.name} chat`}>
          <header className="assistant-head">
            {status.avatar ? <img className="assistant-head-avatar" src={status.avatar} alt="" /> : <Bot size={18} />}
            <strong>{status.name}</strong>
            <span className="muted assistant-sub">read-only assistant{status.knowledge ? ' · reads your notes' : ''}</span>
            {canDraft && (
              <button className="btn-link" onClick={draftNote} disabled={busy} title="Draft an incident note for the wiki from this conversation" aria-label="Draft an incident note"><FileText size={15} /></button>
            )}
            <button className="btn-link" onClick={clear} title="Clear the conversation" aria-label="Clear the conversation"><Trash2 size={15} /></button>
            <button className="btn-link" onClick={() => setOpen(false)} title="Close" aria-label="Close"><X size={16} /></button>
          </header>

          <div className="assistant-messages" ref={listRef}>
            {messages.length === 0 && (
              <div className="assistant-empty">
                {status.avatar && <img className="assistant-empty-avatar" src={status.avatar} alt="" />}
                <p className="muted">Ask about monitors, network devices, UPS, hypervisors, certificates, licences or recent alerts.</p>
                <div className="assistant-suggestions">
                  {SUGGESTIONS.map((s) => <button key={s} className="assistant-chip" onClick={() => send(s)}>{s}</button>)}
                </div>
              </div>
            )}
            {messages.map((m, i) => (
              <div key={i} className={`assistant-msg ${m.role}${m.error ? ' failed' : ''}${m.note ? ' note' : ''}`}>
                {m.note && (
                  <div className="assistant-note-head">
                    <span>Incident note — paste it into BookStack</span>
                    <button className="btn-link" onClick={() => copy(m.content, i)} title="Copy as Markdown" aria-label="Copy the note"><Copy size={14} /> {copied === i ? 'Copied' : 'Copy'}</button>
                  </div>
                )}
                {m.role === 'assistant' && m.tools?.length > 0 && (
                  <div className="assistant-tools">
                    {[...new Set(m.tools)].map((t) => <span key={t} className="assistant-tool">{TOOL_LABELS[t] || t}</span>)}
                  </div>
                )}
                {m.note ? <pre className="assistant-note">{m.content}</pre> : m.role === 'assistant' ? (m.content ? <Markdown text={m.content} /> : null) : m.content.split('\n').map((l, j) => <Fragment key={j}>{j > 0 && <br />}{l}</Fragment>)}
                {m.actions?.map((a) => (
                  <div key={a.id} className={`assistant-action ${a.status}`}>
                    <div className="assistant-action-summary">{a.summary}</div>
                    {a.warnings?.map((w) => <div key={w} className="assistant-action-warning">⚠ {w}</div>)}
                    {a.status === 'pending' || a.status === 'working' ? (
                      <div className="assistant-action-buttons">
                        <button type="button" onClick={() => decide(i, a.id, 'confirm')} disabled={a.status === 'working'}>Confirm</button>
                        <button type="button" className="cab-btn-ghost" onClick={() => decide(i, a.id, 'cancel')} disabled={a.status === 'working'}>Cancel</button>
                      </div>
                    ) : (
                      <div className="assistant-action-result">{a.status === 'done' ? '✓ ' : a.status === 'failed' ? '✗ ' : ''}{a.result}</div>
                    )}
                  </div>
                ))}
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
