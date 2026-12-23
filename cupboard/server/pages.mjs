// Private pages: a finished HTML page made for one person, opened at /page/<name>.
// The files live only on the server, never in this repo: data/pages/<name>/<username>.html.
// The same link shows each person their own version; anyone without one gets 404.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DATA } from './db.mjs';

// The page runs sandboxed: it has no access to Cupboard's cookies, API or storage, and it loads nothing from outside.
const CSP = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; style-src 'unsafe-inline'; " +
  "script-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

export function route(req, res, path, me, err) {
  const m = req.method === 'GET' && /^\/api\/pages\/([a-z0-9-]{1,40})$/.exec(path);
  if (!m) return false;
  let html;
  try { html = readFileSync(join(DATA, 'pages', m[1], `${me.username}.html`)); } catch { throw err(404, 'Not found.'); }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': html.length, 'Content-Security-Policy': CSP,
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  res.end(html);
  return true;
}
