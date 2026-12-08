import { Fragment, useEffect, useState } from 'react';
import { api } from '../api';
import { useSocket } from '../hooks/useSocket';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const ACTIONS = {
  check: 'Check only',
  security: 'Security updates only',
  all: 'All updates',
};
const OUTCOME = {
  up_to_date: ['status-up', 'Up to date'],
  checked: ['', 'Checked'],
  patched: ['status-up', 'Patched'],
  patched_restarted: ['status-up', 'Patched and restarted'],
  failed: ['status-down', 'Failed'],
  skipped: ['status-degraded', 'Skipped'],
};
const RUN_STATUS = { running: ['status-degraded', 'Running'], done: ['status-up', 'Done'], partial: ['status-degraded', 'Partly failed'], failed: ['status-down', 'Failed'], missed: ['status-down', 'Missed'], skipped: ['', 'Skipped'] };

const fmt = (iso) => (iso ? new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '—');
const pad = (n) => String(n).padStart(2, '0');
const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
const summaryText = (s) => (s ? Object.entries(s).map(([k, v]) => `${v} ${(OUTCOME[k]?.[1] || k).toLowerCase()}`).join(', ') : '');

function blank() {
  const d = new Date(Date.now() + 24 * 3600000); d.setHours(3, 0, 0, 0);
  return {
    name: '', enabled: true, schedule_type: 'weekly', run_at: toLocalInput(d), schedule_time: '03:00', schedule_days: [0], schedule_dom: 1, cron: '0 3 * * 0',
    action: 'check', restart: 'none', window_minutes: 120, parallel: 2, scope: 'all', include_targets: [], exclude_targets: [],
  };
}

