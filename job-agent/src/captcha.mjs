// CAPTCHA handoff from Cupboard: the job's form is filled on the laptop's browser and the person finishes it on the live
// page (same screen/tap/type plumbing as the sign-in page): they solve the CAPTCHA and press Submit themselves.
// Nothing here reads or solves a CAPTCHA.
import { existsSync } from 'node:fs';
import { AGENT_URL, CUPBOARD_URL, OWNER, log, logError, privateProfile } from './core.mjs';
import { one, run, getKv, setKv } from './db.mjs';
import { browserTask } from './browser.mjs';
import { tell } from './whatsapp.mjs';

const label = (j) => `${j.title} @ ${j.company}`;

// A card in the person's chat with a link to the live page. Called when a job lands on the CAPTCHA list.
export async function captchaCard(job, { chat = null, images = null, urgent = false } = {}) {
  let link = null;
  try {
    const r = await fetch(`${CUPBOARD_URL}/signin`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ to: privateProfile().cupboard_user, agent: AGENT_URL, site: 'captcha', job: job.id }) });
    link = (await r.json()).path;
  } catch (e) { log(`captcha link: ${e.message}`); }
  const text = `🧩 ${label(job)} needs a CAPTCHA. ${link ? 'Tap "Fill and open": I fill the form, you type the CAPTCHA and press Submit.' + (OWNER ? '\nOn the Mac it also opens by itself.' : '') : OWNER ? 'Run ./scripts/finish.sh on the Mac, solve it, press Submit.' : 'Open the job and finish it there yourself.'}`;
  return tell(text, { chat, images, urgent, ...(link ? { refKind: 'captcha', refId: job.id, link: { label: 'Fill and open', path: link } } : {}) });
}

// SAME-DAY RULE: job postings close within days (on 2026-10-20, 46 of 59 waiting CAPTCHA jobs were over 5 days old and mostly
// closed: that is lost applications). So a CAPTCHA job is urgent the moment it lands (urgent alert + Mac watcher), and one that
// nobody finished within 3 days is dropped here instead of piling up; a job waiting for an answer, within 5 days.
export function expireStale() {
  const cut = (d) => Date.now() - d * 864e5;
  const a = run("UPDATE jobs SET status = 'skipped', status_note = 'dropped: CAPTCHA not solved within 3 days, the job has probably closed' WHERE status = 'captcha' AND found_at < ?", cut(3)).changes;
  const b = run("UPDATE jobs SET status = 'skipped', status_note = 'dropped: no answer within 5 days, the job has probably closed' WHERE status = 'needs_answer' AND found_at < ?", cut(5)).changes;
  // Queued for over a week: it has most likely closed, and the agent keeps finding fresh ones. Jobs the person queued or answered stay.
  const c = run("UPDATE jobs SET status = 'skipped', status_note = 'dropped: queued over 7 days, the job has probably closed' WHERE status = 'queued' AND found_at < ? AND COALESCE(priority, 0) = 0 AND COALESCE(status_note, '') NOT IN ('queued by you', 'answers received')", cut(7)).changes;
  const n = run("UPDATE jobs SET status = 'skipped', status_note = 'dropped: found over 7 days ago and never read, the job has probably closed' WHERE status = 'new' AND source = 'linkedin' AND COALESCE(description, '') = '' AND found_at < ?", cut(7)).changes;
  if (n) log(`stale: dropped ${n} LinkedIn job(s) whose description was never fetched`);
  if (c) log(`stale: dropped ${c} queued job(s) older than 7 days`);
  // Questions only for jobs no longer waiting (dropped above, skipped, closed, applied) or for sent/discarded email drafts:
  // they kept piling up in Cupboard (2026-11-28: 340 of 408 open questions were for skipped jobs). A requeued job asks again.
  const d = run(`UPDATE asks SET status = 'dismissed' WHERE status = 'open' AND (
    job_id IN (SELECT id FROM jobs WHERE status IN ('skipped','closed','applied','already_applied','interview','rejected','filtered'))
    OR (thread_id LIKE 'draft:%' AND NOT EXISTS (SELECT 1 FROM drafts r WHERE 'draft:' || r.id = asks.thread_id AND r.status IN ('waiting','pending'))))`).changes;
  if (d) log(`stale: dismissed ${d} open question(s) whose job or draft is no longer waiting`);
  if (a || b) log(`stale: dropped ${a} CAPTCHA and ${b} waiting-for-answer job(s) that were too old to still be open`);
}

let live = null;                                      // { id, at }: one handoff at a time (one browser slot)
export const liveCaptcha = () => (live && Date.now() - live.at < 20 * 60e3 ? live.id : null);

// The page was opened: fill the form (waits for a free browser), report back here when it ends.
export async function startCaptcha(id) {
  const job = one('SELECT * FROM jobs WHERE id = ?', String(id));
  if (!job) return { ok: false, error: 'That job is gone.' };
  if (['applied', 'interview'].includes(job.status)) { setKv('captcha_done', job.id); return { ok: true }; }
  if (liveCaptcha()) return { ok: true, already: true };
  live = { id: job.id, at: Date.now() };
  setKv('captcha_done', '');
  const resume = job.resume_path && existsSync(job.resume_path) ? job.resume_path : null;
  browserTask('captcha', { job, resume }, 20 * 60e3).then((r) => {
    if (r.applied) {
      run("UPDATE jobs SET status = 'applied', applied_at = ?, status_note = 'applied by you (CAPTCHA)' WHERE id = ?", Date.now(), job.id);
      setKv('captcha_done', job.id);
      tell(`✅ Applied: ${label(job)}.`);
    } else tell(`${label(job)}: no confirmation seen (${r.reason || 'closed'}). It stays on the CAPTCHA list.`);
  }).catch((e) => { logError('captcha', e, { job: job.id }); tell(`The CAPTCHA page stopped (${String(e.message).slice(0, 80)}). The job stays on the CAPTCHA list.`); })
    .finally(() => { live = null; });
  return { ok: true };
}
export const captchaDone = (id) => getKv('captcha_done') === id;
