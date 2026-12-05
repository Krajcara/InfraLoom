'use strict';

// A fake BookStack API (shelves, books, pages, search), reading only, in the shapes BookStack returns.
// It writes down every request so a test can show that nothing but GET is ever sent.

const http = require('node:http');

const TOKEN = { id: 'jarvisTokenId', secret: 'jarvisTokenSecret' };

function startFakeBookStack() {
  let base = '';
  const pages = [
    { id: 11, book_id: 1, name: 'Overview', slug: 'overview', markdown: '', html: '<h1>BookStack</h1><p>Runs on <strong>atlas</strong>, LXC 204, 192.168.0.40.</p><p>Depends on: MariaDB (LXC 203), NPMplus.</p><ul><li>Check: <code>pct status 204</code></li><li>Restart: <code>pct exec 204 -- systemctl restart apache2</code></li></ul>', updated_at: '2026-12-01T10:00:00Z' },
    { id: 12, book_id: 1, name: '2026-12-05 – 502 Bad Gateway', slug: '2026-12-05-502', markdown: '**Symptom:** 502\n\n**Cause:** MariaDB (LXC 203) did not start after atlas rebooted\n\n**Fix:** `pct start 203`', html: '', updated_at: '2026-12-05T18:00:00Z' },
    { id: 21, book_id: 2, name: 'Overview', slug: 'overview', markdown: 'Plex runs on zeus, LXC 301.', html: '', updated_at: '2026-11-01T10:00:00Z' },
    { id: 31, book_id: 3, name: 'Fix a full root disk on Debian', slug: 'full-root-disk', markdown: 'Run `du -xh / | sort -h | tail` and clear `/var/log/journal` with `journalctl --vacuum-size=200M`. ' + 'x'.repeat(8000), html: '', updated_at: '2026-10-01T10:00:00Z' },
    { id: 41, book_id: 3, name: 'Adding a new Conditional Forwarder zone', slug: 'conditional-forwarder', markdown: '1. Go to Zones → Add Zone\n2. Select Conditional Forwarder\n3. Zone Name: enter the domain\n4. Add Record → Type: FWD', html: '', updated_at: '2026-11-20T10:00:00Z' },
  ];
  const books = [
    { id: 1, name: 'BookStack', slug: 'bookstack' },
    { id: 2, name: 'Plex', slug: 'plex' },
    { id: 3, name: 'Linux notes', slug: 'linux-notes' },
  ];
  const state = { failAuth: false };
  const log = [];
  const pageUrl = (p) => `${base}/books/${books.find((b) => b.id === p.book_id).slug}/page/${p.slug}`;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization });
    const json = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (state.failAuth || req.headers.authorization !== `Token ${TOKEN.id}:${TOKEN.secret}`) return json(401, { error: { code: 401, message: 'The owner of the used API token does not have permission to make API calls' } });
    if (req.method !== 'GET') return json(405, { error: { message: 'read only' } });
    let m;
    if (url.pathname === '/api/shelves') return json(200, { data: [{ id: 7, name: 'jarvis', slug: 'jarvis' }, { id: 8, name: 'Archive', slug: 'archive' }], total: 2 });
    if ((m = /^\/api\/shelves\/(\d+)$/.exec(url.pathname))) {
      if (m[1] !== '7') return json(404, { error: { message: 'not found' } });
      return json(200, { id: 7, name: 'jarvis', books: books.filter((b) => b.id !== 3) });
    }
    if ((m = /^\/api\/books\/(\d+)$/.exec(url.pathname))) {
      const b = books.find((x) => x.id === Number(m[1]));
      if (!b) return json(404, { error: { message: 'not found' } });
      return json(200, { ...b, contents: pages.filter((p) => p.book_id === b.id).map((p) => ({ id: p.id, name: p.name, slug: p.slug, type: 'page', url: pageUrl(p), updated_at: p.updated_at })) });
    }
    if ((m = /^\/api\/pages\/(\d+)$/.exec(url.pathname))) {
      const p = pages.find((x) => x.id === Number(m[1]));
      if (!p) return json(404, { error: { message: 'not found' } });
      return json(200, { ...p, book_slug: books.find((b) => b.id === p.book_id).slug });
    }
    if (url.pathname === '/api/search') {
      const q = (url.searchParams.get('query') || '').replace(/\{[^}]*\}/g, '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const hits = pages.filter((p) => q.some((w) => (p.name + ' ' + p.markdown + ' ' + p.html).toLowerCase().includes(w)));
      return json(200, { data: hits.map((p) => ({ id: p.id, name: p.name, slug: p.slug, type: 'page', url: pageUrl(p), book: books.find((b) => b.id === p.book_id), preview_html: { name: p.name, content: (p.markdown || p.html).slice(0, 300) } })), total: hits.length });
    }
    return json(404, { error: { message: 'No route' } });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve({ url: base, log, state, close: () => server.close() });
  }));
}

module.exports = { startFakeBookStack, TOKEN };
