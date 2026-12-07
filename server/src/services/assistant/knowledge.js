'use strict';

// Knowledge base: the assistant reads a BookStack wiki through its REST API, with a token of a BookStack user that may
// only VIEW (what that user cannot see in BookStack, the assistant cannot see either). One shelf holds the runbooks —
// a book per service, named like the service in InfraLoom, with an "Overview" page and one page per past incident.
// Read-only: nothing here writes to BookStack.

const db = require('../../db/database');

const TIMEOUT_MS = 10000;
const MAX_PAGE_CHARS = 5000;
const MAX_OVERVIEW_CHARS = 3000;
const MAX_INCIDENTS = 15;

const KEYS = ['assistant_kb_url', 'assistant_kb_token_id', 'assistant_kb_token_secret', 'assistant_kb_shelf', 'assistant_kb_access'];

function getRaw() {
  const rows = db.prepare(`SELECT key, value FROM settings WHERE key IN (${KEYS.map(() => '?').join(',')})`).all(...KEYS);
  const s = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    url: (s.assistant_kb_url || '').replace(/\/+$/, ''),
    tokenId: s.assistant_kb_token_id || '',
    tokenSecret: s.assistant_kb_token_secret || '',
    shelf: s.assistant_kb_shelf || 'jarvis',
    access: s.assistant_kb_access === 'all' ? 'all' : 'admins',
  };
}

const isConfigured = (k = getRaw()) => !!(k.url && k.tokenId && k.tokenSecret);

/** Does the access setting ("administrators only" / "every user") let this user use the knowledge base (wiki and files)? */
function roleAllowed(user) {
  return getRaw().access === 'all' || ['superadmin', 'admin'].includes(user?.role);
}

/** May this user use the wiki tools? (BookStack configured, and the role is allowed) */
function allowedFor(user) {
  return isConfigured(getRaw()) && roleAllowed(user);
}

