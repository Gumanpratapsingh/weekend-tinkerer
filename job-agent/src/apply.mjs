// Apply queue: takes queued jobs (score >= min_score), tailors the resume, and applies through the browser worker,
// within daily caps per site. Unknown required questions park the job as needs_answer and ask the owner.
import { existsSync, statSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join, basename } from 'node:path';
import { laneOf } from '../browser/lanes.mjs';
import { config, log, logError, istDate, istHour, activity, hasSession, DATA, PROFILE, OWNER, resumeFile } from './core.mjs';
import { one, all, run, event, getKv, setKv } from './db.mjs';
import { tailor, baseResume } from './tailor.mjs';
import { browserTask } from './browser.mjs';
import { askOwner } from './asks.mjs';
import { tell } from './whatsapp.mjs';
import { ncrOn, ncrAuto, isNcr } from './ncr.mjs';
import { isTopCompany } from './companies.mjs';
import { linkedinPaused } from './liguard.mjs';

const BUCKET = { naukri: 'naukri', linkedin: 'linkedin', greenhouse: 'ats', lever: 'ats', ashby: 'ats', external: 'ats', workday: 'ats', wellfound: 'ats' };
// A company-site job listed on LinkedIn starts on its LinkedIn page, which needs the LinkedIn login too: signed out, the Apply
// button only opens a sign-in box (gowtham, 2026-11-05: 52 jobs ended as "could not find the application form").
const sessionReady = { naukri: () => hasSession('naukri') && getKv('session_naukri') !== 'expired', linkedin: () => hasSession('linkedin') && getKv('session_linkedin') !== 'expired',
  wellfound: () => hasSession('wellfound') && getKv('session_wellfound') !== 'expired' };   // Wellfound jobs wait until the person signs in
// These sites send the resume on the person's profile there: nothing to tailor or attach.
const PROFILE_RESUME = new Set(['naukri', 'wellfound']);

function appliedToday(bucket) {
  const since = Date.parse(`${istDate()}T00:00:00+05:30`);
  const rows = all("SELECT apply_type FROM jobs WHERE status = 'applied' AND applied_at >= ?", since);
  return bucket ? rows.filter((r) => BUCKET[r.apply_type] === bucket).length : rows.length;
}

// Anti-spam pacing per site: allowed hours (IST), a random gap since the last attempt on that site,
// daily caps per site and per company.
function siteReady(bucket) {
  const p = config().pacing[bucket];
  const h = istHour();
  if (bucket === 'linkedin' && linkedinPaused()) return false;
  if (h < p.hours[0] || h >= p.hours[1]) return false;
  if (Date.now() < Number(getKv(`limit_${bucket}`, 0))) return false;   // the site's daily apply quota for this account is used up
  const last = Number(getKv(`last_${bucket}`, 0));
  const gap = Number(getKv(`gap_${bucket}`, 0)) || p.min_gap_min * 60e3;
  return Date.now() - last >= gap;
}
function noteAttempt(bucket) {
  const p = config().pacing[bucket];
  setKv(`last_${bucket}`, Date.now());
  setKv(`gap_${bucket}`, Math.round((p.min_gap_min + Math.random() * (p.max_gap_min - p.min_gap_min)) * 60e3));
}
function companyToday(company) {
  const since = Date.parse(`${istDate()}T00:00:00+05:30`);
  return one("SELECT count(*) n FROM jobs WHERE company = ? AND applied_at >= ?", company, since).n;
}

// Starts what is due, one application per lane, and returns without waiting for them: Naukri and LinkedIn never wait on each other.
// The phone (small RAM) keeps one at a time.
const PARALLEL = totalmem() > 12e9;
const laneFor = (job) => (PARALLEL ? laneOf(`apply_${job.apply_type}`, job) : 'all');
const inFlight = new Map();                           // lane -> job being applied to
export async function applyNext({ dryRun = false } = {}) {
  for (let job; (job = nextJob(dryRun));) {
    const review = !dryRun && reviewOn();
    if (review && inFlight.size) return;              // review mode fills one at a time: its limit of 3 open reviews is counted after each fill
    if (!review) noteAttempt(BUCKET[job.apply_type]);
    const lane = laneFor(job);
    inFlight.set(lane, job);
    (review ? reviewJob(job) : applyJob(job, { dryRun })).catch((e) => logError('apply', e, { job: job.id })).finally(() => inFlight.delete(lane));
  }
}

