import { useEffect, useRef, useState, Fragment } from 'react';
import { ChevronRight, RefreshCw, Play, Check, X, Server } from 'lucide-react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';
import { useSocket } from '../hooks/useSocket';
import { PoliciesTab, ResultsTab } from './PatchPolicies';

const HYPERVISOR_TYPE_LABELS = { proxmox: 'Proxmox VE', hyperv: 'Hyper-V', esxi: 'VMware ESXi' };
const OS_LABELS = { debian: 'Debian / Ubuntu', rhel: 'RHEL / Fedora', alpine: 'Alpine Linux', windows: 'Windows' };

export default function PatchManagementPage() {
  const { user } = useAuth();
  const canRun = ['superadmin', 'admin', 'operator'].includes(user?.role);
  const canApprove = ['superadmin', 'admin'].includes(user?.role);

  const [tab, setTab] = useState('machines'); // machines | policies | results
  const [overview, setOverview] = useState(null);
  const [machines, setMachines] = useState([]);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);
  const [activeRun, setActiveRun] = useState(null);
  const [bulk, setBulk] = useState(null); // { batchId, completed, total }

  async function load() {
    setLoading(true);
    setError(null);
    try {
      const d = await api.get('/patch-management/overview');
      setOverview(d.connections);
      setMachines(d.machines || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  useSocket({
    'patch:bulk-progress': (data) => {
      setBulk({ batchId: data.batchId, completed: data.completed, total: data.total });
    },
    'patch:bulk-complete': () => {
      setTimeout(() => setBulk(null), 1500);
      load();
    },
  });

  async function checkGuest(connectionId, node, guest) {
    setError(null);
    try {
      const d = await api.post(`/patch-management/connections/${connectionId}/${node}/${guest.type}/${guest.vmid}/dry-run`, { name: guest.name, ip: guest.ip, os: guest.os });
      setActiveRun(d.run);
      load();
    } catch (err) {
      setError(err.message);
    }
  }

  async function checkAll(guestList) {
    if (guestList.length === 0) return;
    setError(null);
    try {
      await api.post('/patch-management/bulk-dry-run', { guests: guestList });
      setBulk({ batchId: 'starting', completed: 0, total: guestList.length });
    } catch (err) {
      setError(err.message);
    }
  }

  async function checkMachine(machine) {
    setError(null);
    try {
      const d = await api.post(`/patch-management/machines/${machine.id}/dry-run`, {});
      setActiveRun(d.run);
      load();
    } catch (err) {
      setError(err.body?.hint ? `${err.message} — ${err.body.hint}` : err.message);
    }
  }

  function openLastRun(run) {
    api.get(`/patch-management/runs/${run.id}`).then((d) => setActiveRun(d.run));
  }

  return (
    <div className="page">
      <div className="page-header-row">
        <div>
          <h1>Patch Management</h1>
          <p className="muted">{tab === 'machines' ? 'Grouped by hypervisor, node, and OS. Status shown is the last known check — use "Check" to refresh it.' : tab === 'policies' ? 'Scheduled checks, installs and restarts.' : 'What each policy run did, machine by machine.'}</p>
        </div>
        <button onClick={load} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'spin' : ''} /> Refresh
        </button>
      </div>

      <div className="patch-tabs" role="tablist">
        {[['machines', 'Machines'], ['policies', 'Policies'], ['results', 'Results']].map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} className={`patch-tab${tab === k ? ' active' : ''}`} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === 'policies' && <PoliciesTab canAdmin={canApprove} />}
      {tab === 'results' && <ResultsTab />}

      {tab === 'machines' && error && <p className="error">{error}</p>}
      {tab === 'machines' && bulk && (
        <p className="muted patch-bulk-progress">
          Checking guests... {bulk.completed}/{bulk.total}
        </p>
      )}

      {tab === 'machines' && loading && !overview && <p className="muted">Loading...</p>}

      {tab === 'machines' && overview?.length === 0 && machines.length === 0 && <p className="muted">No hypervisor connections yet — add one under Hypervisors first, or add a standalone computer below.</p>}

      {tab === 'machines' && overview?.map((conn) => (
        <ConnectionSection
          key={conn.connectionId}
          conn={conn}
          canRun={canRun}
          canApprove={canApprove}
          onCheckGuest={checkGuest}
          onCheckAll={checkAll}
          onOpenRun={openLastRun}
        />
      ))}

      {tab === 'machines' && overview && (
        <MachinesSection machines={machines} canRun={canRun} canApprove={canApprove} onCheck={checkMachine} onOpenRun={openLastRun} onChanged={load} />
      )}

      {tab === 'machines' && activeRun && (
        <ActiveRunPanel
          run={activeRun}
          canApprove={canApprove}
          onClose={() => {
            setActiveRun(null);
            load();
          }}
        />
      )}
    </div>
  );
}

