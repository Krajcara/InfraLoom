'use strict';

// Knowledge files: plain text notes (.txt, .md, .log) uploaded to InfraLoom and sorted into folders, for the assistant
// to read. They live in the (encrypted) database, so they are part of every InfraLoom backup and there is no file path
// to escape from. Administrators manage them on the "Assistant files" page; the assistant can only search and read.
// Anything that looks like a password, token or key is refused when a file is saved.

const db = require('../../db/database');

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES = 500;
const MAX_FOLDERS = 200;
const ALLOWED_EXT = /\.(txt|md|log)$/i;
const MAX_READ_CHARS = 5000;
const MAX_AUTO_CHARS = 2000;

class FileError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

// ── names ──

function cleanName(raw, what) {
  const name = String(raw ?? '').normalize('NFC').trim();
  if (!name) throw new FileError(`Give the ${what} a name.`);
  if (name.length > 100) throw new FileError(`A ${what} name can have at most 100 characters.`);
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || name === '.' || name === '..') throw new FileError(`A ${what} name cannot contain / \\ : * ? " < > | or control characters.`);
  return name;
}

function cleanFileName(raw) {
  const name = cleanName(raw, 'file');
  if (!ALLOWED_EXT.test(name)) throw new FileError('Only .txt, .md and .log files are allowed.');
  return name;
}

// ── secrets ──
// Words like "password" are fine ("how to reset the admin password"); a value after them is not ("password: Hunter2").

const SECRET_LINE = [
  // "password: X" where X is the last thing on the line, or contains a digit or symbol ("password: Hunter2!")
  /\b(password|passwd|pwd|pass|lozinka|šifra|sifra|secret|token|api[ _-]?key|community)\b\s*[:=]\s*(\S{3,}\s*$|\S*[\d!@#$%^&*+=?~]\S*)/i,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(ghp|gho|github_pat|glpat|xox[abpr]|sk|pk_live|sk_live|AKIA)[A-Za-z0-9_-]{12,}/,
  /(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])\b[A-Za-z0-9+/_-]{40,}\b/,
];

function secretLines(text) {
  const out = [];
  String(text).split(/\r?\n/).forEach((line, i) => {
    if (SECRET_LINE.some((re) => re.test(line))) out.push(i + 1);
  });
  return out;
}

function cleanContent(raw) {
  const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw ?? '');
  if (text.includes('\u0000')) throw new FileError('This does not look like a text file.');
  if (Buffer.byteLength(text, 'utf8') > MAX_FILE_BYTES) throw new FileError('A file can be at most 256 KB.');
  const lines = secretLines(text);
  if (lines.length) {
    throw new FileError(
      `This file seems to contain a password, token or key (line ${lines.slice(0, 5).join(', ')}${lines.length > 5 ? ' …' : ''}). ` +
        'The assistant reads these files, so keep secrets in InfraLoom (licences, connections) or a password manager and write only where they are.'
    );
  }
  return text.replace(/\r\n/g, '\n');
}

// ── folders ──

const folderRow = (id) => db.prepare('SELECT * FROM kb_folders WHERE id = ?').get(id);
const fileRow = (id) => db.prepare('SELECT * FROM kb_files WHERE id = ?').get(id);

function folderOrRoot(id) {
  if (id == null || id === '' || id === 'root') return null;
  const f = folderRow(parseInt(id, 10));
  if (!f) throw new FileError('That folder does not exist.', 404);
  return f.id;
}

function sameNameFolder(name, parentId, exceptId) {
  return db.prepare('SELECT id FROM kb_folders WHERE lower(name) = lower(?) AND parent_id IS ? AND id IS NOT ?').get(name, parentId, exceptId ?? null);
}

function sameNameFile(name, folderId, exceptId) {
  return db.prepare('SELECT id FROM kb_files WHERE lower(name) = lower(?) AND folder_id IS ? AND id IS NOT ?').get(name, folderId, exceptId ?? null);
}

function createFolder({ name, parent_id }) {
  const n = cleanName(name, 'folder');
  const parent = folderOrRoot(parent_id);
  if (db.prepare('SELECT COUNT(*) AS c FROM kb_folders').get().c >= MAX_FOLDERS) throw new FileError(`At most ${MAX_FOLDERS} folders.`);
  if (sameNameFolder(n, parent)) throw new FileError('A folder with this name is already there.', 409);
  const id = db.prepare('INSERT INTO kb_folders (name, parent_id) VALUES (?, ?)').run(n, parent).lastInsertRowid;
  return folderRow(id);
}