function nextJob(dryRun) {
  if (getKv('paused') === '1' || getKv('thermal_pause') === '1') return null;
  const caps = config().daily_caps;
  const busy = [...inFlight.values()];                // counted as applied, so applications running side by side can't pass a cap
  if (!dryRun && appliedToday() + busy.length >= caps.total) return null;
  // config.company_focus: well-known companies go first, the rest share small_daily_cap a day (they wait in the queue after that).
  const focus = Number.isFinite(config().company_focus?.small_daily_cap) ? config().company_focus : null;
  const top = (j) => isTopCompany(j.company, focus?.top);
  const queued = all(`SELECT * FROM jobs WHERE status = 'queued' ORDER BY priority DESC, score DESC, found_at LIMIT ${focus ? 2000 : 200}`);
  // Well-known companies first (the owner's call, 2026-11-06), NCR first within each group. The small-company limit below still applies to NCR jobs.
  queued.sort((a, b) => (focus ? top(b) - top(a) : 0) || isNcr(b) - isNcr(a));
  // config.exclude_companies: never apply here (the person's current employer, say).
  const excluded = (config().exclude_companies || []).map((c) => c.toLowerCase());
  for (let i = queued.length - 1; i >= 0; i--) {
    if (!excluded.some((c) => String(queued[i].company || '').toLowerCase().includes(c))) continue;
    run("UPDATE jobs SET status = 'skipped', status_note = 'company excluded in config' WHERE id = ?", queued[i].id);
    queued.splice(i, 1);
  }
  const since = Date.parse(`${istDate()}T00:00:00+05:30`);
  const smallLeft = !focus || dryRun ? Infinity : focus.small_daily_cap - busy.filter((x) => !top(x)).length
    - all("SELECT company FROM jobs WHERE status = 'applied' AND applied_at >= ?", since).filter((r) => !top(r)).length;
  return queued.find((j) => {
    const b = BUCKET[j.apply_type];
    return b && (smallLeft > 0 || top(j)) && !inFlight.has(laneFor(j)) && !busy.some((x) => x.company === j.company)
      && siteReady(b) && (dryRun || appliedToday(b) + busy.filter((x) => BUCKET[x.apply_type] === b).length < caps[b]) && companyToday(j.company) < caps.per_company
      && (sessionReady[j.apply_type]?.() ?? true) && (!/linkedin\.com/.test(j.apply_url || '') || sessionReady.linkedin())
      && (j.attempts || 0) < 3 && !(ncrOn() && !ncrAuto() && isNcr(j) && !getKv(`ncrapply:${j.id}`));   // NCR: the person applies (or taps Queue / asks for it)
  }) || null;
}

// Review mode (new people's first two weeks, or "review on"): every application is filled WITHOUT submitting, the person
// gets the screenshots and answers with ✓ Submit / ✕ Cancel, and only their tap sends it. At most 3 wait at a time, so
// nothing piles up while they are away; a review left a day is dropped from that count.
export const reviewOn = () => getKv('review_mode') === '1' || (getKv('review_mode') !== '0' && Date.now() < Number(getKv('review_until', 0)));
async function reviewJob(job) {
  const open = all("SELECT value FROM kv WHERE key LIKE 'review:%'").filter((r) => Date.now() - Number(r.value) < 864e5).length;
  if (open >= 3) return null;
  noteAttempt(BUCKET[job.apply_type]);
  run("UPDATE jobs SET status = 'manual', status_note = 'review mode: filling it for you to check' WHERE id = ?", job.id);
  const { ncrFill } = await import('./ncr.mjs');
  await ncrFill(job.id, { chat: null });                     // sets review:<id> when the ✓ Submit card goes out
  if (getKv(`review:${job.id}`)) run("UPDATE jobs SET status_note = 'waiting for your review: tap ✓ Submit' WHERE id = ? AND status = 'manual'", job.id);
  return { status: 'review' };
}

