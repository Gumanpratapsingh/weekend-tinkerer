// Helpers shared by the job sources, plus the cheap (no-LLM) filters every job passes before scoring.
import { config } from '../core.mjs';
import { held, holdOff } from '../holdoff.mjs';
import { guestTurn, guestLimited } from '../ligate.mjs';

export const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// 429 "too many requests": that site is left alone for 12-18 h (src/holdoff.mjs); later calls fail at once without sending anything.
// LinkedIn's public pages go through their own slow queue instead (src/ligate.mjs): short waits, shared by every agent.
async function guarded(url, init, kind = 'jd') {
  const site = new URL(url).hostname.replace(/^www\./, '');
  const guest = site === 'linkedin.com';
  if (guest) await guestTurn(kind);
  else if (held(site)) throw new Error(`429 holding off ${site}`);
  const r = await fetch(url, init());                                 // init() here: its timeout must not run while waiting for a turn
  if (r.status === 429 && guest) await guestLimited(r.headers.get('retry-after'));
  else if (r.status === 429) holdOff(site, undefined, { shared: true });   // logged-out fetches are limited per IP: hold every agent
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r;
}
export async function getJson(url, opts = {}) {
  return (await guarded(url, () => ({ headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(30000), ...opts }))).json();
}
export async function getText(url, { kind } = {}) {
  return (await guarded(url, () => ({ headers: { 'User-Agent': UA, 'Accept-Language': 'en-IN,en;q=0.9' }, signal: AbortSignal.timeout(30000) }), kind)).text();
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
export const decode = (s) => String(s ?? '').replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (m, e) =>
  e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENTITIES[e] ?? m);
export const htmlToText = (html) => decode(decode(String(html ?? ''))          // Greenhouse double-escapes
  .replace(/<(br|\/p|\/li|\/h\d|\/div)[^>]*>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, ''))
  .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();

const FOREIGN = /\b(us|usa|u\.s\.|united states|canada|uk|united kingdom|england|ireland|europe|eu|emea|germany|france|spain|portugal|netherlands|poland|latam|brazil|mexico|americas|australia|singapore|japan|israel|uae|dubai|[a-z]{2}\s*,\s*usa|new york|san francisco|london|berlin|toronto)\b/;

// Where a job sits in the owner's preference: north (Gurugram/NCR/North India), remote (open to India),
// other (another Indian city, allowed but less preferred), or null (not workable from India).
export function locationTier(location, description = '') {
  const L = config().locations;
  const loc = String(location || '').toLowerCase();
  if (L.preferred.some((k) => loc.includes(k))) return 'north';
  if (L.remote_ok.some((k) => loc.includes(k))) {
    if (/\b(india|apac|asia|anywhere|worldwide|global)\b/.test(loc)) return 'remote';
    if (FOREIGN.test(loc)) return null;                // "Remote - US", "Remote (Germany)"...
    const text = `${loc} ${String(description).slice(0, 3000).toLowerCase()}`;
    return /\b(india|apac|anywhere in the world|worldwide)\b/.test(text) || !L.remote_blocked.some((k) => text.includes(k)) ? 'remote' : null;
  }
  if (L.only_listed) return null;                      // the person named specific cities (plus remote) and nothing else
  if (L.other_cities.some((k) => loc.includes(k)) || /\bindia\b/.test(loc)) return 'other';
  return null;
}
export const locationOk = (location, description) => locationTier(location, description) !== null;

export function titleOk(title) {
  const c = config();
  const t = ` ${String(title).toLowerCase()} `;
  if (c.title_exclude.some((k) => t.includes(k))) return false;
  return c.title_include.some((k) => t.includes(k));
}

// Rough experience gate from the JD text: skip roles that clearly want far more years than we have.
export function experienceOk(text) {
  const have = config().experience_years;
  const m = [...String(text).matchAll(/(\d{1,2})\s*(?:\+|-|–|to)?\s*(\d{1,2})?\s*\+?\s*(?:years|yrs)/gi)];
  const mins = m.map((x) => +x[1]).filter((n) => n > 0 && n < 25);
  if (!mins.length) return true;
  return Math.min(...mins) <= have + 1;
}

// Highest annual salary a posting states, in LPA (lakh per annum), or null if it doesn't say / isn't in INR.
export function maxSalaryLpa(text) {
  const t = String(text || '').replace(/,/g, '').toLowerCase();
  let m = /(\d+(?:\.\d+)?)\s*(?:-|to|–)\s*(\d+(?:\.\d+)?)\s*(?:lacs?|lakhs?|lpa|l\.?p\.?a)/.exec(t);
  if (m) return Number(m[2]);
  m = /(?:₹|inr|rs\.?)\s*(\d{5,9})\s*(?:-|to|–)\s*(?:₹|inr|rs\.?)?\s*(\d{5,9})(.{0,25})/.exec(t);
  if (m) { const v = Number(m[2]); return /month|\/m|p\.?m\b/.test(m[3]) ? (v * 12) / 1e5 : v / 1e5; }
  m = /(\d+(?:\.\d+)?)\s*(?:lacs?|lakhs?|lpa)\b/.exec(t);
  if (m && Number(m[1]) < 200) return Number(m[1]);
  return null;
}