export function PoliciesTab({ canAdmin }) {
  const [policies, setPolicies] = useState(null);
  const [meta, setMeta] = useState(null);
  const [error, setError] = useState(null);
  const [editing, setEditing] = useState(null); // null | 'new' | policy
  const [preview, setPreview] = useState({});   // policy id -> { targets, errors } | { busy }
  const [notice, setNotice] = useState(null);

  const load = () => api.get('/patch-management/policies').then((d) => setPolicies(d.policies)).catch((e) => setError(e.message));
  useEffect(() => { load(); api.get('/patch-management/policies/meta').then(setMeta).catch(() => {}); }, []);

  async function run(p) {
    if (!window.confirm(`Run "${p.name}" now?\n\n${p.action === 'check' ? 'It only checks for updates.' : `It will install ${p.action === 'security' ? 'security updates' : 'all updates'}${p.restart === 'if_needed' ? ' and restart machines that need it' : ''} on the machines it covers.`}`)) return;
    try { await api.post(`/patch-management/policies/${p.id}/run`, {}); setNotice(`"${p.name}" was started — see the Results tab.`); load(); } catch (e) { setError(e.message); }
  }
  async function toggle(p) {
    try { await api.put(`/patch-management/policies/${p.id}`, { enabled: !p.enabled }); load(); } catch (e) { setError(e.message); }
  }
  async function remove(p) {
    if (!window.confirm(`Delete the policy "${p.name}"? Its results stay.`)) return;
    try { await api.del(`/patch-management/policies/${p.id}`); load(); } catch (e) { setError(e.message); }
  }
  async function showTargets(p) {
    setPreview((x) => ({ ...x, [p.id]: { busy: true } }));
    try { const d = await api.get(`/patch-management/policies/${p.id}/preview`); setPreview((x) => ({ ...x, [p.id]: d })); } catch (e) { setPreview((x) => ({ ...x, [p.id]: { errors: [{ connection: '-', error: e.message }], targets: [] } })); }
  }

  return (
    <div data-testid="policies-tab">
      <div className="page-header-row">
        <p className="muted">Policies check, and optionally install and restart, on a schedule. A policy saved by an administrator counts as the approval a manual run needs.
          {meta ? ` Times are server time (${meta.timezone}).` : ''}</p>
        {canAdmin && <button onClick={() => { setEditing('new'); setNotice(null); }}>New policy</button>}
      </div>
      {error && <p className="error">{error}</p>}
      {notice && <p className="success">{notice}</p>}
      {editing && <PolicyForm policy={editing === 'new' ? null : editing} onCancel={() => setEditing(null)} onSaved={() => { setEditing(null); load(); }} />}
      {policies && policies.length === 0 && !editing && <p className="muted">No policies yet.</p>}
      {policies?.length > 0 && (
        <table className="table">
          <thead><tr><th>Policy</th><th>When</th><th>Does</th><th>Next</th><th>Last run</th><th /></tr></thead>
          <tbody>
            {policies.map((p) => (
              <Fragment key={p.id}>
                <tr data-policy={p.name}>
                  <td><strong>{p.name}</strong>{!p.enabled && <span className="status-badge" style={{ marginLeft: 6 }}>Off</span>}</td>
                  <td>{p.schedule_text}</td>
                  <td>{ACTIONS[p.action]}{p.restart === 'if_needed' ? ' + restart' : ''}<div className="muted">{p.scope === 'all' ? `all machines${p.exclude_targets.length ? `, ${p.exclude_targets.length} excluded` : ''}` : `${p.include_targets.length} machine(s)`} · window {p.window_minutes} min · {p.parallel} at a time</div></td>
                  <td>{p.next_run_at ? fmt(p.next_run_at) : '—'}</td>
                  <td>{p.last_run ? <><span className={`status-badge ${RUN_STATUS[p.last_run.status]?.[0] || ''}`}>{RUN_STATUS[p.last_run.status]?.[1] || p.last_run.status}</span> <span className="muted">{fmt(p.last_run.started_at)}</span></> : <span className="muted">never</span>}</td>
                  <td className="actions">
                    <button className="btn-link" onClick={() => showTargets(p)}>Machines</button>
                    {canAdmin && <button className="btn-link" onClick={() => run(p)}>Run now</button>}
                    {canAdmin && <button className="btn-link" onClick={() => toggle(p)}>{p.enabled ? 'Turn off' : 'Turn on'}</button>}
                    {canAdmin && <button className="btn-link" onClick={() => { setEditing(p); setNotice(null); }}>Edit</button>}
                    {canAdmin && <button className="btn-link" onClick={() => remove(p)}>Delete</button>}
                  </td>
                </tr>
                {preview[p.id] && (
                  <tr key={`${p.id}-t`}><td colSpan={6} className="muted">
                    {preview[p.id].busy ? 'Asking the hypervisors...' : (
                      <>{preview[p.id].targets.length} machine(s) right now: {preview[p.id].targets.map((t) => t.label).join(', ') || '—'}
                        {preview[p.id].errors?.map((e) => <div key={e.connection} className="error">{e.connection}: {e.error}</div>)}</>
                    )}
                  </td></tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function PolicyForm({ policy, onCancel, onSaved }) {
  const [f, setF] = useState(() => (policy ? {
    ...blank(), ...policy, run_at: policy.run_at ? toLocalInput(new Date(policy.run_at)) : blank().run_at,
    schedule_time: policy.schedule_time || '03:00', schedule_days: policy.schedule_days || [0], schedule_dom: policy.schedule_dom || 1, cron: policy.cron || '0 3 * * 0',
  } : blank()));
  const [targets, setTargets] = useState(null); // { targets, errors } | { busy }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const set = (p) => setF((x) => ({ ...x, ...p }));
  const listKey = f.scope === 'selected' ? 'include_targets' : 'exclude_targets';

  async function loadTargets() {
    setTargets({ busy: true });
    try { setTargets(await api.get('/patch-management/policies/targets')); } catch (e) { setTargets({ targets: [], errors: [{ connection: '-', error: e.message }] }); }
  }
  useEffect(() => { loadTargets(); }, []);
  const toggleKey = (k) => set({ [listKey]: f[listKey].includes(k) ? f[listKey].filter((x) => x !== k) : [...f[listKey], k] });
  const toggleDay = (d) => set({ schedule_days: f.schedule_days.includes(d) ? f.schedule_days.filter((x) => x !== d) : [...f.schedule_days, d].sort() });

  async function save(e) {
    e.preventDefault();
    setSaving(true); setError(null);
    try {
      const body = {
        name: f.name.trim(), enabled: f.enabled, schedule_type: f.schedule_type, action: f.action, restart: f.action === 'check' ? 'none' : f.restart,
        window_minutes: Number(f.window_minutes), parallel: Number(f.parallel), scope: f.scope, include_targets: f.include_targets, exclude_targets: f.exclude_targets,
        ...(f.schedule_type === 'once' ? { run_at: new Date(f.run_at).toISOString() } : {}),
        ...(['daily', 'weekly', 'monthly'].includes(f.schedule_type) ? { schedule_time: f.schedule_time } : {}),
        ...(f.schedule_type === 'weekly' ? { schedule_days: f.schedule_days } : {}),
        ...(f.schedule_type === 'monthly' ? { schedule_dom: Number(f.schedule_dom) } : {}),
        ...(f.schedule_type === 'cron' ? { cron: f.cron } : {}),
      };
      if (policy) await api.put(`/patch-management/policies/${policy.id}`, body); else await api.post('/patch-management/policies', body);
      onSaved();
    } catch (err) { setError(err.message); } finally { setSaving(false); }
  }

  const groups = {};
  (targets?.targets || []).forEach((t) => { (groups[t.group] = groups[t.group] || []).push(t); });

  return (
    <form className="card patch-policy-form" onSubmit={save} data-testid="policy-form" autoComplete="off">
      <h3>{policy ? `Edit ${policy.name}` : 'New policy'}</h3>
      {error && <p className="error">{error}</p>}
      <div className="form-row">
        <label>Name<input value={f.name} onChange={(e) => set({ name: e.target.value })} required /></label>
        <label>When
          <select value={f.schedule_type} onChange={(e) => set({ schedule_type: e.target.value })}>
            <option value="once">Once</option><option value="daily">Every day</option><option value="weekly">Every week</option><option value="monthly">Every month</option><option value="cron">Cron expression</option>
          </select>
        </label>
        {f.schedule_type === 'once' && <label>Date and time<input type="datetime-local" value={f.run_at} onChange={(e) => set({ run_at: e.target.value })} /></label>}
        {['daily', 'weekly', 'monthly'].includes(f.schedule_type) && <label>At<input type="time" value={f.schedule_time} onChange={(e) => set({ schedule_time: e.target.value })} /></label>}
        {f.schedule_type === 'monthly' && <label>Day of the month<input type="number" min="1" max="31" value={f.schedule_dom} onChange={(e) => set({ schedule_dom: e.target.value })} /></label>}
        {f.schedule_type === 'cron' && <label>Cron (minute hour day month weekday)<input value={f.cron} onChange={(e) => set({ cron: e.target.value })} /></label>}
      </div>
      {f.schedule_type === 'weekly' && (
        <div className="form-row patch-policy-days">
          {DAYS.map((d, i) => <label key={d} className="patch-restart-force"><input type="checkbox" checked={f.schedule_days.includes(i)} onChange={() => toggleDay(i)} /> {d}</label>)}
        </div>
      )}
      <div className="form-row">
        <label>What to do
          <select value={f.action} onChange={(e) => set({ action: e.target.value, ...(e.target.value === 'check' ? { restart: 'none' } : {}) })}>
            {Object.entries(ACTIONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="patch-restart-force"><input type="checkbox" disabled={f.action === 'check'} checked={f.restart === 'if_needed'} onChange={(e) => set({ restart: e.target.checked ? 'if_needed' : 'none' })} /> Restart machines that need it</label>
        <label>Window (minutes)<input type="number" min="15" max="720" value={f.window_minutes} onChange={(e) => set({ window_minutes: e.target.value })} /></label>
        <label>Machines at a time<input type="number" min="1" max="5" value={f.parallel} onChange={(e) => set({ parallel: e.target.value })} /></label>
      </div>
      {f.action === 'security' && <p className="muted">"Security updates only" works for Debian/Ubuntu and Windows. Other systems are skipped (and reported), never patched with everything.</p>}
      <p className="muted">A machine whose turn comes after the window has closed is skipped. Install and restart need the machines' credentials to be saved.</p>
      <div className="form-row">
        <label className="patch-restart-force"><input type="radio" checked={f.scope === 'all'} onChange={() => set({ scope: 'all' })} /> All machines, except the ones I tick</label>
        <label className="patch-restart-force"><input type="radio" checked={f.scope === 'selected'} onChange={() => set({ scope: 'selected' })} /> Only the machines I tick</label>
      </div>
      <div className="patch-policy-targets" data-testid="policy-targets">
        {targets?.busy && <p className="muted">Loading machines...</p>}
        {targets?.errors?.map((e) => <p key={e.connection} className="error">{e.connection}: {e.error}</p>)}
        {Object.entries(groups).map(([g, list]) => (
          <div key={g}>
            <strong className="muted">{g}</strong>
            <div className="patch-policy-target-list">
              {list.map((t) => <label key={t.key} className="patch-restart-force"><input type="checkbox" checked={f[listKey].includes(t.key)} onChange={() => toggleKey(t.key)} /> {t.label}</label>)}
            </div>
          </div>
        ))}
      </div>
      <div className="patch-restart-actions">
        <button type="submit" disabled={saving}>{saving ? 'Saving...' : policy ? 'Save' : 'Create policy'}</button>
        <button type="button" className="btn-link" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

export function ResultsTab() {
  const [runs, setRuns] = useState(null);
  const [open, setOpen] = useState(null); // { run, items }
  const [error, setError] = useState(null);

  const load = () => api.get('/patch-management/policies/runs?limit=50').then((d) => setRuns(d.runs)).catch((e) => setError(e.message));
  useEffect(() => { load(); }, []);
  useEffect(() => {
    if (!runs?.some((r) => r.status === 'running')) return undefined;
    const t = setInterval(() => { load(); if (open) show(open.run.id); }, 5000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs, open]);
  useSocket({ 'patch:complete': () => load() });

  async function show(id) {
    try { setOpen(await api.get(`/patch-management/policies/runs/${id}`)); } catch (e) { setError(e.message); }
  }

  return (
    <div data-testid="results-tab">
      {error && <p className="error">{error}</p>}
      {runs && runs.length === 0 && <p className="muted">No policy has run yet.</p>}
      {runs?.length > 0 && (
        <table className="table">
          <thead><tr><th>Started</th><th>Policy</th><th>Status</th><th>Result</th><th /></tr></thead>
          <tbody>
            {runs.map((r) => (
              <tr key={r.id}>
                <td>{fmt(r.started_at)}</td>
                <td>{r.policy_name} <span className="muted">{r.trigger === 'manual' ? `(by ${r.started_by || 'an administrator'})` : ''}</span></td>
                <td><span className={`status-badge ${RUN_STATUS[r.status]?.[0] || ''}`}>{RUN_STATUS[r.status]?.[1] || r.status}</span></td>
                <td className="muted">{summaryText(r.summary) || r.note || ''}</td>
                <td className="actions"><button className="btn-link" onClick={() => (open?.run.id === r.id ? setOpen(null) : show(r.id))}>{open?.run.id === r.id ? 'Hide' : 'Details'}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {open && (
        <section className="card" data-testid="run-details">
          <h3>{open.run.policy_name} — {fmt(open.run.started_at)}</h3>
          {open.run.note && <p className="muted">{open.run.note}</p>}
          <table className="table">
            <thead><tr><th>Machine</th><th>Outcome</th><th>Details</th></tr></thead>
            <tbody>
              {open.items.map((i) => (
                <tr key={i.id}>
                  <td>{i.target_label}</td>
                  <td><span className={`status-badge ${OUTCOME[i.outcome]?.[0] || ''}`}>{OUTCOME[i.outcome]?.[1] || i.outcome}</span></td>
                  <td className="muted">{i.note || ''}</td>
                </tr>
              ))}
              {open.items.length === 0 && <tr><td colSpan={3} className="muted">{open.run.status === 'running' ? 'Working on it...' : 'No machines.'}</td></tr>}
            </tbody>
          </table>
        </section>
      )}
    </div>
  );
}