export async function applyJob(job, { dryRun = false } = {}) {
  run("UPDATE jobs SET status = 'applying', attempts = attempts + 1 WHERE id = ?", job.id);
  setKv('now', JSON.stringify({ text: `${dryRun ? 'Dry run: filling' : 'Applying to'} ${job.title} @ ${job.company} (${job.source}, ${job.score}%)`, at: Date.now(), job: job.id }));
  try {
    let resume = job.resume_path;
    // Paths saved on the phone (/data/data/com.termux/…) don't exist on the laptop: same file name in this resumes folder,
    // else make it again. (One application went out without its resume before this check.)
    if (resume && !existsSync(resume)) {
      const here = join(DATA, 'resumes', basename(resume));
      resume = existsSync(here) ? here : null;
      run('UPDATE jobs SET resume_path = ? WHERE id = ?', resume, job.id);
    }
    // A tailored resume is a snapshot of master.json at the time it was made: if the profile's facts were edited
    // since (a bullet added, a skill corrected), a cached resume_path from before that edit is stale -- regenerate
    // rather than keep sending out-of-date facts (found 2026-10-22: a resume tailored before that evening's profile
    // update kept going out on every retry after it, since nothing ever invalidated the cache).
    if (resume && existsSync(resume) && statSync(resume).mtimeMs < statSync(join(PROFILE, 'master.json')).mtimeMs) resume = null;
    // config.original_resume_only: the person's own PDF on every application, never a generated one (their instruction).
    if (config().original_resume_only) resume = PROFILE_RESUME.has(job.apply_type) ? null : resumeFile();
    else if (!resume && !PROFILE_RESUME.has(job.apply_type)) {  // Naukri and Wellfound send the profile resume: no tailoring needed
      const t = (job.score || 0) >= (config().tailor_min_score || 0) ? await tailor(job) : await baseResume(job.track || 'backend');
      resume = t.pdf;
      run('UPDATE jobs SET resume_path = ?, track = ? WHERE id = ?', resume, t.track, job.id);
    }
    // Tried before: Naukri then shows "Applied" for my own "Apply on company site" click, not for a sent form.
    job.tried = !!one('SELECT 1 FROM attempts WHERE job_id = ? LIMIT 1', job.id);
    job.unsent = job.tried && neverSent(all('SELECT status, reason FROM attempts WHERE job_id = ?', job.id));
    const t0 = Date.now();
    const res = await browserTask(`apply_${job.apply_type}`, { job, resume, dryRun }, 30 * 60e3)   // may wait behind a search task
      .catch((e) => { record(job, t0, { status: 'error', reason: e.message }); throw e; });
    record(job, t0, res);
    // The company's own posting (e.g. Workday ".../SW-Engineer_REF087844W"): referral notes cite its requisition ID.
    if (res.company_url) run('UPDATE jobs SET company_url = ? WHERE id = ?', res.company_url, job.id);
    log(`apply ${job.id}: ${JSON.stringify({ ...res, unknown: res.unknown?.length })}`);
    return settle({ ...job, resume_path: resume }, res);
  } catch (e) {
    logError('apply', e, { job: job.id, type: job.apply_type });
    if (e.rateLimited || /AI busy/.test(e.message)) { run("UPDATE jobs SET status = 'queued', attempts = attempts - 1 WHERE id = ?", job.id); return { status: 'later' }; }
    run("UPDATE jobs SET status = ?, status_note = ? WHERE id = ?", (job.attempts || 0) + 1 >= 3 ? 'failed' : 'queued', e.message.slice(0, 300), job.id);
    return { status: 'error', reason: e.message };
  }
}

// Every earlier attempt stopped before Submit was pressed, so a retry can't apply twice. Anything unclear (an error, a timeout,
// "no confirmation seen") counts as maybe sent. The Naukri-badge stop itself never reaches a form, and a form that rejected a
// field by name ("Please enter a valid LinkedIn URL.") was not sent either.
const BEFORE_SUBMIT = /^(could not find the application form|no fillable form found|no submit button found|form incomplete, Submit disabled|form check failed, not submitted|company form not confirmed|please enter a valid )/i;
export const neverSent = (attempts) => attempts.every((a) => a.status === 'needs_answer' || BEFORE_SUBMIT.test(a.reason || ''));

function record(job, t0, res) {
  try {
    run('INSERT INTO attempts(job_id, at, ms, task, status, reason, shot, filled, unknown, result) VALUES(?,?,?,?,?,?,?,?,?,?)',
      job.id, Date.now(), Date.now() - t0, `apply_${job.apply_type}`, res.status, String(res.reason || '').slice(0, 500), res.shot || null,
      res.filled?.length ?? null, res.unknown?.length ?? null, JSON.stringify(res).slice(0, 4000));
  } catch (e) { log(`record attempt: ${e.message}`); }
}

