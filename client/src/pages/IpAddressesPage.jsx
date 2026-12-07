import { Fragment, useEffect, useState } from 'react';
import { Download, Search } from 'lucide-react';
import { api } from '../api';
import { useAuth } from '../context/AuthContext';

// Infrastructure → IP addresses: which address belongs to what, the networks with their DHCP pool and static range,
// "is this address free?", free addresses, and import from Proxmox. The assistant uses the same register.

const EMPTY = { ip: '', name: '', kind: 'device', node: '', vmid: '', mac: '', notes: '' };
const EMPTY_NET = { cidr: '', name: '', gateway: '', dhcp_start: '', dhcp_end: '', static_start: '', static_end: '' };

const VERDICT_CLASS = { FREE: 'success', 'TAKEN (registered)': 'error', 'IN USE (not registered)': 'error' };

export default function IpAddressesPage() {
  const { user } = useAuth();
  const canEdit = ['superadmin', 'admin', 'operator'].includes(user?.role);
  const isAdmin = ['superadmin', 'admin'].includes(user?.role);

  const [data, setData] = useState({ addresses: [], networks: [], kinds: ['device', 'vm', 'lxc', 'service', 'reserved'] });
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState(null);
  const [form, setForm] = useState(EMPTY);
  const [editId, setEditId] = useState(null);
  const [edit, setEdit] = useState(EMPTY);
  const [netForm, setNetForm] = useState(null); // { id?, ...fields } while editing a network
  const [checkIp, setCheckIp] = useState('');
  const [checked, setChecked] = useState(null);
  const [free, setFree] = useState(null);
  const [imp, setImp] = useState(null); // { candidates, errors, chosen: Set }

  async function load() {
    try { setData(await api.get('/ip-addresses')); } catch (err) { setMsg({ type: 'error', text: err.message }); }
  }
  useEffect(() => { load(); }, []);

  const say = (type, text) => setMsg({ type, text });
  const shown = data.addresses.filter((a) => !q || [a.ip, a.name, a.kind, a.node, a.vmid, a.mac, a.notes].some((v) => v != null && String(v).toLowerCase().includes(q.toLowerCase())));

  async function add(e) {
    e.preventDefault();
    try {
      await api.post('/ip-addresses', form);
      say('success', `Added ${form.ip}.`);
      setForm(EMPTY);
      setChecked(null); setFree(null);
      load();
    } catch (err) { say('error', err.message); }
  }

  async function saveEdit() {
    try {
      await api.put(`/ip-addresses/${editId}`, edit);
      setEditId(null);
      say('success', `Saved ${edit.ip}.`);
      load();
    } catch (err) { say('error', err.message); }
  }

  async function remove(a) {
    if (!window.confirm(`Remove ${a.ip} (${a.name}) from the register?`)) return;
    try { await api.del(`/ip-addresses/${a.id}`); load(); } catch (err) { say('error', err.message); }
  }

  async function doCheck(e) {
    e.preventDefault();
    setChecked(null);
    try { setChecked(await api.get(`/ip-addresses/check/${encodeURIComponent(checkIp.trim())}`)); } catch (err) { setChecked({ error: err.message }); }
  }

  async function findFree() {
    try { setFree(await api.get('/ip-addresses/free?count=10')); } catch (err) { say('error', err.message); }
  }

  async function saveNet(e) {
    e.preventDefault();
    try {
      if (netForm.id) await api.put(`/ip-addresses/networks/${netForm.id}`, netForm);
      else await api.post('/ip-addresses/networks', netForm);
      setNetForm(null);
      load();
    } catch (err) { say('error', err.message); }
  }

  async function delNet(n) {
    if (!window.confirm(`Delete the network ${n.cidr}? Registered addresses stay.`)) return;
    try { await api.del(`/ip-addresses/networks/${n.id}`); load(); } catch (err) { say('error', err.message); }
  }

  async function startImport() {
    setImp({ loading: true });
    try {
      const r = await api.get('/ip-addresses/import/proxmox');
      setImp({ ...r, chosen: new Set(r.candidates.filter((c) => !c.registered).map((c) => c.ip)) });
    } catch (err) { setImp(null); say('error', err.message); }
  }

  async function doImport() {
    const items = imp.candidates.filter((c) => imp.chosen.has(c.ip));
    try {
      const r = await api.post('/ip-addresses/import/proxmox', { items });
      say(r.skipped.length ? 'error' : 'success', `Imported ${r.added.length}.${r.skipped.length ? ` Skipped: ${r.skipped.join(' · ')}` : ''}`);
      setImp(null);
      load();
    } catch (err) { say('error', err.message); }
  }

  const useFree = (ip) => { setForm({ ...EMPTY, ip }); window.scrollTo({ top: document.body.scrollHeight, behavior: 'smooth' }); };

  return (
    <div>
      <div className="page-header-row">
        <h1>IP addresses</h1>
        <span className="kbf-spacer" />
        <a className="btn-link" href="/api/ip-addresses/export.txt"><Download size={14} /> IP Table (.txt)</a>
        <a className="btn-link" href="/api/ip-addresses/export.csv"><Download size={14} /> CSV</a>
      </div>
      <p className="muted">
        Which address belongs to what. "Free" is checked against this register and against everything InfraLoom already knows — the network scanner,
        routers, switches, access points, monitors and hypervisors — and never inside the DHCP pool. The assistant uses the same register: ask it
        "is 192.168.0.17 free?" or "reserve 192.168.0.17 for technitium2 on ares, LXC 501".
      </p>
      {msg && <p className={msg.type === 'error' ? 'error' : 'success'}>{msg.text}</p>}

      <section className="card">
        <h2>Networks</h2>
        {data.networks.length === 0 && <p className="muted">No network yet. {isAdmin ? 'Add your network first, e.g. 192.168.0.0/24.' : 'An administrator has to add one.'}</p>}
        {data.networks.length > 0 && (
          <table className="table">
            <thead><tr><th>Network</th><th>Gateway</th><th>DHCP pool</th><th>Static range</th>{isAdmin && <th />}</tr></thead>
            <tbody>
              {data.networks.map((n) => (
                <tr key={n.id}>
                  <td><strong>{n.cidr}</strong>{n.name && n.name !== n.cidr ? <span className="muted"> · {n.name}</span> : null}</td>
                  <td>{n.gateway || '—'}</td>
                  <td>{n.dhcp_start ? `${n.dhcp_start} – ${n.dhcp_end}` : '—'}</td>
                  <td>{n.static_start ? `${n.static_start} – ${n.static_end}` : '—'}</td>
                  {isAdmin && (
                    <td className="actions">
                      <button type="button" className="btn-link" onClick={() => setNetForm({ ...EMPTY_NET, ...Object.fromEntries(Object.entries(n).map(([k, v]) => [k, v ?? ''])) })}>Edit</button>
                      <button type="button" className="btn-link danger" onClick={() => delNet(n)}>Delete</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {isAdmin && !netForm && <button type="button" className="cab-btn-ghost" onClick={() => setNetForm({ ...EMPTY_NET })}>Add network</button>}
        {netForm && (
          <form onSubmit={saveNet} className="ipam-netform">
            <div className="form-row">
              <label>Network (CIDR)<input value={netForm.cidr} onChange={(e) => setNetForm({ ...netForm, cidr: e.target.value })} placeholder="192.168.0.0/24" aria-label="Network" /></label>
              <label>Name<input value={netForm.name} onChange={(e) => setNetForm({ ...netForm, name: e.target.value })} placeholder="Home" aria-label="Network name" /></label>
              <label>Gateway<input value={netForm.gateway} onChange={(e) => setNetForm({ ...netForm, gateway: e.target.value })} placeholder="192.168.0.1" aria-label="Gateway" /></label>
            </div>
            <div className="form-row">
              <label>DHCP pool from<input value={netForm.dhcp_start} onChange={(e) => setNetForm({ ...netForm, dhcp_start: e.target.value })} placeholder="192.168.0.100" aria-label="DHCP from" /></label>
              <label>to<input value={netForm.dhcp_end} onChange={(e) => setNetForm({ ...netForm, dhcp_end: e.target.value })} placeholder="192.168.0.200" aria-label="DHCP to" /></label>
              <label>Static range from<input value={netForm.static_start} onChange={(e) => setNetForm({ ...netForm, static_start: e.target.value })} placeholder="192.168.0.1" aria-label="Static from" /></label>
              <label>to<input value={netForm.static_end} onChange={(e) => setNetForm({ ...netForm, static_end: e.target.value })} placeholder="192.168.0.30" aria-label="Static to" /></label>
            </div>
            <p className="muted">The static range is where free addresses are suggested from. Addresses in the DHCP pool are never suggested.</p>
            <div className="form-row">
              <button type="submit">Save network</button>
              <button type="button" className="cab-btn-ghost" onClick={() => setNetForm(null)}>Cancel</button>
            </div>
          </form>
        )}
      </section>

      <section className="card">
        <h2>Check an address</h2>
        <form className="form-row" onSubmit={doCheck}>
          <label>Address<input value={checkIp} onChange={(e) => setCheckIp(e.target.value)} placeholder="192.168.0.17" aria-label="Address to check" /></label>
          <button type="submit" disabled={!checkIp.trim()}><Search size={14} /> Check</button>
          <button type="button" className="cab-btn-ghost" onClick={findFree} disabled={!data.networks.length}>Show free addresses</button>
        </form>
        {checked && (checked.error ? <p className="error">{checked.error}</p> : (
          <div className="ipam-check">
            <p className={VERDICT_CLASS[checked.verdict] || 'muted'}><strong>{checked.ip}: {checked.verdict}</strong></p>
            <ul>
              <li>Network: {checked.network}{checked.range ? ` — ${checked.range}` : ''}</li>
              {checked.special && <li>{checked.special}</li>}
              {checked.registered && <li>Registered: {checked.registered}</li>}
              {checked.also_seen?.map((s) => <li key={s}>{s}</li>)}
            </ul>
            {checked.verdict === 'FREE' && canEdit && <button type="button" className="cab-btn-ghost" onClick={() => useFree(checked.ip)}>Register this address</button>}
          </div>
        ))}
        {free && (free.error ? <p className="error">{free.error}</p> : free.networks.map((n) => (
          <div key={n.network} className="ipam-free">
            <span className="muted">{n.network}, {n.searched}:</span>{' '}
            {n.free.length ? n.free.map((ip) => canEdit
              ? <button key={ip} type="button" className="assistant-chip" onClick={() => useFree(ip)} title="Register this address">{ip}</button>
              : <span key={ip} className="assistant-chip">{ip}</span>) : <em>none</em>}
            {n.note && <span className="muted"> {n.note}</span>}
          </div>
        )))}
      </section>

      <section className="card">
        <div className="page-header-row">
          <h2>Register ({data.addresses.length})</h2>
          <span className="kbf-spacer" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search IP, name, node, VMID…" aria-label="Search" />
          {canEdit && <button type="button" className="cab-btn-ghost" onClick={startImport} disabled={imp?.loading}>{imp?.loading ? 'Reading Proxmox…' : 'Import from Proxmox'}</button>}
        </div>

        {imp && !imp.loading && (
          <div className="ipam-import">
            {imp.errors?.length > 0 && <p className="error">{imp.errors.join(' · ')}</p>}
            {imp.candidates.length === 0 ? <p className="muted">Proxmox has no guests with a known address in your networks (containers need a static ip= on net0, VMs the QEMU guest agent).</p> : (
              <>
                <table className="table">
                  <thead><tr><th /><th>IP</th><th>Name</th><th>Type</th><th>Node</th><th>VMID</th><th>In the register</th></tr></thead>
                  <tbody>
                    {imp.candidates.map((c) => (
                      <tr key={`${c.ip}-${c.vmid}`}>
                        <td><input type="checkbox" disabled={!!c.registered} checked={imp.chosen.has(c.ip)} onChange={(e) => { const s = new Set(imp.chosen); if (e.target.checked) s.add(c.ip); else s.delete(c.ip); setImp({ ...imp, chosen: s }); }} aria-label={`Import ${c.ip}`} /></td>
                        <td>{c.ip}</td><td>{c.name}</td><td>{c.kind}</td><td>{c.node}</td><td>{c.vmid}</td>
                        <td className="muted">{c.registered === 'same' ? 'yes' : c.registered || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <div className="form-row">
                  <button type="button" onClick={doImport} disabled={!imp.chosen.size}>Import {imp.chosen.size} selected</button>
                  <button type="button" className="cab-btn-ghost" onClick={() => setImp(null)}>Close</button>
                </div>
              </>
            )}
            {imp.candidates.length === 0 && <button type="button" className="cab-btn-ghost" onClick={() => setImp(null)}>Close</button>}
          </div>
        )}

        <table className="table ipam-table">
          <thead><tr><th>IP</th><th>Name</th><th>Type</th><th>Node</th><th>VMID</th><th>MAC</th><th>Notes</th>{canEdit && <th />}</tr></thead>
          <tbody>
            {shown.map((a) => (
              <Fragment key={a.id}>
                {editId === a.id ? (
                  <tr className="ipam-editrow">
                    <td><input value={edit.ip} onChange={(e) => setEdit({ ...edit, ip: e.target.value })} aria-label="IP" /></td>
                    <td><input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} aria-label="Name" /></td>
                    <td><select value={edit.kind} onChange={(e) => setEdit({ ...edit, kind: e.target.value })} aria-label="Type">{data.kinds.map((k) => <option key={k}>{k}</option>)}</select></td>
                    <td><input value={edit.node ?? ''} onChange={(e) => setEdit({ ...edit, node: e.target.value })} aria-label="Node" /></td>
                    <td><input value={edit.vmid ?? ''} onChange={(e) => setEdit({ ...edit, vmid: e.target.value })} aria-label="VMID" /></td>
                    <td><input value={edit.mac ?? ''} onChange={(e) => setEdit({ ...edit, mac: e.target.value })} aria-label="MAC" /></td>
                    <td><input value={edit.notes ?? ''} onChange={(e) => setEdit({ ...edit, notes: e.target.value })} aria-label="Notes" /></td>
                    <td className="actions">
                      <button type="button" className="btn-link" onClick={saveEdit}>Save</button>
                      <button type="button" className="btn-link" onClick={() => setEditId(null)}>Cancel</button>
                    </td>
                  </tr>
                ) : (
                  <tr>
                    <td><strong>{a.ip}</strong></td>
                    <td>{a.name}</td>
                    <td>{a.kind}</td>
                    <td>{a.node || ''}</td>
                    <td>{a.vmid || ''}</td>
                    <td className="muted">{a.mac || ''}</td>
                    <td className="muted">{a.notes || ''}</td>
                    {canEdit && (
                      <td className="actions">
                        <button type="button" className="btn-link" onClick={() => { setEditId(a.id); setEdit({ ...a, vmid: a.vmid ?? '' }); }}>Edit</button>
                        <button type="button" className="btn-link danger" onClick={() => remove(a)}>Remove</button>
                      </td>
                    )}
                  </tr>
                )}
              </Fragment>
            ))}
            {shown.length === 0 && <tr><td colSpan={8} className="muted">{q ? 'Nothing matches.' : 'Nothing registered yet.'}</td></tr>}
          </tbody>
        </table>

        {canEdit && (
          <form onSubmit={add} className="ipam-add">
            <h3 className="assistant-settings-h3">Register an address</h3>
            <div className="form-row">
              <label>IP<input value={form.ip} onChange={(e) => setForm({ ...form, ip: e.target.value })} placeholder="192.168.0.17" aria-label="New IP" /></label>
              <label className="cab-grow">Name<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="technitium2" aria-label="New name" /></label>
              <label>Type<select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} aria-label="New type">{data.kinds.map((k) => <option key={k}>{k}</option>)}</select></label>
            </div>
            <div className="form-row">
              <label>Node<input value={form.node} onChange={(e) => setForm({ ...form, node: e.target.value })} placeholder="ares" aria-label="New node" /></label>
              <label>VMID<input value={form.vmid} onChange={(e) => setForm({ ...form, vmid: e.target.value })} placeholder="501" aria-label="New VMID" /></label>
              <label>MAC<input value={form.mac} onChange={(e) => setForm({ ...form, mac: e.target.value })} placeholder="optional" aria-label="New MAC" /></label>
              <label className="cab-grow">Notes<input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} placeholder="optional" aria-label="New notes" /></label>
            </div>
            <button type="submit" disabled={!form.ip.trim() || !form.name.trim()}>Add</button>
          </form>
        )}
      </section>
    </div>
  );
}