async function bsGet(path, k = getRaw()) {
  if (!isConfigured(k)) throw new Error('The knowledge base (BookStack) is not set up.');
  let res;
  try {
    res = await fetch(`${k.url}/api${path}`, {
      headers: { Authorization: `Token ${k.tokenId}:${k.tokenSecret}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`Cannot reach BookStack at ${k.url}: ${err.cause?.code || err.message}`);
  }
  if (res.status === 401 || res.status === 403) {
    let msg = '';
    try { msg = (await res.json()).error?.message || ''; } catch { /* no JSON */ }
    throw new Error(`BookStack refused the token (${res.status})${msg ? `: ${msg}` : ''}. The BookStack user needs the "Access system API" permission.`);
  }
  if (res.status === 404) throw new Error('Not found in BookStack (or the BookStack user may not view it).');
  if (!res.ok) throw new Error(`BookStack returned ${res.status}`);
  return res.json();
}

// ── text helpers ──

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function htmlToText(html) {
  return String(html || '')
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<\/(p|div|h[1-6]|li|tr|pre|blockquote|ul|ol|table)>/gi, '\n')
    .replace(/<(h[1-6])[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === '#') {
        const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function cut(text, max) {
  const t = String(text || '');
  return t.length > max ? { text: t.slice(0, max), truncated: true } : { text: t, truncated: false };
}

const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function pageUrl(k, page) {
  if (page.url) return page.url;
  if (page.book_slug && page.slug) return `${k.url}/books/${page.book_slug}/page/${page.slug}`;
  return `${k.url}/link/${page.id}`;
}

async function readPageText(id, max, k) {
  const p = await bsGet(`/pages/${encodeURIComponent(id)}`, k);
  const body = p.markdown && p.markdown.trim() ? p.markdown : htmlToText(p.html);
  const c = cut(body, max);
  return { id: p.id, title: p.name, url: pageUrl(k, p), updated: (p.updated_at || '').slice(0, 10), text: c.text, ...(c.truncated ? { truncated: true } : {}) };
}

async function findShelf(k) {
  const list = await bsGet(`/shelves?count=100`, k);
  const want = norm(k.shelf);
  return (list.data || []).find((s) => norm(s.name) === want || norm(s.slug) === want) || null;
}

// ── tools ──

async function findRunbook({ service } = {}) {
  if (!service) return { error: 'Give the name of the service.' };
  const k = getRaw();
  const shelf = await findShelf(k);
  if (!shelf) return { error: `There is no shelf named "${k.shelf}" in BookStack (or the BookStack user may not view it). Use search_knowledge instead.` };
  const books = (await bsGet(`/shelves/${shelf.id}`, k)).books || [];
  const want = norm(service);
  const book =
    books.find((b) => norm(b.name) === want) ||
    books.find((b) => {
      const n = norm(b.name);
      return want && n.length >= 3 && (n.includes(want) || want.includes(n));
    });
  if (!book) return { error: `No runbook for "${service}" on the shelf "${shelf.name}".`, runbooks_available: books.map((b) => b.name), hint: 'Try search_knowledge.' };

  const full = await bsGet(`/books/${book.id}`, k);
  const pages = [];
  for (const item of full.contents || []) {
    if (item.type === 'page') pages.push(item);
    else if (item.type === 'chapter') for (const p of item.pages || []) pages.push(p);
  }
  if (!pages.length) return { runbook: book.name, url: `${k.url}/books/${book.slug}`, note: 'This book has no pages yet.' };

  const overviewItem = pages.find((p) => /^overview\b/i.test(p.name)) || pages[0];
  const overview = await readPageText(overviewItem.id, MAX_OVERVIEW_CHARS, k);
  const incidents = pages
    .filter((p) => p.id !== overviewItem.id)
    .sort((a, b) => String(b.updated_at || b.name).localeCompare(String(a.updated_at || a.name)))
    .slice(0, MAX_INCIDENTS)
    .map((p) => ({ id: p.id, title: p.name }));

  return {
    runbook: book.name,
    url: `${k.url}/books/${book.slug}`,
    overview,
    other_pages: incidents.length ? incidents : 'none',
    hint: incidents.length ? 'Past incidents and other pages: call read_page with an id to read one that matches the current problem.' : undefined,
  };
}

async function searchKnowledge({ query } = {}) {
  const q = String(query || '').trim().slice(0, 200);
  if (!q) return { error: 'Give words to search for.' };
  const k = getRaw();
  const res = await bsGet(`/search?count=8&query=${encodeURIComponent(`${q} {type:page}`)}`, k);
  const hits = (res.data || []).filter((r) => r.type === 'page').slice(0, 8);
  if (!hits.length) return { query: q, results: [], note: 'Nothing found. Try other or fewer words.' };
  return {
    query: q,
    results: hits.map((r) => ({
      id: r.id,
      title: r.name,
      book: r.book?.name || undefined,
      url: pageUrl(k, r),
      snippet: cut(htmlToText(r.preview_html?.content || ''), 220).text,
    })),
    hint: 'Call read_page with an id to read a page.',
  };
}

// ── automatic wiki lookup for every question ──
// A small model often answers from its own "knowledge" (or declares a question out of scope) instead of calling the
// search tool. So before the model sees a question, the server searches the wiki itself and hands the model the best
// matches; the model can still call the tools for more.

const STOPWORDS = new Set(('a an the and or but for to of in on at by with from as is are was were be been being do does did how what when where why which ' +
  'who whom can could should would will shall may might must i me my we our you your it its this that these those there here please ' +
  'help need want show tell give get set use using make add adding new about into out up down not no yes any some all just also ' +
  'kako sta šta da li za na u je su se mi ti me te od do sa iz po').split(' '));

function keywords(question) {
  const words = String(question || '').toLowerCase().replace(/[^\p{L}\p{N}\s._-]/gu, ' ').split(/\s+/)
    .map((w) => w.replace(/^[._-]+|[._-]+$/g, ''))
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)].slice(0, 8);
}

async function searchPages(terms, k) {
  if (!terms.length) return [];
  const res = await bsGet(`/search?count=5&query=${encodeURIComponent(`${terms.join(' ')} {type:page}`)}`, k);
  return (res.data || []).filter((r) => r.type === 'page');
}

/** Searches the wiki for a question. Resolves to { terms, results, best } or null when nothing is found. Never throws. */
async function autoContext(question) {
  try {
    const k = getRaw();
    const terms = keywords(question);
    if (!terms.length) return null;
    // all keywords first, then fewer (the longest words carry the most meaning)
    const byLength = [...terms].sort((a, b) => b.length - a.length);
    let hits = await searchPages(terms, k);
    if (!hits.length && terms.length > 2) hits = await searchPages(byLength.slice(0, 2), k);
    if (!hits.length) hits = await searchPages(byLength.slice(0, 1), k);
    if (!hits.length) return null;
    const results = hits.slice(0, 3).map((r) => ({ id: r.id, title: r.name, book: r.book?.name, url: pageUrl(k, r) }));
    const best = await readPageText(hits[0].id, 2500, k).catch(() => null);
    return { terms, results, best };
  } catch (err) {
    return { error: err.message };
  }
}

async function readPage({ id } = {}) {
  const n = parseInt(id, 10);
  if (!Number.isFinite(n) || n <= 0) return { error: 'Give the numeric id of a page (from find_runbook or search_knowledge).' };
  return readPageText(n, MAX_PAGE_CHARS, getRaw());
}

const fn = (name, description, properties = {}, required = []) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
});

const DEFINITIONS = [
  fn(
    'find_runbook',
    "Opens the runbook of a service from the user's BookStack wiki: where it runs, what it depends on, how to check and restart it, " +
      'plus the list of past incident pages. Call it FIRST when something is down or the user asks how to fix or check a service.',
    { service: { type: 'string', description: 'Service name as in InfraLoom, e.g. BookStack, Plex, NPMplus' } },
    ['service']
  ),
  fn('search_knowledge', "Searches the user's BookStack wiki (Linux, Windows Server, service setups, past problems). Returns page titles, ids and snippets.", {
    query: { type: 'string', description: 'A few English keywords, e.g. "mariadb connection refused"' },
  }, ['query']),
  fn('read_page', 'Reads one BookStack page as text, by the id from find_runbook or search_knowledge.', {
    id: { type: 'integer', description: 'Page id' },
  }, ['id']),
];

const HANDLERS = { find_runbook: findRunbook, search_knowledge: searchKnowledge, read_page: readPage };

/** Settings for the admin UI (secret masked). */
function publicSettings() {
  const k = getRaw();
  return { kb_url: k.url, kb_token_id: k.tokenId, kb_token_secret: k.tokenSecret ? '***' : '', kb_shelf: k.shelf, kb_access: k.access };
}

/** Saves the knowledge-base fields present in input. A secret of '***' means "unchanged". Throws with a user-facing message. */
function saveSettings(input) {
  const stmt = db.prepare(
    "INSERT INTO settings (key, value, updated_at) VALUES (?, ?, datetime('now')) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  );
  const put = [];
  if ('kb_url' in input) {
    const url = String(input.kb_url || '').trim().replace(/\/+$/, '');
    if (url && !/^https?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/i.test(url)) throw new Error('The BookStack address must start with http:// or https://, e.g. https://bookstack.krajcara.com');
    put.push(['assistant_kb_url', url || null]);
  }
  if ('kb_token_id' in input) put.push(['assistant_kb_token_id', String(input.kb_token_id || '').trim() || null]);
  if ('kb_token_secret' in input && input.kb_token_secret !== '***') put.push(['assistant_kb_token_secret', String(input.kb_token_secret || '').trim() || null]);
  if ('kb_shelf' in input) put.push(['assistant_kb_shelf', String(input.kb_shelf || '').trim().slice(0, 100) || 'jarvis']);
  if ('kb_access' in input) {
    if (!['admins', 'all'].includes(input.kb_access)) throw new Error('Knowledge base access must be "admins" or "all".');
    put.push(['assistant_kb_access', input.kb_access]);
  }
  db.transaction(() => { for (const [key, val] of put) stmt.run(key, val); })();
}

/** Connection test: token works, and the runbook shelf exists. */
async function test(override = {}) {
  const k = { ...getRaw() };
  if (override.kb_url) k.url = String(override.kb_url).trim().replace(/\/+$/, '');
  if (override.kb_token_id) k.tokenId = String(override.kb_token_id).trim();
  if (override.kb_token_secret && override.kb_token_secret !== '***') k.tokenSecret = String(override.kb_token_secret).trim();
  if (override.kb_shelf) k.shelf = String(override.kb_shelf).trim();
  try {
    const shelf = await findShelf(k);
    if (!shelf) return { ok: true, warning: `BookStack answers, but there is no shelf named "${k.shelf}" that the BookStack user can view. Search across the wiki will still work.` };
    const books = (await bsGet(`/shelves/${shelf.id}`, k)).books || [];
    return { ok: true, shelf: shelf.name, runbooks: books.map((b) => b.name) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

module.exports = { DEFINITIONS, HANDLERS, autoContext, allowedFor, roleAllowed, isConfigured, publicSettings, saveSettings, test, _internal: { htmlToText, keywords } };