function isInside(folderId, maybeAncestorId) {
  let cur = folderId;
  for (let i = 0; cur != null && i < 100; i++) {
    if (cur === maybeAncestorId) return true;
    cur = folderRow(cur)?.parent_id ?? null;
  }
  return false;
}

function updateFolder(id, { name, parent_id }) {
  const f = folderRow(id);
  if (!f) throw new FileError('Folder not found.', 404);
  const n = name !== undefined ? cleanName(name, 'folder') : f.name;
  const parent = parent_id !== undefined ? folderOrRoot(parent_id) : f.parent_id;
  if (parent != null && isInside(parent, f.id)) throw new FileError('A folder cannot be moved into itself.');
  if (sameNameFolder(n, parent, f.id)) throw new FileError('A folder with this name is already there.', 409);
  db.prepare('UPDATE kb_folders SET name = ?, parent_id = ? WHERE id = ?').run(n, parent, f.id);
  return folderRow(f.id);
}

function deleteFolder(id) {
  const f = folderRow(id);
  if (!f) throw new FileError('Folder not found.', 404);
  const files = db.prepare('SELECT COUNT(*) AS c FROM kb_files WHERE folder_id = ?').get(f.id).c;
  const subs = db.prepare('SELECT COUNT(*) AS c FROM kb_folders WHERE parent_id = ?').get(f.id).c;
  if (files || subs) throw new FileError('Only an empty folder can be deleted. Move or delete what is inside first.', 409);
  db.prepare('DELETE FROM kb_folders WHERE id = ?').run(f.id);
  return f;
}

// ── files ──

function folderPath(folderId) {
  const parts = [];
  let cur = folderId;
  for (let i = 0; cur != null && i < 100; i++) {
    const f = folderRow(cur);
    if (!f) break;
    parts.unshift(f.name);
    cur = f.parent_id;
  }
  return parts.join('/');
}

const filePath = (f) => [folderPath(f.folder_id), f.name].filter(Boolean).join('/');

function listAll() {
  return {
    folders: db.prepare('SELECT id, name, parent_id FROM kb_folders ORDER BY lower(name)').all(),
    files: db
      .prepare('SELECT id, folder_id, name, length(CAST(content AS BLOB)) AS size, updated_by, updated_at FROM kb_files ORDER BY lower(name)')
      .all(),
  };
}

function getFile(id) {
  const f = fileRow(id);
  if (!f) throw new FileError('File not found.', 404);
  return { ...f, path: filePath(f) };
}