function settle(job, res) {
  const label = `${job.title} @ ${job.company}`;
  // Keep what was filled, so the hub can show "your answers for this form" with copy buttons.
  if (res.filled?.length || res.unknown?.length) run('UPDATE jobs SET form_answers = ? WHERE id = ?',
    JSON.stringify({ filled: res.filled || [], open: (res.unknown || []).map((u) => u.label), ...(res.sent_shot ? { shot: res.sent_shot } : {}) }), job.id);
  switch (res.status) {
    case 'applied':
      activity(`✅ APPLIED: ${label} (${job.score}%, ${job.source})`);
      run("UPDATE jobs SET status = 'applied', applied_at = ?, status_note = ? WHERE id = ?", Date.now(), res.shot || null, job.id);
      event('applied', `${label} (${job.score}%, ${job.source})`);
      tellSent(job, res);
      break;
    case 'needs_answer':
      activity(`❓ ${label}: needs your answer to ${res.unknown.length} question(s) — see Needs you on /jobs`);
      run("UPDATE jobs SET status = 'needs_answer', status_note = ? WHERE id = ?", `${res.unknown.length} question(s) for you`, job.id);
      for (const u of res.unknown) askOwner(u.label, { jobId: job.id, context: `${label} application`, kind: u.type, options: u.options?.length ? u.options : null, urgent: isNcr(job) && job.id });
      run('UPDATE jobs SET attempts = 0 WHERE id = ?', job.id);
      // Every question already has a saved answer the form still rejected (e.g. a school missing from its list): nothing
      // was asked, so waiting would requeue it forever. Hand it to the person instead.
      if (!one("SELECT 1 FROM asks WHERE job_id = ? AND status = 'open'", job.id)) {
        const fields = res.unknown.map((u) => u.label).join(', ');
        run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", `saved answer doesn't fit the form: ${fields}`, job.id);
        tell(`🖐 ${label}: my saved answer for "${fields}" isn't one of the form's options. Apply here yourself${config().original_resume_only ? '' : ' — the tailored resume is ready'}:\n${job.apply_url}`, { refKind: 'job', refId: job.id, urgent: isNcr(job) && job.id });
      }
      break;
    case 'manual':
      // Naukri/LinkedIn jobs that apply on the company's own site: hand them to the generic external applier.
      if (/company site|not Easy Apply/i.test(res.reason || '') && job.apply_type !== 'external') {
        run("UPDATE jobs SET apply_type = 'external', status = 'queued', attempts = 0, status_note = 'applies on company site' WHERE id = ?", job.id);
        break;
      }
      // Listed as an outside apply, but the LinkedIn page offers Easy Apply: back to the Easy Apply flow, once
      // (if that flow already sent it here, it stays with the person).
      if (/is Easy Apply/i.test(res.reason || '') && job.apply_type === 'external' && job.source === 'linkedin' && job.status_note !== 'applies on company site') {
        run("UPDATE jobs SET apply_type = 'linkedin', status = 'queued', attempts = 0, status_note = 'Easy Apply on LinkedIn' WHERE id = ?", job.id);
        break;
      }
      // CAPTCHA: act the same day: the posting may close within days (see expireStale in captcha.mjs). The Mac helper (scripts/finish.sh) opens it prefilled for the owner to solve and submit.
      if (/captcha/i.test(res.reason || '')) {
        run("UPDATE jobs SET status = 'captcha', status_note = ? WHERE id = ?", OWNER ? 'CAPTCHA: run ./scripts/finish.sh on the Mac' : 'needs you to finish a human check', job.id);
        activity(`🧩 ${label}: ${OWNER ? 'CAPTCHA — prefilled for you via ./scripts/finish.sh' : 'needs you to finish a human check'}`);
        import('./captcha.mjs').then(({ captchaCard }) => captchaCard(job, { urgent: job.id })).catch((e) => logError('captcha card', e, { job: job.id }));
        break;
      }
      run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", res.reason || 'needs you', job.id);
      tell(`🖐 Couldn't finish ${label} (${res.reason}). Apply here yourself${config().original_resume_only ? '' : ' — the tailored resume is ready'}:\n${job.apply_url}`, { refKind: 'job', refId: job.id, urgent: isNcr(job) && job.id });
      break;
    case 'email':                                     // the company takes applications by email: draft it, the person approves
      run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", `drafting an email application to ${res.email}`, job.id);
      import('./emailapply.mjs').then(({ draftEmailApp }) => draftEmailApp(job, res)).catch((e) => logError('email apply', e, { job: job.id }));
      break;
    case 'already_applied':
      run("UPDATE jobs SET status = 'applied', status_note = 'already applied before' WHERE id = ?", job.id);
      break;
    case 'closed':
      run("UPDATE jobs SET status = 'skipped', status_note = 'job closed' WHERE id = ?", job.id);
      setKv(`last_${BUCKET[job.apply_type]}`, 0);      // nothing was submitted: the next job needn't wait out the gap (a long queue of old jobs wasted slots on dead ones)
      break;
    case 'site_limit': {                              // the site's daily apply quota for this account is used up: retry the job tomorrow
      const b = BUCKET[job.apply_type];
      run("UPDATE jobs SET status = 'queued', attempts = attempts - 1, status_note = ? WHERE id = ?", 'site daily apply quota used up: retrying tomorrow', job.id);
      if (Date.now() >= Number(getKv(`limit_${b}`, 0))) {
        setKv(`limit_${b}`, Date.parse(`${istDate(Date.now() + 864e5)}T07:00:00+05:30`));
        activity(`⏸ ${job.source}: daily apply quota used up (${appliedToday(b)} sent by me today). Pausing ${job.source} until 07:00 tomorrow; other sites continue.`);
      }
      break;
    }
    case 'session_expired':
      run("UPDATE jobs SET status = 'queued', attempts = attempts - 1 WHERE id = ?", job.id);
      if (getKv(`session_${job.apply_type}`) !== 'expired') {
        run("INSERT INTO kv(key, value) VALUES(?, 'expired') ON CONFLICT(key) DO UPDATE SET value = 'expired'", `session_${job.apply_type}`);
        tell(OWNER ? `🔑 My ${job.apply_type} login expired. On the Mac run:\n  cd ~/job-agent && ./scripts/login.sh ${job.apply_type}\nUntil then I'll skip ${job.apply_type} jobs.` : `🔑 My ${job.apply_type} login expired. Send "login ${job.apply_type}" to sign in again. Until then I'll skip ${job.apply_type} jobs.`, { urgent: true });
      }
      break;
    case 'dry_run':                                   // form filled fine; submitted for real after "go live"
      run("UPDATE jobs SET status = 'ready', attempts = 0, status_note = ? WHERE id = ?", res.shot || 'dry run ok', job.id);
      event('dry_run', `${label} (${job.score}%) — form filled, not submitted`);
      break;
    default:
      // Submit was pressed but no confirmation showed: it may have gone through, so never press it again (that could apply twice).
      if (/no confirmation seen/i.test(res.reason || '')) {
        run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", 'submit pressed, no confirmation seen: check your email before applying again', job.id);
        tell(`🖐 ${label}: I pressed Submit but saw no confirmation, so it may or may not have gone through. Check your email for a confirmation before applying again.\n${job.apply_url}`, { refKind: 'job', refId: job.id });
        break;
      }
      run("UPDATE jobs SET status = ?, status_note = ? WHERE id = ?", (job.attempts || 0) + 1 >= 3 ? 'failed' : 'queued', (res.reason || res.status || '').slice(0, 300), job.id);
  }
  return res;
}

