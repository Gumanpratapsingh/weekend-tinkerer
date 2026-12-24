// The one gate for LinkedIn's logged-out job pages (search results and job descriptions). LinkedIn limits those per IP, and every
// agent on the machine shares one home IP, so they share one queue: requests go out one at a time, at least GAP apart, under an
// hourly limit for the machine and one per agent. This never touches anyone's LinkedIn account (src/liguard.mjs guards those).
//
// Why (2026-12-24): the agents together wanted several thousand requests a day, often at the same moment, and one 429 stopped
// everybody for 12-72 h. When a hold ended the backlog went out at once and hit the next 429 within a minute, so from 16 Nov to
// 24 Dec almost no LinkedIn job was found. Yet slow requests from the same IP, in the middle of a hold, were all answered: the
// limit is on bursts. So: go slowly, and after a 429 wait 15 min, doubling (up to 12 h) only while 429s keep coming back.
import { readFileSync, writeFileSync, renameSync, chmodSync, openSync, closeSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { userInfo } from 'node:os';
import { DATA, PERSON, log, sleep } from './core.mjs';
import { SHARED_DIR } from './holdoff.mjs';

// Measured 2026-12-24: one request every 15 s got a 429 after 25 of them (about 5 minutes), so about one a minute.
export const LIMITS = { gapMs: 45e3, jitterMs: 30e3, machinePerHour: 50, agentPerHour: 20, searchPerHour: 12,
  holdMs: 15 * 60e3, maxHoldMs: 12 * 3600e3, recentMs: 6 * 3600e3 };
const HOUR = 3600e3;
const DIR = existsSync(SHARED_DIR) ? SHARED_DIR : DATA;       // no shared folder (S20): this agent alone
const FILE = join(DIR, 'linkedin-guest.json'), LOCK = `${FILE}.lock`;
const ME = `${userInfo().username}/${PERSON || 'owner'}`;     // the prod user has an "owner" slot of its own

const read = () => { try { return JSON.parse(readFileSync(FILE, 'utf8')) || {}; } catch { return {}; } };
function write(s) {
  const tmp = `${FILE}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s)); chmodSync(tmp, 0o664); renameSync(tmp, FILE);
}
async function locked(fn) {
  for (let i = 0; ; i++) {
    try { closeSync(openSync(LOCK, 'wx')); break; }
    catch (e) {
      if (e.code !== 'EEXIST' || i > 200) throw e;
      try { if (Date.now() - statSync(LOCK).mtimeMs > 10e3) unlinkSync(LOCK); } catch { /* another agent removed it */ }   // left by a crash
      await sleep(30 + Math.random() * 50);
    }
  }
  try { const s = read(), out = fn(s); write(s); return out; } finally { try { unlinkSync(LOCK); } catch { /* gone */ } }
}

// ---------- the rules, without files or clocks ----------
// s = { next: earliest time of the next request, until/streak: the hold, sent: [[time, agent, kind]] }
// kind: 'search', 'jd' (a job's description), 'urgent' (the person pasted a link: only the hold applies).
export function blocked(s, who, kind, now) {
  if ((s.until || 0) > now) return 'holding off linkedin.com';
  if (kind === 'urgent') return null;
  const sent = (s.sent || []).filter(([t]) => t > now - HOUR), mine = sent.filter(([, w]) => w === who);
  if (sent.length >= LIMITS.machinePerHour) return 'hourly LinkedIn limit for this machine';
  if (mine.length >= LIMITS.agentPerHour) return 'hourly LinkedIn limit';
  // Searches leave room for descriptions: without one a job can't be scored.
  if (kind === 'search' && mine.filter(([, , k]) => k === 'search').length >= LIMITS.searchPerHour) return 'hourly LinkedIn search limit';
  return null;
}
// Books the next slot; returns when it is.
export function book(s, who, kind, now, rnd = Math.random()) {
  const at = kind === 'urgent' ? now : Math.max(now, s.next || 0);   // a person is waiting: straight away, the queue moves back
  s.next = Math.max(at, s.next || 0) + LIMITS.gapMs + rnd * LIMITS.jitterMs;
  s.sent = [...(s.sent || []).filter(([t]) => t > now - HOUR), [at, who, kind]];
  return at;
}
export function hold(s, now, retryAfterMs = 0) {
  if ((s.until || 0) > now) return 0;
  s.streak = s.until && now - s.until < LIMITS.recentMs ? (s.streak || 0) + 1 : 0;
  const ms = Math.max(Math.min(LIMITS.maxHoldMs, LIMITS.holdMs * 2 ** s.streak), retryAfterMs);
  s.until = now + ms;
  return ms;
}

// ---------- what the sources use ----------
export const guestReady = (kind = 'jd') => !blocked(read(), ME, kind, Date.now());

// Waits for this agent's turn. Throws "429 ..." when nothing may be sent now; callers stop their run on /^429/.
export async function guestTurn(kind) {
  const r = await locked((s) => {
    const now = Date.now(), why = blocked(s, ME, kind, now);
    return why ? { why } : { at: book(s, ME, kind, now) };
  });
  if (r.why) throw new Error(`429 ${r.why}`);
  await sleep(Math.max(0, r.at - Date.now()));
  if ((read().until || 0) > Date.now()) throw new Error('429 holding off linkedin.com');   // another agent got a 429 while we waited
}
export async function guestLimited(retryAfter) {
  const ms = await locked((s) => hold(s, Date.now(), (Number(retryAfter) || 0) * 1000));
  if (ms) log(`linkedin.com: 429 too many requests — every agent waits ${Math.round(ms / 60e3)} min`);
}
