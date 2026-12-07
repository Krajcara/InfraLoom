import { useEffect, useState } from 'react';
import { api } from '../api';

/** Settings → Assistant: the local model (Ollama) behind the chat and the daily report. */
export default function AssistantSettingsCard() {
  const [s, setS] = useState(null);
  const [msg, setMsg] = useState(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [report, setReport] = useState(null);
  const [reporting, setReporting] = useState(false);
  const [kbMsg, setKbMsg] = useState(null);
  const [kbTesting, setKbTesting] = useState(false);
  const [sample, setSample] = useState('InfraLoom — monitor DOWN: BookStack (http://192.168.0.40). connect ECONNREFUSED');
  const [explained, setExplained] = useState(null);
  const [explaining, setExplaining] = useState(false);
  const [avatar, setAvatar] = useState(null);
  const [avMsg, setAvMsg] = useState(null);
  const [notes, setNotes] = useState([]);
  const [noteText, setNoteText] = useState('');
  const [noteMsg, setNoteMsg] = useState(null);

  useEffect(() => {
    api.get('/assistant/settings').then(setS).catch(() => {});
    api.get('/assistant/status').then((st) => setAvatar(st.avatar)).catch(() => {});
    api.get('/assistant/notes').then((r) => setNotes(r.notes)).catch(() => {});
  }, []);
  if (!s) return null;

  const set = (k, v) => { setS({ ...s, [k]: v }); setMsg(null); };

  async function save(e) {
    e.preventDefault(); setSaving(true); setMsg(null);
    try {
      setS(await api.put('/assistant/settings', s));
      setMsg({ type: 'success', text: 'Saved. Reload the page to show or hide the chat button.' });
    } catch (err) { setMsg({ type: 'error', text: err.message }); } finally { setSaving(false); }
  }

  async function test() {
    setTesting(true); setMsg(null);
    try {
      const r = await api.post('/assistant/test', { ollama_url: s.ollama_url, model: s.model });
      setMsg(r.ok ? { type: 'success', text: `Ollama answers and has the model ${s.model}.` } : { type: 'error', text: r.error });
    } catch (err) { setMsg({ type: 'error', text: err.message }); } finally { setTesting(false); }
  }

  async function uploadAvatar(e) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setAvMsg(null);
    if (file.size > 512 * 1024) return setAvMsg({ type: 'error', text: 'The picture is too large (at most 512 KB).' });
    try {
      const r = await api.upload('/assistant/avatar', file);
      setAvatar(r.avatar);
      setAvMsg({ type: 'success', text: 'Picture saved. Reload the page to see it on the chat button.' });
    } catch (err) { setAvMsg({ type: 'error', text: err.message }); }
  }

  async function removeAvatar() {
    setAvMsg(null);
    try { await api.del('/assistant/avatar'); setAvatar(null); } catch (err) { setAvMsg({ type: 'error', text: err.message }); }
  }

  async function addNote() {
    setNoteMsg(null);
    try {
      await api.post('/assistant/notes', { text: noteText });
      setNoteText('');
      setNotes((await api.get('/assistant/notes')).notes);
    } catch (err) { setNoteMsg(err.message); }
  }

  async function deleteNote(id) {
    setNoteMsg(null);
    try {
      await api.del(`/assistant/notes/${id}`);
      setNotes(notes.filter((n) => n.id !== id));
    } catch (err) { setNoteMsg(err.message); }
  }

  async function kbTest() {
    setKbTesting(true); setKbMsg(null);
    try {
      const r = await api.post('/assistant/kb-test', { kb_url: s.kb_url, kb_token_id: s.kb_token_id, kb_token_secret: s.kb_token_secret, kb_shelf: s.kb_shelf });
      if (!r.ok) setKbMsg({ type: 'error', text: r.error });
      else if (r.warning) setKbMsg({ type: 'error', text: r.warning });
      else setKbMsg({ type: 'success', text: `Connected. Shelf "${r.shelf}" has ${r.runbooks.length} runbook(s)${r.runbooks.length ? `: ${r.runbooks.join(', ')}` : ''}.` });
    } catch (err) { setKbMsg({ type: 'error', text: err.message }); } finally { setKbTesting(false); }
  }

  async function explainSample() {
    setExplaining(true); setExplained(null);
    try {
      const r = await api.post('/assistant/explain-test', { message: sample });
      setExplained(r.error ? { error: r.error } : { text: r.text });
    } catch (err) { setExplained({ error: err.message }); } finally { setExplaining(false); }
  }

  async function runReport(sendIt) {
    setReporting(true); setReport(null); setMsg(null);
    try {
      const r = await api.post('/assistant/report', { send: sendIt });
      setReport(r);
      if (sendIt) setMsg({ type: 'success', text: 'Report sent through the notification channels.' });
    } catch (err) { setMsg({ type: 'error', text: err.message }); } finally { setReporting(false); }
  }

  return (
    <section className="card" id="assistant-settings">
      <h2>Assistant</h2>
      <p className="muted">
        A chat helper and a daily status report, answered by a language model that runs on your own Ollama server — nothing is sent to the cloud.
        The assistant can only <strong>read</strong>: it cannot restart, change or acknowledge anything, and it never sees passwords, tokens or SNMP secrets.
        Alerts when something goes down keep coming from the normal notification rules; the model is not in that path.
      </p>
      <form onSubmit={save}>
        <div className="form-row">
          <label className="checkbox-label"><input type="checkbox" checked={s.enabled} onChange={(e) => set('enabled', e.target.checked)} /> Turn on the chat for all users</label>
        </div>
        <div className="form-row">
          <label>Name
            <input value={s.name} onChange={(e) => set('name', e.target.value)} maxLength={30} aria-label="Assistant name" />
          </label>
          <label className="cab-grow">Ollama address
            <input value={s.ollama_url} onChange={(e) => set('ollama_url', e.target.value)} placeholder="http://192.168.0.16:11434" aria-label="Ollama address" autoComplete="off" />
          </label>
        </div>
        <div className="form-row assistant-avatar-row">
          {avatar ? <img className="assistant-avatar-preview" src={avatar} alt="Assistant picture" /> : <span className="assistant-avatar-preview empty">no picture</span>}
          <label className="cab-btn-ghost assistant-file-btn">
            {avatar ? 'Change picture' : 'Upload picture'}
            <input type="file" accept="image/png,image/jpeg,image/webp" onChange={uploadAvatar} aria-label="Assistant picture" hidden />
          </label>
          {avatar && <button type="button" className="btn-link danger" onClick={removeAvatar}>Remove</button>}
          <span className="muted">PNG, JPEG or WebP, up to 512 KB; square works best. Shown on the chat button and in the chat.</span>
        </div>
        {avMsg && <p className={avMsg.type === 'error' ? 'error' : 'success'}>{avMsg.text}</p>}
        <div className="form-row">
          <label className="cab-grow">Model
            <input value={s.model} onChange={(e) => set('model', e.target.value)} placeholder="qwen3:4b-instruct" aria-label="Model" autoComplete="off" />
          </label>
          <label>Context (tokens)
            <input type="number" min={2048} max={131072} step={1024} value={s.num_ctx} onChange={(e) => set('num_ctx', e.target.value)} aria-label="Context length" />
          </label>
          <button type="button" onClick={test} disabled={testing}>{testing ? 'Testing...' : 'Test connection'}</button>
        </div>
        <p className="muted">Pick a model that supports tool calling (for example qwen3:4b-instruct). A larger context remembers longer conversations but needs more GPU memory.</p>

        <h3 className="assistant-settings-h3">Knowledge base (BookStack)</h3>
        <p className="muted">
          The assistant can read your BookStack wiki to give advice from your own runbooks and notes. Create a BookStack user for it whose role may only
          <strong> view</strong> (plus <em>Access system API</em>) and give it an API token; whatever that user cannot see, the assistant cannot see either.
          Keep a shelf with one book per service, named like the service here, with an <em>Overview</em> page and a page per past incident.
        </p>
        <div className="form-row">
          <label className="cab-grow">BookStack address
            <input value={s.kb_url || ''} onChange={(e) => set('kb_url', e.target.value)} placeholder="https://bookstack.krajcara.com" aria-label="BookStack address" autoComplete="off" />
          </label>
          <label>Runbook shelf
            <input value={s.kb_shelf || ''} onChange={(e) => set('kb_shelf', e.target.value)} placeholder="jarvis" aria-label="Runbook shelf" autoComplete="off" />
          </label>
        </div>
        <div className="form-row">
          <label className="cab-grow">Token ID
            <input value={s.kb_token_id || ''} onChange={(e) => set('kb_token_id', e.target.value)} aria-label="BookStack token ID" autoComplete="off" />
          </label>
          <label className="cab-grow">Token secret
            <input type="password" value={s.kb_token_secret || ''} onChange={(e) => set('kb_token_secret', e.target.value)} aria-label="BookStack token secret" autoComplete="new-password" />
          </label>
        </div>
        <div className="form-row">
          <label>Who may use the wiki in the chat
            <select value={s.kb_access || 'admins'} onChange={(e) => set('kb_access', e.target.value)} aria-label="Knowledge base access">
              <option value="admins">Administrators only</option>
              <option value="all">Every signed-in user</option>
            </select>
          </label>
          <button type="button" className="cab-btn-ghost" onClick={kbTest} disabled={kbTesting}>{kbTesting ? 'Testing...' : 'Test BookStack'}</button>
        </div>
        {kbMsg && <p className={kbMsg.type === 'error' ? 'error' : 'success'}>{kbMsg.text}</p>}

        <h3 className="assistant-settings-h3">Notes the assistant remembers</h3>
        <p className="muted">
          Short facts about your setup that the assistant knows in every conversation. Administrators add them by saying
          <em> "remember that …"</em> in the chat, or here. Every user's questions see the notes, so never put passwords or keys in them.
        </p>
        {notes.length > 0 ? (
          <ul className="assistant-notes">
            {notes.map((n) => (
              <li key={n.id}>
                <span>{n.text}</span>
                <span className="muted assistant-note-meta">{n.created_by || '?'} · {String(n.created_at || '').slice(0, 10)}</span>
                <button type="button" className="btn-link danger" onClick={() => deleteNote(n.id)} aria-label={`Delete note: ${n.text}`}>Delete</button>
              </li>
            ))}
          </ul>
        ) : <p className="muted"><em>No notes yet.</em></p>}
        <div className="form-row">
          <label className="cab-grow">New note
            <input value={noteText} onChange={(e) => setNoteText(e.target.value)} maxLength={300} placeholder="The MariaDB for Technitium runs in LXC 203 on atlas." aria-label="New note" />
          </label>
          <button type="button" className="cab-btn-ghost" onClick={addNote} disabled={!noteText.trim()}>Add note</button>
        </div>
        {noteMsg && <p className="error">{noteMsg}</p>}

        <h3 className="assistant-settings-h3">Explanations after alerts</h3>
        <div className="form-row">
          <label className="checkbox-label"><input type="checkbox" checked={!!s.explain_enabled} onChange={(e) => set('explain_enabled', e.target.checked)} /> Follow important alerts with a short explanation</label>
        </div>
        <p className="muted">
          After a monitor goes down, a hypervisor is unreachable, a usage or device health level turns critical, a UPS stops answering or a patch run fails,
          the alert goes out at once as always; about a minute later the assistant sends a second message — what is related right now and the first steps
          from the runbook. Alerts close together are explained in one message; at most 10 explanations an hour. Sent as the event
          <em> Assistant: explanation after an alert</em>.
        </p>
        <div className="form-row">
          <label className="cab-grow">Try it with an alert text
            <input value={sample} onChange={(e) => setSample(e.target.value)} aria-label="Sample alert" />
          </label>
          <button type="button" className="cab-btn-ghost" onClick={explainSample} disabled={explaining}>{explaining ? 'Writing...' : 'Explain (not sent)'}</button>
        </div>
        {explained && (explained.error ? <p className="error">{explained.error}</p> : <div className="assistant-report-preview"><pre>{explained.text}</pre></div>)}

        <h3 className="assistant-settings-h3">Daily report</h3>
        <div className="form-row">
          <label className="checkbox-label"><input type="checkbox" checked={s.report_enabled} onChange={(e) => set('report_enabled', e.target.checked)} /> Send a daily report at</label>
          <label>
            <input type="time" value={s.report_time} onChange={(e) => set('report_time', e.target.value)} aria-label="Report time" />
          </label>
        </div>
        <p className="muted">
          A short summary — problems, what expires soon, alerts of the last 24 hours — sent through your notification channels as the event
          <em> Assistant: daily status report</em> (turn channels on or off for it under Notification rules). Quiet hours apply. If Ollama cannot be reached,
          a plain report is sent instead.
        </p>
        <div className="form-row">
          <button type="submit" disabled={saving}>{saving ? 'Saving...' : 'Save'}</button>
          <button type="button" className="cab-btn-ghost" onClick={() => runReport(false)} disabled={reporting}>{reporting ? 'Writing...' : 'Preview report'}</button>
          <button type="button" className="cab-btn-ghost" onClick={() => runReport(true)} disabled={reporting}>Send report now</button>
        </div>
      </form>
      {msg && <p className={msg.type === 'error' ? 'error' : 'success'}>{msg.text}</p>}
      {report && (
        <div className="assistant-report-preview">
          <strong>{report.title}</strong>
          {!report.ai && <span className="muted"> (plain report — the model was not available)</span>}
          <pre>{report.text}</pre>
        </div>
      )}
    </section>
  );
}
