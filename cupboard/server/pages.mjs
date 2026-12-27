// Private pages: a finished HTML page made for one person, opened at /page/<name>.
// The files live only on the server, never in this repo: data/pages/<name>/<username>.html.
// The same link shows each person their own version; anyone without one gets 404.
// A page with <meta name="cupboard:data"> can also save small notes of its own (ticks, numbers), per person and per page:
//   GET  /api/pages/<name>/data                      -> {rows: {key: object}}
//   POST /api/pages/<name>/data {key, merge|set|remove: true}
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DATA, db, one, all, run } from './db.mjs';

db.exec(`CREATE TABLE IF NOT EXISTS page_data (user_id INTEGER NOT NULL, page TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL,
  updated INTEGER NOT NULL, PRIMARY KEY (user_id, page, k))`);

const ROOT = join(DATA, 'pages'), PUBLIC = process.env.CB_PUBLIC || 'https://cupboard.gumanpratap.workers.dev';
const MAX_ROWS = 3000, MAX_VALUE = 8000;
const SAVES = /<meta name="cupboard:data"/;
// The page loads nothing from outside. An ordinary one runs sandboxed, with no access to Cupboard's cookies, API or storage.
const BASE = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; ";
const PLAIN = BASE + 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox';
// One that saves needs the person's session, so it is same-origin, but the only address it may call is its own data.
const saving = (name) => `${BASE}connect-src ${PUBLIC}/api/pages/${name}/data; sandbox allow-scripts allow-same-origin allow-forms`;   // allow-forms: Save buttons work; form-action still blocks real submits

const read = (name, me) => { try { return readFileSync(join(ROOT, name, `${me.username}.html`), 'utf8'); } catch { return null; } };
const plain = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export function merge(a, b) {
  const out = { ...a };
  for (const [k, v] of Object.entries(b)) if (k !== '__proto__') out[k] = plain(v) ? merge(plain(out[k]) ? out[k] : {}, v) : v;
  return out;
}

export async function route(req, res, path, me, { err, send, readJson }) {
  if (req.method === 'GET' && path === '/api/pages') {
    let names = [];
    try { names = readdirSync(ROOT).filter((n) => /^[a-z0-9-]{1,40}$/.test(n)); } catch { /* no pages yet */ }
    const pages = names.map((name) => ({ name, html: read(name, me) })).filter((p) => p.html)
      .map(({ name, html }) => ({ name, title: (/<title>([^<]{1,80})<\/title>/.exec(html)?.[1] || name).trim() }));
    send(res, 200, { pages });
    return true;
  }
  const m = /^\/api\/pages\/([a-z0-9-]{1,40})(\/data)?$/.exec(path);
  if (!m || (req.method !== 'GET' && !(m[2] && req.method === 'POST'))) return false;
  const name = m[1], html = read(name, me);
  if (html === null || (m[2] && !SAVES.test(html))) throw err(404, 'Not found.');

  if (m[2] && req.method === 'GET') {
    const rows = Object.fromEntries(all('SELECT k, v FROM page_data WHERE user_id = ? AND page = ?', me.id, name).map((r) => [r.k, JSON.parse(r.v)]));
    send(res, 200, { rows });
    return true;
  }
  if (m[2]) {
    const b = await readJson(req, 12_000), key = String(b.key || '');
    if (!/^[a-z0-9][a-z0-9/_-]{0,79}$/.test(key)) throw err(400, 'Bad key.');
    if (b.remove === true) { run('DELETE FROM page_data WHERE user_id = ? AND page = ? AND k = ?', me.id, name, key); send(res, 200, { ok: true }); return true; }
    const old = one('SELECT v FROM page_data WHERE user_id = ? AND page = ? AND k = ?', me.id, name, key);
    if (!plain(b.set) && !plain(b.merge)) throw err(400, 'Nothing to save.');
    const value = plain(b.set) ? b.set : merge(old ? JSON.parse(old.v) : {}, b.merge), text = JSON.stringify(value);
    if (text.length > MAX_VALUE) throw err(413, 'Too much to save.');
    if (!old && one('SELECT COUNT(*) n FROM page_data WHERE user_id = ? AND page = ?', me.id, name).n >= MAX_ROWS) throw err(413, 'This page is full.');
    run('INSERT INTO page_data(user_id, page, k, v, updated) VALUES(?,?,?,?,?) ON CONFLICT(user_id, page, k) DO UPDATE SET v = excluded.v, updated = excluded.updated',
      me.id, name, key, text, Date.now());
    send(res, 200, { ok: true, value });
    return true;
  }

  const body = Buffer.from(html);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': body.length, 'Content-Security-Policy': SAVES.test(html) ? saving(name) : PLAIN,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  res.end(body);
  return true;
}
