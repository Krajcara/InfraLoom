import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Download, FilePlus, FileText, Folder, FolderOpen, FolderPlus, Pencil, Trash2, Upload } from 'lucide-react';
import { api } from '../api';

// Admin → Assistant files: plain text notes (.txt, .md, .log) in folders, which the assistant searches and reads.
// Stored in InfraLoom's database (part of every backup). Passwords, tokens and keys are refused on save.

const ROOT = 'root';

function formatSize(n) {
  if (n == null) return '';
  return n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`;
}

export default function AssistantFilesPage() {
  const [data, setData] = useState({ folders: [], files: [] });
  const [folderId, setFolderId] = useState(ROOT);
  const [open, setOpen] = useState(null); // the file being edited: { id, name, folder_id, content, ... } or a new one without id
  const [draft, setDraft] = useState({ name: '', content: '', folder_id: null });
  const [msg, setMsg] = useState(null);
  const [newFolder, setNewFolder] = useState('');
  const [busy, setBusy] = useState(false);
  const [params, setParams] = useSearchParams();
  const uploadRef = useRef(null);

  async function load() {
    try { setData(await api.get('/assistant/files')); } catch (err) { setMsg({ type: 'error', text: err.message }); }
  }
  useEffect(() => { load(); }, []);

  // ?file=ID opens that file (links from the chat)
  useEffect(() => {
    const id = parseInt(params.get('file'), 10);
    if (id) openFile(id);
  }, []);

  const childrenOf = useMemo(() => {
    const map = {};
    for (const f of data.folders) (map[f.parent_id ?? ROOT] ||= []).push(f);
    return map;
  }, [data.folders]);

  const pathOf = (id) => {
    const parts = [];
    let cur = data.folders.find((f) => f.id === id);
    for (let i = 0; cur && i < 50; i++) { parts.unshift(cur.name); cur = data.folders.find((f) => f.id === cur.parent_id); }
    return parts.join(' / ');
  };

  const filesHere = data.files.filter((f) => (f.folder_id ?? ROOT) === folderId);
  const dirty = open && (draft.name !== open.name || draft.content !== open.content || (draft.folder_id ?? null) !== (open.folder_id ?? null));

  function say(type, text) { setMsg({ type, text }); }

  function confirmLeave() {
    return !dirty || window.confirm('Discard the unsaved changes?');
  }

  async function openFile(id) {
    if (!confirmLeave()) return;
    try {
      const f = await api.get(`/assistant/files/${id}`);
      setOpen(f);
      setDraft({ name: f.name, content: f.content, folder_id: f.folder_id });
      setFolderId(f.folder_id ?? ROOT);
      setParams({ file: String(f.id) }, { replace: true });
      setMsg(null);
    } catch (err) { say('error', err.message); }
  }

  function newFile() {
    if (!confirmLeave()) return;
    const blank = { id: null, name: 'new-note.md', content: '', folder_id: folderId === ROOT ? null : folderId };
    setOpen(blank);
    setDraft({ name: blank.name, content: '', folder_id: blank.folder_id });
    setParams({}, { replace: true });
    setMsg(null);
  }

  function closeFile() {
    if (!confirmLeave()) return;
    setOpen(null);
    setParams({}, { replace: true });
  }

  async function save() {
    setBusy(true); setMsg(null);
    try {
      const body = { name: draft.name, content: draft.content, folder_id: draft.folder_id ?? null };
      const f = open.id ? await api.put(`/assistant/files/${open.id}`, body) : await api.post('/assistant/files', body);
      setOpen(f);
      setDraft({ name: f.name, content: f.content, folder_id: f.folder_id });
      setFolderId(f.folder_id ?? ROOT);
      setParams({ file: String(f.id) }, { replace: true });
      say('success', `Saved ${f.path}.`);
      load();
    } catch (err) { say('error', err.message); } finally { setBusy(false); }
  }

  async function removeFile() {
    if (!open?.id || !window.confirm(`Delete ${open.name}? This cannot be undone.`)) return;
    try {
      await api.del(`/assistant/files/${open.id}`);
      setOpen(null);
      setParams({}, { replace: true });
      say('success', `Deleted ${open.name}.`);
      load();
    } catch (err) { say('error', err.message); }
  }

  async function onUpload(e) {
    const list = Array.from(e.target.files || []);
    e.target.value = '';
    if (!list.length) return;
    setBusy(true); setMsg(null);
    const done = [];
    const failed = [];
    const target = folderId === ROOT ? '' : `?folder_id=${folderId}`;
    for (const file of list) {
      try {
        await api.upload(`/assistant/files/upload${target}`, file);
        done.push(file.name);
      } catch (err) {
        if (/already in this folder/.test(err.message) && window.confirm(`${file.name} is already in this folder. Replace it?`)) {
          try {
            await api.upload(`/assistant/files/upload${target ? `${target}&` : '?'}overwrite=1`, file);
            done.push(file.name);
            continue;
          } catch (err2) { failed.push(`${file.name}: ${err2.message}`); continue; }
        }
        failed.push(`${file.name}: ${err.message}`);
      }
    }
    setBusy(false);
    if (failed.length) say('error', `${done.length ? `Uploaded ${done.length}. ` : ''}Not uploaded — ${failed.join(' · ')}`);
    else say('success', `Uploaded ${done.length} file${done.length === 1 ? '' : 's'}.`);
    load();
  }

  async function addFolder(e) {
    e.preventDefault();
    if (!newFolder.trim()) return;
    try {
      const f = await api.post('/assistant/files/folders', { name: newFolder, parent_id: folderId === ROOT ? null : folderId });
      setNewFolder('');
      await load();
      setFolderId(f.id);
    } catch (err) { say('error', err.message); }
  }

  async function renameFolder() {
    const f = data.folders.find((x) => x.id === folderId);
    if (!f) return;
    const name = window.prompt('New folder name', f.name);
    if (!name || name === f.name) return;
    try { await api.put(`/assistant/files/folders/${f.id}`, { name }); load(); } catch (err) { say('error', err.message); }
  }

  async function deleteFolder() {
    const f = data.folders.find((x) => x.id === folderId);
    if (!f || !window.confirm(`Delete the folder ${f.name}?`)) return;
    try {
      await api.del(`/assistant/files/folders/${f.id}`);
      setFolderId(f.parent_id ?? ROOT);
      load();
    } catch (err) { say('error', err.message); }
  }

  function Tree({ parent, depth }) {
    return (childrenOf[parent] || []).map((f) => (
      <div key={f.id}>
        <button
          type="button"
          className={`kbf-folder${folderId === f.id ? ' active' : ''}`}
          style={{ paddingLeft: 10 + depth * 16 }}
          onClick={() => setFolderId(f.id)}
        >
          {folderId === f.id ? <FolderOpen size={15} /> : <Folder size={15} />} {f.name}
          <span className="muted kbf-count">{data.files.filter((x) => x.folder_id === f.id).length || ''}</span>
        </button>
        <Tree parent={f.id} depth={depth + 1} />
      </div>
    ));
  }

  const folderOptions = [{ id: null, label: '(top level)' }, ...data.folders.map((f) => ({ id: f.id, label: pathOf(f.id) }))].sort((a, b) => (a.id == null ? -1 : b.id == null ? 1 : a.label.localeCompare(b.label)));

  return (
    <div>
      <h1>Assistant files</h1>
      <p className="muted">
        Text notes (.txt, .md, .log, up to 256 KB) that the assistant searches and reads when it answers. Sort them into folders. Only administrators
        see this page; who may use the files in the chat is set in Settings → Assistant. Files with passwords, tokens or keys are refused — write
        where a secret is kept, not the secret.
      </p>
      {msg && <p className={msg.type === 'error' ? 'error' : 'success'}>{msg.text}</p>}

      <div className="kbf-layout">
        <aside className="card kbf-tree">
          <button type="button" className={`kbf-folder${folderId === ROOT ? ' active' : ''}`} onClick={() => setFolderId(ROOT)}>
            {folderId === ROOT ? <FolderOpen size={15} /> : <Folder size={15} />} Top level
            <span className="muted kbf-count">{data.files.filter((x) => x.folder_id == null).length || ''}</span>
          </button>
          <Tree parent={ROOT} depth={1} />
          <form className="kbf-newfolder" onSubmit={addFolder}>
            <input value={newFolder} onChange={(e) => setNewFolder(e.target.value)} placeholder={folderId === ROOT ? 'New folder' : 'New subfolder'} aria-label="New folder name" maxLength={100} />
            <button type="submit" className="cab-btn-ghost" disabled={!newFolder.trim()} title="Create folder" aria-label="Create folder"><FolderPlus size={15} /></button>
          </form>
        </aside>

        <section className="card kbf-main">
          <div className="kbf-toolbar">
            <strong>{folderId === ROOT ? 'Top level' : pathOf(folderId)}</strong>
            <span className="kbf-spacer" />
            {folderId !== ROOT && (
              <>
                <button type="button" className="btn-link" onClick={renameFolder} title="Rename folder"><Pencil size={14} /> Rename</button>
                <button type="button" className="btn-link danger" onClick={deleteFolder} title="Delete folder (only when empty)"><Trash2 size={14} /> Delete folder</button>
              </>
            )}
            <button type="button" className="cab-btn-ghost" onClick={newFile}><FilePlus size={15} /> New file</button>
            <button type="button" onClick={() => uploadRef.current?.click()} disabled={busy}><Upload size={15} /> Upload</button>
            <input ref={uploadRef} type="file" multiple accept=".txt,.md,.log,text/plain,text/markdown" onChange={onUpload} hidden aria-label="Upload files" />
          </div>

          {filesHere.length === 0 ? (
            <p className="muted"><em>No files here yet.</em></p>
          ) : (
            <table className="table kbf-files">
              <thead><tr><th>Name</th><th>Size</th><th>Changed</th></tr></thead>
              <tbody>
                {filesHere.map((f) => (
                  <tr key={f.id} className={open?.id === f.id ? 'kbf-selected' : ''} onClick={() => openFile(f.id)}>
                    <td><FileText size={14} /> {f.name}</td>
                    <td className="muted">{formatSize(f.size)}</td>
                    <td className="muted">{String(f.updated_at || '').slice(0, 16)} {f.updated_by ? `· ${f.updated_by}` : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {open && (
            <div className="kbf-editor">
              <div className="form-row">
                <label className="cab-grow">File name
                  <input value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} aria-label="File name" maxLength={100} />
                </label>
                <label className="cab-grow">Folder
                  <select value={draft.folder_id ?? ''} onChange={(e) => setDraft({ ...draft, folder_id: e.target.value ? Number(e.target.value) : null })} aria-label="Folder">
                    {folderOptions.map((o) => <option key={o.id ?? 'root'} value={o.id ?? ''}>{o.label}</option>)}
                  </select>
                </label>
              </div>
              <textarea
                className="kbf-text"
                value={draft.content}
                onChange={(e) => setDraft({ ...draft, content: e.target.value })}
                spellCheck={false}
                aria-label="File content"
                placeholder="Write the note here. Markdown works (# headings, - lists, `commands`)."
              />
              <div className="form-row">
                <button type="button" onClick={save} disabled={busy || !draft.name.trim() || (open.id && !dirty)}>{busy ? 'Saving...' : open.id ? 'Save' : 'Create'}</button>
                <button type="button" className="cab-btn-ghost" onClick={closeFile}>Close</button>
                {open.id && (
                  <>
                    <a className="btn-link" href={`/api/assistant/files/${open.id}/download`}><Download size={14} /> Download</a>
                    <button type="button" className="btn-link danger" onClick={removeFile}><Trash2 size={14} /> Delete</button>
                  </>
                )}
                {dirty && <span className="muted">Unsaved changes</span>}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