function ConnectionSection({ conn, canRun, canApprove, onCheckGuest, onCheckAll, onOpenRun }) {
  const [open, setOpen] = useState(true);

  if (conn.error) {
    return (
      <section className="card">
        <button className="hv-node-header hv-node-header-clickable" onClick={() => setOpen(!open)}>
          <ChevronRight size={16} className={`hv-node-chevron${open ? ' open' : ''}`} />
          <strong>{conn.connectionName}</strong>
          <span className={`hv-type-connection-badge hv-type-connection-${conn.connectionType}`}>{HYPERVISOR_TYPE_LABELS[conn.connectionType] || conn.connectionType}</span>
        </button>
        {open && <p className="error">{conn.error}</p>}
      </section>
    );
  }

  return (
    <section className="card">
      <button className="hv-node-header hv-node-header-clickable" onClick={() => setOpen(!open)}>
        <ChevronRight size={16} className={`hv-node-chevron${open ? ' open' : ''}`} />
        <strong>{conn.connectionName}</strong>
        <span className={`hv-type-connection-badge hv-type-connection-${conn.connectionType}`}>{HYPERVISOR_TYPE_LABELS[conn.connectionType] || conn.connectionType}</span>
      </button>

      {open && !conn.supported && (
        <p className="muted patch-unsupported-note">
          Patch checking isn't implemented yet for {HYPERVISOR_TYPE_LABELS[conn.connectionType] || conn.connectionType} —
          {' '}{conn.nodes.reduce((sum, n) => sum + (n.guestCount || 0), 0)} guest(s) on this connection.
        </p>
      )}

      {open && conn.supported && conn.nodes.map((node) => (
        <NodeSection
          key={node.node}
          conn={conn}
          node={node}
          canRun={canRun}
          canApprove={canApprove}
          onCheckGuest={onCheckGuest}
          onCheckAll={onCheckAll}
          onOpenRun={onOpenRun}
        />
      ))}
    </section>
  );
}

function NodeSection({ conn, node, canRun, onCheckGuest, onCheckAll, onOpenRun }) {
  const [open, setOpen] = useState(true);

  if (!node.online) {
    return (
      <div className="hv-node-block">
        <div className="hv-node-header">
          <Server size={14} /> <strong>{node.node}</strong> <span className="muted">offline</span>
        </div>
      </div>
    );
  }

  // Group this node's guests by last-known OS family.
  const groups = {};
  for (const g of node.guests) {
    const key = g.lastRun?.os_family || 'unchecked';
    groups[key] = groups[key] || [];
    groups[key].push(g);
  }
  const groupKeys = Object.keys(groups).sort((a, b) => (a === 'unchecked' ? 1 : b === 'unchecked' ? -1 : a.localeCompare(b)));

  const allGuestsForBulk = node.guests.map((g) => ({ connectionId: conn.connectionId, node: node.node, type: g.type, vmid: g.vmid, name: g.name, ip: g.ip, os: g.os }));

  return (
    <div className="hv-node-block">
      <button className="hv-node-header hv-node-header-clickable" onClick={() => setOpen(!open)}>
        <ChevronRight size={15} className={`hv-node-chevron${open ? ' open' : ''}`} />
        <Server size={14} />
        <strong>{node.node}</strong>
        <span className="muted hv-node-stats">{node.guests.length} guest(s)</span>
        {canRun && node.guests.length > 0 && (
          <button
            className="btn-link patch-checkall-link"
            onClick={(e) => {
              e.stopPropagation();
              onCheckAll(allGuestsForBulk);
            }}
          >
            Check all on this node
          </button>
        )}
      </button>

      {open && groupKeys.map((osKey) => (
        <OsGroup
          key={osKey}
          osKey={osKey}
          guests={groups[osKey]}
          conn={conn}
          node={node}
          canRun={canRun}
          onCheckGuest={onCheckGuest}
          onCheckAll={onCheckAll}
          onOpenRun={onOpenRun}
        />
      ))}
    </div>
  );
}

