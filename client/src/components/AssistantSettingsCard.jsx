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

  useEffect(() => { api.get('/assistant/settings').then(setS).catch(() => {}); }, []);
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