// "What I sent": after every application the person sees the answers as the page held them at Submit, the resume that
// went with it, and a screenshot of the filled form (silent: no ping for each one).
function tellSent(job, res) {
  const lines = (res.filled || []).filter((f) => f.label && f.value).slice(0, 30)
    .map((f) => `• ${f.label.slice(0, 80)}: ${String(f.value).replace(/\s+/g, ' ').slice(0, 120)}`);
  const resume = PROFILE_RESUME.has(job.apply_type) ? `your ${job.apply_type === 'naukri' ? 'Naukri' : 'Wellfound'} profile resume` : job.resume_path ? basename(job.resume_path) : null;
  tell([`✅ Applied: ${job.title} @ ${job.company}`, lines.length ? `What I sent:\n${lines.join('\n')}` : 'No questions beyond your profile.',
    resume ? `Resume: ${resume}` : ''].filter(Boolean).join('\n'),
  { images: [res.sent_shot].filter(Boolean), links: [{ label: 'Open job ↗', url: job.apply_url || job.url }].filter((l) => l.url), silent: true,
    files: !PROFILE_RESUME.has(job.apply_type) && job.resume_path ? [job.resume_path] : null });
}

export function todayStats() {
  const since = Date.parse(`${istDate()}T00:00:00+05:30`);
  const c = (sql, ...p) => one(sql, ...p).n;
  return {
    found: c('SELECT count(*) n FROM jobs WHERE found_at >= ?', since),
    matched: c('SELECT count(*) n FROM jobs WHERE found_at >= ? AND score >= ?', since, config().min_score),
    applied: appliedToday(),
    queued: c("SELECT count(*) n FROM jobs WHERE status = 'queued'"),
    waiting: c("SELECT count(*) n FROM jobs WHERE status = 'needs_answer'"),
    manual: c("SELECT count(*) n FROM jobs WHERE status = 'manual' AND found_at >= ?", since),
    interviews: c("SELECT count(*) n FROM jobs WHERE status = 'interview'"),
    appliedTotal: c("SELECT count(*) n FROM jobs WHERE applied_at IS NOT NULL"),
  };
}