function createFile({ folder_id, name, content }, user, { overwrite = false } = {}) {
  const n = cleanFileName(name);
  const folder = folderOrRoot(folder_id);
  const text = cleanContent(content ?? '');
  const existing = sameNameFile(n, folder);
  if (existing) {
    if (!overwrite) throw new FileError('A file with this name is already in this folder.', 409);
    db.prepare("UPDATE kb_files SET content = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(text, user.username, existing.id);
    return { ...getFile(existing.id), replaced: true };
  }
  if (db.prepare('SELECT COUNT(*) AS c FROM kb_files').get().c >= MAX_FILES) throw new FileError(`At most ${MAX_FILES} files.`);
  const id = db
    .prepare('INSERT INTO kb_files (folder_id, name, content, created_by, updated_by) VALUES (?, ?, ?, ?, ?)')
    .run(folder, n, text, user.username, user.username).lastInsertRowid;
  return getFile(id);
}

function updateFile(id, { name, folder_id, content }, user) {
  const f = fileRow(id);
  if (!f) throw new FileError('File not found.', 404);
  const n = name !== undefined ? cleanFileName(name) : f.name;
  const folder = folder_id !== undefined ? folderOrRoot(folder_id) : f.folder_id;
  const text = content !== undefined ? cleanContent(content) : f.content;
  if (sameNameFile(n, folder, f.id)) throw new FileError('A file with this name is already in that folder.', 409);
  db.prepare("UPDATE kb_files SET name = ?, folder_id = ?, content = ?, updated_by = ?, updated_at = datetime('now') WHERE id = ?").run(n, folder, text, user.username, f.id);
  return getFile(f.id);
}

function deleteFile(id) {
  const f = fileRow(id);
  if (!f) throw new FileError('File not found.', 404);
  db.prepare('DELETE FROM kb_files WHERE id = ?').run(f.id);
  return { ...f, path: filePath(f) };
}

const hasFiles = () => !!db.prepare('SELECT 1 FROM kb_files LIMIT 1').get();

// ── search (keyword scoring; names count more than content) ──

function search(terms, limit = 6) {
  const words = terms.map((t) => t.toLowerCase()).filter(Boolean);
  if (!words.length) return [];
  const rows = db.prepare('SELECT id, folder_id, name, content FROM kb_files').all();
  const scored = [];
  for (const r of rows) {
    const name = r.name.toLowerCase();
    const body = r.content.toLowerCase();
    const folder = folderPath(r.folder_id).toLowerCase();
    let score = 0;
    let firstAt = -1;
    for (const w of words) {
      if (name.includes(w)) score += 5;
      if (folder.includes(w)) score += 3;
      let at = body.indexOf(w);
      if (at >= 0 && (firstAt < 0 || at < firstAt)) firstAt = at;
      let hits = 0;
      while (at >= 0 && hits < 10) { hits++; at = body.indexOf(w, at + w.length); }
      score += hits;
    }
    if (score > 0) {
      const start = Math.max(0, firstAt - 60);
      const snippet = firstAt >= 0 ? r.content.slice(start, start + 220).replace(/\s+/g, ' ').trim() : r.content.slice(0, 220).replace(/\s+/g, ' ').trim();
      scored.push({ id: r.id, path: filePath(r), score, snippet });
    }
  }
  return scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, limit);
}

function readText(id, max) {
  const f = fileRow(parseInt(id, 10));
  if (!f) return null;
  const truncated = f.content.length > max;
  return { id: f.id, path: filePath(f), link: `/assistant-files?file=${f.id}`, updated: String(f.updated_at || '').slice(0, 10), text: truncated ? f.content.slice(0, max) : f.content, ...(truncated ? { truncated: true } : {}) };
}

// ── assistant tools ──

function searchFiles({ query } = {}) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return { error: 'Give words to search for.' };
  const { keywords } = require('./knowledge')._internal;
  const terms = keywords(q).length ? keywords(q) : q.toLowerCase().split(/\s+/);
  const hits = search(terms);
  if (!hits.length) return { query: q, results: [], note: 'No file matches. Try other or fewer words.' };
  return { query: q, results: hits.map(({ id, path, snippet }) => ({ id, file: path, snippet })), hint: 'Call read_file with an id to read a file.' };
}

function readFile({ id } = {}) {
  const n = parseInt(id, 10);
  if (!Number.isFinite(n) || n <= 0) return { error: 'Give the numeric id of a file (from search_files).' };
  return readText(n, MAX_READ_CHARS) || { error: 'File not found.' };
}

/** For the automatic lookup before each question. Never throws. */
function autoContext(question) {
  try {
    const { keywords } = require('./knowledge')._internal;
    const terms = keywords(question);
    if (!terms.length) return null;
    const hits = search(terms, 3);
    if (!hits.length) return null;
    return { results: hits.map(({ id, path }) => ({ id, file: path })), best: readText(hits[0].id, MAX_AUTO_CHARS) };
  } catch {
    return null;
  }
}

const fn = (name, description, properties, required) => ({ type: 'function', function: { name, description, parameters: { type: 'object', properties, required } } });

const DEFINITIONS = [
  fn('search_files', "Searches the user's own text notes uploaded to InfraLoom (sorted in folders). Returns file names, ids and snippets.", {
    query: { type: 'string', description: 'A few English keywords' },
  }, ['query']),
  fn('read_file', "Reads one of the user's note files as text, by the id from search_files.", { id: { type: 'integer', description: 'File id' } }, ['id']),
];
const HANDLERS = { search_files: searchFiles, read_file: readFile };

module.exports = {
  FileError, listAll, getFile, createFile, updateFile, deleteFile, createFolder, updateFolder, deleteFolder, hasFiles,
  autoContext, DEFINITIONS, HANDLERS, MAX_FILE_BYTES, _internal: { secretLines, search },
};