/** Standalone computers: machines that are not guests of a hypervisor, reached directly over WinRM. */
function MachinesSection({ machines, canRun, canApprove, onCheck, onOpenRun, onChanged }) {
  const [editing, setEditing] = useState(null); // null | 'new' | machine id
  const [tests, setTests] = useState({});       // machine id -> result of "Test connection"
  const [open, setOpen] = useState(true);

  async function test(m) {
    setTests((t) => ({ ...t, [m.id]: { busy: true } }));
    try {
      const r = await api.post(`/patch-management/machines/${m.id}/test`, {});
      setTests((t) => ({ ...t, [m.id]: r }));
    } catch (e) {
      setTests((t) => ({ ...t, [m.id]: { ok: false, error: e.message } }));
    }
  }

  return (
    <section className="card" data-testid="machines-section">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <button className="hv-node-header hv-node-header-clickable" style={{ flex: 1 }} onClick={() => setOpen(!open)}>
          <ChevronRight size={16} className={`hv-node-chevron${open ? ' open' : ''}`} />
          <strong>Standalone computers</strong>
          <span className="muted">{machines.length} computer(s) · Windows over WinRM</span>
        </button>
        {canApprove && <button className="btn-link" onClick={() => { setOpen(true); setEditing('new'); }}>Add computer</button>}
      </div>
      {open && (
        <>
          {machines.length === 0 && editing !== 'new' && <p className="muted">No standalone computers yet. Add a Windows server or workstation to check and install its updates from here.</p>}
          {editing === 'new' && <MachineForm onDone={() => { setEditing(null); onChanged(); }} onCancel={() => setEditing(null)} />}
          {machines.length > 0 && (
            <table className="table">
              <tbody>
                {machines.map((m) => (
                  <Fragment key={m.id}>
                    <tr>
                      <td>
                        <span className="hv-type-badge hv-type-vm">{m.kind === 'server' ? 'Server' : 'PC'}</span> {m.name}{' '}
                        <span className="muted">{m.host}:{m.port}{m.use_https ? ' · HTTPS' : ''}</span>
                      </td>
                      <td><GuestStatusBadge lastRun={m.lastRun} /></td>
                      <td className="actions">
                        {m.lastRun && <button className="btn-link" onClick={() => onOpenRun(m.lastRun)}>View</button>}
                        {canApprove && <button className="btn-link" onClick={() => test(m)} disabled={tests[m.id]?.busy}>{tests[m.id]?.busy ? 'Testing...' : 'Test connection'}</button>}
                        {canApprove && <button className="btn-link" onClick={() => setEditing(editing === m.id ? null : m.id)}>{editing === m.id ? 'Cancel' : 'Edit'}</button>}
                        {canRun && <button className="icon-btn" title="Check for updates" onClick={() => onCheck(m)}><Play size={13} /></button>}
                      </td>
                    </tr>
                    {tests[m.id] && !tests[m.id].busy && (
                      <tr><td colSpan={3}><MachineTestResult r={tests[m.id]} /></td></tr>
                    )}
                    {editing === m.id && (
                      <tr><td colSpan={3}><MachineForm machine={m} onDone={() => { setEditing(null); setTests((t) => { const n = { ...t }; delete n[m.id]; return n; }); onChanged(); }} onCancel={() => setEditing(null)} /></td></tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </>
      )}
    </section>
  );
}

function MachineTestResult({ r }) {
  if (r.ok) {
    return (
      <div className="patch-machine-test patch-machine-test-ok" data-testid="machine-test-result">
        <strong>Connected</strong> to {r.computer} — {r.os} ({r.version}); Windows Update service: {r.updateService}. <span className="muted">{r.ms} ms</span>
        {r.warnings?.map((w) => <p key={w} className="error">{w}</p>)}
      </div>
    );
  }
  return (
    <div className="patch-machine-test patch-machine-test-bad" data-testid="machine-test-result">
      <strong>Could not connect:</strong> {r.error}
      {r.hint && <p>{r.hint}</p>}
    </div>
  );
}

function MachineForm({ machine, onDone, onCancel }) {
  const isNew = !machine;
  const [f, setF] = useState(() => ({
    name: machine?.name || '', host: machine?.host || '', kind: machine?.kind || 'server', username: machine?.username || '', password: '',
    use_https: !!machine?.use_https, port: machine?.port || 5985, force_close: machine ? !!machine.force_close : true, notes: machine?.notes || '',
  }));
  const [forceTouched, setForceTouched] = useState(!!machine);
  const [portTouched, setPortTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [help, setHelp] = useState(null);
  const [showHelp, setShowHelp] = useState(false);
  const set = (patch) => setF((x) => ({ ...x, ...patch }));

  function setKind(kind) { set({ kind, ...(forceTouched ? {} : { force_close: kind === 'server' }) }); }
  function setHttps(on) { set({ use_https: on, ...(portTouched ? {} : { port: on ? 5986 : 5985 }) }); }
  useEffect(() => {
    if (showHelp && !help) api.get('/patch-management/machines/setup-help').then(setHelp).catch(() => {});
  }, [showHelp, help]);

  async function save(e) {
    e.preventDefault();
    setSaving(true); setError(null);
    try {
      const body = { ...f, port: Number(f.port), name: f.name.trim(), host: f.host.trim(), username: f.username.trim() };
      if (!isNew && !body.password) delete body.password;
      if (isNew) await api.post('/patch-management/machines', body);
      else await api.put(`/patch-management/machines/${machine.id}`, body);
      onDone();
    } catch (err) { setError(err.message); } finally { setSaving(false); }
  }
  async function remove() {
    if (!window.confirm(`Delete ${machine.name}? Its patch history is deleted with it.`)) return;
    try { await api.del(`/patch-management/machines/${machine.id}`); onDone(); } catch (err) { setError(err.message); }
  }

  return (
    <form className="patch-cred-form patch-machine-form" onSubmit={save} autoComplete="off" data-testid="machine-form">
      {error && <p className="error">{error}</p>}
      <div className="form-row">
        <label>Name<input value={f.name} onChange={(e) => set({ name: e.target.value })} required /></label>
        <label>Host or IP<input value={f.host} onChange={(e) => set({ host: e.target.value })} required placeholder="pc-reception or 192.168.0.50" /></label>
        <label>Type
          <select value={f.kind} onChange={(e) => setKind(e.target.value)}>
            <option value="server">Server</option>
            <option value="workstation">Workstation</option>
          </select>
        </label>
      </div>
      <div className="form-row">
        <label>Username<input value={f.username} onChange={(e) => set({ username: e.target.value })} required autoComplete="off" name="machine_user" /></label>
        <label>Password<input type="password" value={f.password} onChange={(e) => set({ password: e.target.value })} required={isNew} placeholder={isNew ? '' : 'unchanged'} autoComplete="new-password" name="machine_pass" /></label>
        <label>Port<input value={f.port} onChange={(e) => { setPortTouched(true); set({ port: e.target.value }); }} /></label>
      </div>
      <div className="form-row">
        <label className="patch-restart-force"><input type="checkbox" checked={f.use_https} onChange={(e) => setHttps(e.target.checked)} /> Use HTTPS (port 5986)</label>
        <label className="patch-restart-force"><input type="checkbox" checked={f.force_close} onChange={(e) => { setForceTouched(true); set({ force_close: e.target.checked }); }} /> Close applications that block a restart (/f)</label>
      </div>
      <p className="muted">Servers default to closing applications on restart, workstations do not. HTTPS encrypts the login; the machine's certificate is not verified.</p>
      <div className="form-row">
        <label style={{ flex: 1 }}>Notes<input value={f.notes} onChange={(e) => set({ notes: e.target.value })} /></label>
      </div>
      <div className="patch-restart-actions">
        <button type="submit" disabled={saving}>{saving ? 'Saving...' : isNew ? 'Add computer' : 'Save'}</button>
        <button type="button" className="btn-link" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn-link" onClick={() => setShowHelp(!showHelp)}>{showHelp ? 'Hide' : 'How to prepare the computer'}</button>
        {!isNew && <button type="button" className="btn-link" onClick={remove}>Delete</button>}
      </div>
      {showHelp && (
        <div className="patch-machine-help" data-testid="machine-help">
          <p className="muted">Run in PowerShell <strong>as administrator</strong> on the computer. The account InfraLoom uses must be an administrator there.</p>
          <strong>{f.use_https ? 'HTTPS (port 5986)' : 'HTTP (port 5985)'}</strong>
          <pre>{help ? (f.use_https ? help.https : help.http) : 'Loading...'}</pre>
        </div>
      )}
    </form>
  );
}

function OsGroup({ osKey, guests, conn, node, canRun, onCheckGuest, onCheckAll, onOpenRun }) {
  const label = osKey === 'unchecked' ? 'Not yet checked' : OS_LABELS[osKey] || osKey;
  const guestList = guests.map((g) => ({ connectionId: conn.connectionId, node: node.node, type: g.type, vmid: g.vmid, name: g.name, ip: g.ip, os: g.os }));
  const [credGuest, setCredGuest] = useState(null);

  return (
    <div className="patch-os-group">
      <div className="patch-os-group-header">
        <span className="muted">{label}</span>
        {canRun && osKey !== 'unchecked' && (
          <button className="btn-link" onClick={() => onCheckAll(guestList)}>Check all</button>
        )}
      </div>
      <table className="table">
        <tbody>
          {guests.map((g) => (
            <Fragment key={`${g.type}-${g.vmid}`}>
              <tr>
                <td>
                  <span className={`hv-type-badge hv-type-${g.type}`}>{g.type === 'lxc' ? 'LXC' : 'VM'}</span>{' '}
                  {g.name} <span className="muted">#{g.vmid}</span>
                </td>
                <td><GuestStatusBadge lastRun={g.lastRun} /></td>
                <td className="actions">
                  {g.lastRun ? (
                    <button className="btn-link" onClick={() => onOpenRun(g.lastRun)}>View</button>
                  ) : null}
                  {canRun && (g.type === 'vm' || g.type === 'qemu') && (
                    <button className="btn-link" onClick={() => setCredGuest(credGuest === g.vmid ? null : g.vmid)}>
                      {credGuest === g.vmid ? 'Cancel' : 'Credentials'}
                    </button>
                  )}
                  {canRun && (
                    <button className="icon-btn" title="Check for updates" onClick={() => onCheckGuest(conn.connectionId, node.node, g)}>
                      <Play size={13} />
                    </button>
                  )}
                </td>
              </tr>
              {credGuest === g.vmid && (
                <tr>
                  <td colSpan={3}>
                    <GuestCredentialsForm connectionId={conn.connectionId} guest={g} onSaved={() => setCredGuest(null)} />
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function GuestCredentialsForm({ connectionId, guest, onSaved }) {
  const knownOs = (guest.os || '').toLowerCase();
  const osKnown = knownOs.length > 0;
  const [credType, setCredType] = useState(knownOs.includes('windows') ? 'winrm' : 'ssh');
  const isWindows = credType === 'winrm';
  const [form, setForm] = useState({ host: guest.ip || '', username: '', password: '', port: isWindows ? 5985 : 22, use_https: false });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [pushingKey, setPushingKey] = useState(false);
  const [pushMessage, setPushMessage] = useState(null);

  useEffect(() => {
    const path = isWindows
      ? `/hypervisors/connections/${connectionId}/vms/${guest.vmid}/winrm-credentials`
      : `/hypervisors/connections/${connectionId}/vms/${guest.vmid}/ssh-credentials`;
    api.get(path).then((d) => {
      if (d.saved) setForm((f) => ({ ...f, host: d.host || f.host, username: d.username || '', port: d.port || (isWindows ? 5985 : 22), use_https: !!d.use_https }));
      else setForm((f) => ({ ...f, port: isWindows ? 5985 : 22, use_https: false }));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [credType]);

  async function save(e) {
    e.preventDefault();
    setSaving(true);
    setError(null);
    try {
      const path = isWindows
        ? `/hypervisors/connections/${connectionId}/vms/${guest.vmid}/winrm-credentials`
        : `/hypervisors/connections/${connectionId}/vms/${guest.vmid}/ssh-credentials`;
      await api.put(path, isWindows ? { ...form, use_https: !!form.use_https } : { ...form, use_https: undefined });
      onSaved();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  async function pushKey() {
    setPushingKey(true);
    setError(null);
    setPushMessage(null);
    try {
      await api.post(`/hypervisors/connections/${connectionId}/vms/${guest.vmid}/ssh-credentials/push-key`);
      setPushMessage('Key installed — this guest now uses it instead of the saved password.');
    } catch (err) {
      setError(err.message);
    } finally {
      setPushingKey(false);
    }
  }

  return (
    <div className="patch-cred-form">
      <p className="muted">
        {isWindows ? 'WinRM' : 'SSH'} credentials for connecting directly to this guest — needed for Hyper-V VMs
        always, and for Windows VMs on Proxmox (Windows Update behaves more reliably run as a real admin account
        than via the guest agent's SYSTEM context).
      </p>
      {!osKnown && (
        <div className="form-row patch-cred-type-toggle">
          <label>
            <input type="radio" checked={!isWindows} onChange={() => setCredType('ssh')} /> Linux (SSH)
          </label>
          <label>
            <input type="radio" checked={isWindows} onChange={() => setCredType('winrm')} /> Windows (WinRM)
          </label>
        </div>
      )}
      <form onSubmit={save} autoComplete="off">
        {error && <p className="error">{error}</p>}
        <div className="form-row">
          <label>
            {isWindows ? 'WinRM host' : 'SSH host'}
            <input value={form.host} onChange={(e) => setForm({ ...form, host: e.target.value })} placeholder={guest.ip || 'Guest IP'} />
          </label>
          <label>
            Username
            <input value={form.username} onChange={(e) => setForm({ ...form, username: e.target.value })} autoComplete="off" name={`guest_cred_user_${guest.vmid}`} />
          </label>
          <label>
            Password
            <input type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} autoComplete="new-password" name={`guest_cred_pass_${guest.vmid}`} placeholder="unchanged" />
          </label>
          <label>
            Port
            <input value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} />
          </label>
          {isWindows && (
            <label className="patch-restart-force"><input type="checkbox" checked={!!form.use_https} onChange={(e) => setForm({ ...form, use_https: e.target.checked, port: e.target.checked && String(form.port) === '5985' ? 5986 : !e.target.checked && String(form.port) === '5986' ? 5985 : form.port })} /> HTTPS</label>
          )}
          <button type="submit" disabled={saving}>{saving ? 'Saving...' : 'Save'}</button>
          {!isWindows && form.password && (
            <button type="button" onClick={pushKey} disabled={pushingKey}>
              {pushingKey ? 'Installing...' : 'Install management key'}
            </button>
          )}
        </div>
        {pushMessage && <p className="success">{pushMessage}</p>}
      </form>
    </div>
  );
}

function GuestStatusBadge({ lastRun }) {
  if (!lastRun) return <span className="status-badge">Not checked</span>;
  const map = {
    up_to_date: ['status-up', 'Up to date'],
    awaiting_approval: ['status-degraded', `${lastRun.packages} update(s) pending`],
    running: ['status-degraded', 'Checking/applying...'],
    completed: ['status-up', `Patched (${lastRun.installed != null && lastRun.installed < lastRun.packages ? `${lastRun.installed} of ${lastRun.packages}` : lastRun.packages})`],
    failed: ['status-down', 'Failed'],
    cancelled: ['', 'Cancelled'],
  };
  const [cls, label] = map[lastRun.status] || ['', lastRun.status];
  return (
    <>
      <span className={`status-badge ${cls}`}>{label}</span>
      {['scheduled', 'running', 'waiting'].includes(lastRun.restart_state) && (
        <span className="status-badge status-degraded" style={{ marginLeft: 6 }}>
          {lastRun.restart_state === 'scheduled' ? `Restart ${fmtWhen(lastRun.restart_at)}` : 'Restarting...'}
        </span>
      )}
      {lastRun.reboot_required === true && lastRun.status !== 'running' && !['scheduled', 'running', 'waiting'].includes(lastRun.restart_state) && (
        <span className="status-badge status-degraded" style={{ marginLeft: 6 }} title="The machine has to be restarted to finish applying updates">Restart required</span>
      )}
    </>
  );
}

function ActiveRunPanel({ run: initialRun, canApprove, onClose }) {
  const [run, setRun] = useState(initialRun);
  const [output, setOutput] = useState(run.apply_output || '');
  const [approving, setApproving] = useState(false);
  const [error, setError] = useState(null);
  const [pauseUpdaters, setPauseUpdaters] = useState(true);
  const [picked, setPicked] = useState(() => new Set(pickableIds(initialRun)));
  const outputRef = useRef(null);

  useEffect(() => {
    setRun(initialRun);
    setOutput(initialRun.apply_output || '');
    setPicked(new Set(pickableIds(initialRun)));
  }, [initialRun]);

  useSocket({
    'patch:started': (data) => {
      if (data.runId === run.id) setRun((r) => ({ ...r, status: 'running' }));
    },
    'patch:output': (data) => {
      if (data.runId === run.id) {
        setOutput((prev) => prev + data.chunk);
        setTimeout(() => outputRef.current?.scrollTo(0, outputRef.current.scrollHeight), 0);
      }
    },
    'patch:complete': (data) => {
      if (data.runId !== run.id) return;
      setRun((r) => ({ ...r, status: data.status }));
      api.get(`/patch-management/runs/${run.id}`).then((d) => setRun(d.run)).catch(() => {});
    },
  });

  useEffect(() => {
    if (run.status !== 'running') return;
    const interval = setInterval(async () => {
      try {
        const d = await api.get(`/patch-management/runs/${run.id}`);
        setRun((r) => ({ ...r, status: d.run.status }));
        if (d.run.apply_output && d.run.apply_output.length > output.length) {
          setOutput(d.run.apply_output);
          setTimeout(() => outputRef.current?.scrollTo(0, outputRef.current.scrollHeight), 0);
        }
      } catch {
        // transient — next tick retries
      }
    }, 4000);
    return () => clearInterval(interval);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run.status, run.id]);

  async function approve() {
    setApproving(true);
    setError(null);
    try {
      const ids = pickableIds(run);
      // Everything chosen (or the check has no ids to choose by) = no list: the server then installs what was pending.
      const subset = ids.length > 0 && picked.size < ids.length ? { selected: ids.filter((id) => picked.has(id)) } : {};
      await api.post(`/patch-management/runs/${run.id}/approve`, { pauseUpdaters: pauseUpdaters && (run.blockers?.updaters?.length || 0) > 0, ...subset });
      setRun((r) => ({ ...r, status: 'running' }));
    } catch (err) {
      setError(err.message);
    } finally {
      setApproving(false);
    }
  }

  async function cancel() {
    try {
      await api.post(`/patch-management/runs/${run.id}/cancel`);
      onClose();
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <section className="card patch-active-panel">
      <div className="page-header-row">
        <h2>
          {run.vm_name || `#${run.vmid}`} — <GuestStatusBadge lastRun={{ status: run.status, packages: run.packages_affected?.length || 0, installed: run.selected_packages?.length ?? null, reboot_required: run.reboot_required }} />
        </h2>
        <button className="icon-btn" onClick={onClose}><X size={16} /></button>
      </div>
      {error && <p className="error">{error}</p>}
      <p className="muted">OS family: {run.os_family} · {run.packages_affected?.length || 0} package(s) would be updated</p>

      {(run.status === 'awaiting_approval' || run.status === 'up_to_date') && (
        <>
          {run.packages_affected?.length > 0 ? (
            <PackagePicker run={run} picked={picked} setPicked={setPicked} editable={canApprove && run.status === 'awaiting_approval'} />
          ) : (
            <p className="success">No packages need updating — system is up to date.</p>
          )}
          {run.status === 'awaiting_approval' && run.packages_affected?.length > 0 && (run.blockers?.locks?.length > 0 || run.blockers?.updaters?.length > 0) && (
            <div className="patch-blockers">
              {run.blockers.locks.length > 0 && (
                <p>
                  <strong>{run.blockers.locks.map((l) => `${l.name} (PID ${l.pid})`).join(', ')}</strong> is using the package manager right now. InfraLoom
                  waits for it to finish (up to 10 minutes) before updating, and never stops it — killing apt or dpkg mid-write corrupts the package database.
                </p>
              )}
              {run.blockers.updaters.length > 0 && (
                <label className="checkbox-row">
                  <input type="checkbox" checked={pauseUpdaters} onChange={(e) => setPauseUpdaters(e.target.checked)} />
                  <span>
                    Pause the automatic updaters during this update ({run.blockers.updaters.map((u) => u.replace(/\.(service|timer)$/, '')).join(', ')}) so they cannot
                    start in the middle of it. They are started again afterwards, even if the update fails.
                  </span>
                </label>
              )}
            </div>
          )}
          {canApprove && run.status === 'awaiting_approval' && run.packages_affected?.length > 0 && (
            <div className="form-row">
              <button onClick={approve} disabled={approving || (pickableIds(run).length > 0 && picked.size === 0)}>
                <Check size={14} /> {approving ? 'Starting...' : pickableIds(run).length > 0 && picked.size < pickableIds(run).length ? `Approve & apply ${picked.size} of ${pickableIds(run).length}` : 'Approve & apply'}
              </button>
              <button onClick={cancel}>Cancel</button>
            </div>
          )}
        </>
      )}

      {run.status === 'failed' && run.error && !run.failure_reason && <p className="error">{run.error}</p>}
      {run.status === 'failed' && run.failure_reason && (
        <div className="patch-diagnosis">
          <strong>{run.failure_reason.title}</strong>
          {run.failure_reason.detail && <span className="muted"> — {run.failure_reason.detail}</span>}
          <p>{run.failure_reason.hint}</p>
        </div>
      )}
      {run.status === 'completed' && run.selected_packages && run.selected_packages.length < (run.packages_affected?.length || 0) && (
        <p className="muted">
          Installed {run.selected_packages.length} of the {run.packages_affected.length} updates that were pending. The others were left alone — run "Check for updates" again to see what is still open.
        </p>
      )}
      <RestartPanel run={run} canApprove={canApprove} onChanged={(r) => setRun(r)} />
      {run.paused_units?.length > 0 && run.status !== 'running' && (
        <p className="muted">Paused during this run and started again afterwards: {run.paused_units.join(', ')}.</p>
      )}

      {(run.status === 'running' || ((run.status === 'completed' || run.status === 'failed') && output)) && (
        <div ref={outputRef} className="patch-output-console">
          <pre>{output || 'Waiting for output...'}</pre>
        </div>
      )}
    </section>
  );
}

const fmtWhen = (iso) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }) : '');
const pad = (n) => String(n).padStart(2, '0');
const toLocalInput = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
/** The next midnight (00:00) in the browser's time zone. */
function nextMidnight() { const d = new Date(); d.setHours(24, 0, 0, 0); return d; }

/** Restart after patching: now, tonight at midnight or at a chosen time, then what became of it. */
function RestartPanel({ run, canApprove, onChanged }) {
  const [force, setForce] = useState(true);
  const [custom, setCustom] = useState(() => toLocalInput(nextMidnight()));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const isWindows = run.os_family === 'windows';
  const state = run.restart_state;
  const live = ['scheduled', 'running', 'waiting'].includes(state);

  useEffect(() => {
    if (!isWindows) return;
    const get = run.machine_id
      ? api.get('/patch-management/machines').then((d) => !!d.machines.find((m) => m.id === run.machine_id)?.force_close)
      : api.get(`/patch-management/guest-settings/${run.connection_id}/${run.vmid}`).then((d) => !!d.force_close);
    get.then(setForce).catch(() => {});
  }, [isWindows, run.connection_id, run.machine_id, run.vmid]);

  const refresh = () => api.get(`/patch-management/runs/${run.id}`).then((d) => onChanged(d.run)).catch(() => {});
  useSocket({ 'patch:restart': (d) => { if (d.runId === run.id) refresh(); } });
  useEffect(() => {
    if (!live) return undefined;
    const t = setInterval(refresh, 8000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live, run.id]);

  if (!['completed', 'up_to_date'].includes(run.status)) return null;
  if (!state && run.reboot_required === false) return null;
  if (!state && run.reboot_required == null && run.status === 'up_to_date') return null;

  async function plan(when, at) {
    setBusy(true); setError(null);
    try {
      const d = await api.post(`/patch-management/runs/${run.id}/restart`, { when, ...(at ? { at: at.toISOString() } : {}), ...(isWindows ? { force } : {}) });
      onChanged(d.run);
    } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  async function cancel() {
    setBusy(true); setError(null);
    try { await api.post(`/patch-management/runs/${run.id}/restart/cancel`, {}); await refresh(); } catch (e) { setError(e.message); } finally { setBusy(false); }
  }
  async function remember() {
    try {
      if (run.machine_id) await api.put(`/patch-management/machines/${run.machine_id}`, { force_close: force });
      else await api.put(`/patch-management/guest-settings/${run.connection_id}/${run.vmid}`, { force_close: force });
    } catch (e) { setError(e.message); }
  }
  const customDate = custom ? new Date(custom) : null;
  const customOk = customDate && !Number.isNaN(customDate.getTime()) && customDate.getTime() > Date.now();

  return (
    <div className="patch-restart" data-testid="restart-panel">
      {state === 'scheduled' && (
        <>
          <strong>Restart planned for {fmtWhen(run.restart_at)}</strong>{run.restart_by ? <span className="muted"> by {run.restart_by}</span> : null}
          {isWindows && <span className="muted"> · {run.restart_force ? 'applications that block it will be closed (/f)' : 'applications are not forced to close'}</span>}
          {canApprove && <div className="patch-restart-actions"><button className="btn btn-secondary btn-sm" disabled={busy} onClick={cancel}>Cancel restart</button></div>}
        </>
      )}
      {(state === 'running' || state === 'waiting') && <strong>Restarting {run.vm_name || `#${run.vmid}`}... waiting for the machine to come back</strong>}
      {state === 'done' && <><strong>Restarted</strong> <span className="muted">{run.restart_note} ({fmtWhen(run.restart_finished_at)})</span></>}
      {state === 'failed' && <><strong>Restart failed:</strong> {run.restart_note}</>}
      {state === 'missed' && <><strong>Restart missed:</strong> {run.restart_note}</>}
      {state === 'cancelled' && <span className="muted">The planned restart was cancelled.</span>}
      {(!state || ['done', 'failed', 'missed', 'cancelled'].includes(state)) && run.reboot_required === true && (
        <div>
          <strong>This machine needs a restart</strong> to finish applying updates.
          {run.reboot_packages?.length > 0 && <span className="muted"> {run.reboot_packages.slice(0, 6).join(', ')}</span>}
        </div>
      )}
      {canApprove && !live && (
        <div className="patch-restart-form">
          {isWindows && (
            <label className="patch-restart-force">
              <input type="checkbox" checked={force} onChange={(e) => setForce(e.target.checked)} /> Close applications that block the restart (/f)
              <button type="button" className="btn btn-link btn-sm" onClick={remember}>Remember for this machine</button>
            </label>
          )}
          <div className="patch-restart-actions">
            <button className="btn btn-primary btn-sm" disabled={busy} onClick={() => { if (window.confirm(`Restart ${run.vm_name || `#${run.vmid}`} now?`)) plan('now'); }}>Restart now</button>
            <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => plan('at', nextMidnight())}>Tonight at midnight</button>
            <input type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label="Restart at" />
            <button className="btn btn-secondary btn-sm" disabled={busy || !customOk} onClick={() => plan('at', customDate)}>Schedule</button>
          </div>
        </div>
      )}
      {error && <p className="form-error">{error}</p>}
    </div>
  );
}

/** The id by which an update is chosen: the Windows Update id, or the package name on Linux. */
const itemIdOf = (osFamily, p) => (osFamily === 'windows' ? p.id : p.name);
/** Ids of everything that can be chosen one by one; empty when the check has none (a check made by an older version on Windows). */
function pickableIds(run) {
  const items = run.packages_affected || [];
  const ids = items.map((p) => itemIdOf(run.os_family, p));
  return ids.length > 0 && ids.every(Boolean) ? ids : [];
}

function PackagePicker({ run, picked, setPicked, editable }) {
  const [filter, setFilter] = useState('');
  const windows = run.os_family === 'windows';
  const items = run.packages_affected || [];
  const ids = pickableIds(run);
  const canPick = editable && ids.length > 0;
  const q = filter.trim().toLowerCase();
  const shown = items.filter((p) => !q || `${p.name} ${p.kb || ''} ${p.new_version || ''}`.toLowerCase().includes(q));
  const held = run.held_back || [];

  function toggle(id) {
    setPicked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }
  function setShown(on) {
    setPicked((prev) => {
      const next = new Set(prev);
      for (const p of shown) { const id = itemIdOf(run.os_family, p); if (on) next.add(id); else next.delete(id); }
      return next;
    });
  }

  return (
    <div className="patch-picker">
      {canPick && (
        <div className="patch-picker-bar">
          <input type="search" placeholder={windows ? 'Filter by title or KB' : 'Filter packages'} value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter the list" />
          <button type="button" className="btn-link" onClick={() => setShown(true)}>Select all{q ? ' shown' : ''}</button>
          <button type="button" className="btn-link" onClick={() => setShown(false)}>Select none{q ? ' shown' : ''}</button>
          <span className="muted patch-picker-count" aria-live="polite">{picked.size} of {ids.length} selected</span>
        </div>
      )}
      {editable && !canPick && windows && (
        <p className="muted">This check was made by an older version, so the updates cannot be chosen one by one. Run "Check for updates" again to choose; approving now installs all of them.</p>
      )}
      <table className="table patch-picker-table">
        <thead>
          <tr>
            {canPick && <th className="patch-picker-check" />}
            <th>{windows ? 'Update' : 'Package'}</th>
            {windows ? <><th>KB</th><th>Size</th></> : <><th>Current</th><th>New</th></>}
            <th />
          </tr>
        </thead>
        <tbody>
          {shown.map((p) => {
            const id = itemIdOf(run.os_family, p);
            return (
              <tr key={id || p.name}>
                {canPick && (
                  <td className="patch-picker-check">
                    <input type="checkbox" checked={picked.has(id)} onChange={() => toggle(id)} aria-label={`Install ${p.name}`} />
                  </td>
                )}
                <td>{p.name}</td>
                {windows ? (
                  <>
                    <td className="mono">{p.kb || '—'}</td>
                    <td className="muted mono">{p.size_mb != null ? `${p.size_mb} MB` : '—'}</td>
                  </>
                ) : (
                  <>
                    <td className="muted mono">{p.current_version || '—'}</td>
                    <td className="mono">{p.new_version}</td>
                  </>
                )}
                <td>
                  {p.security && <span className="status-badge status-degraded patch-flag" title="A security update">Security</span>}
                  {p.is_new && <span className="status-badge patch-flag" title="Not installed yet: apt adds it because an upgrade needs it (for example a new kernel)">New</span>}
                  {p.reboot && <span className="status-badge patch-flag" title="Windows says this update needs a restart">Restart</span>}
                </td>
              </tr>
            );
          })}
          {shown.length === 0 && <tr><td colSpan={5} className="muted">Nothing matches the filter.</td></tr>}
        </tbody>
      </table>
      {held.length > 0 && (
        <p className="muted patch-held">
          <strong>Kept back by apt ({held.length}):</strong> {held.slice(0, 12).join(', ')}{held.length > 12 ? `, and ${held.length - 12} more` : ''}. These are not installed:
          apt holds a package back when upgrading it would mean removing another one.
        </p>
      )}
    </div>
  );
}
