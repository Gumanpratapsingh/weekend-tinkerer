// Gurgaon / Noida / Delhi NCR watch. The person is moving north: every good NCR match goes to their own chat as a link
// within minutes of being found, NCR is searched on its own every half hour, and those jobs are never applied to
// automatically (the person applies themselves). "ncr off" in the chat stops it; "ncr on" starts it again.
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { config, log, logError, activity, istHour, istDate, hasSession, resumeFile, sleep, OWNER } from './core.mjs';
import { one, all, run, getKv, setKv, dedupeKey } from './db.mjs';
import { tell, cardDone } from './whatsapp.mjs';
import { browserTask } from './browser.mjs';
import { askOwner } from './asks.mjs';
import { tailor, baseResume } from './tailor.mjs';
import { getText, htmlToText, decode } from './sources/common.mjs';
import { companyKey } from './companies.mjs';
import { linkedinPaused, linkedinHours } from './liguard.mjs';
import { guestReady } from './ligate.mjs';

run('CREATE TABLE IF NOT EXISTS ncr_sent (job_id TEXT PRIMARY KEY, sent_at INTEGER NOT NULL)');

// Naukri: "delhi-ncr" covers Gurugram, Noida and Delhi (its "ghaziabad"/"faridabad" pages fall back to all of India).
// LinkedIn: a Gurugram search returns the whole metro area (Noida and Delhi included); "Delhi NCR" resolves to Ohio.
const N = () => ({ enabled: true, every_min: 30, hours: [7, 23], min_score: 50, queries_per_run: 9, naukri: ['delhi-ncr'],
  linkedin: ['Gurugram, Haryana, India'], ...(config().ncr || {}) });
export const ncrOn = () => N().enabled !== false && getKv('ncr_off') !== '1';
// "ncr auto on": the watch keeps searching, but its finds are applied to like any other job instead of becoming cards.
export const ncrAuto = () => getKv('ncr_auto') === '1';
export const ncrEvery = () => N().every_min;
const NCR = /\b(gurugram|gurgaon|noida|greater noida|delhi|new delhi|ncr|ghaziabad|faridabad)\b/i;
export const isNcr = (job) => NCR.test(String(job?.location || ''));
export const ncrMin = () => N().min_score;
export const NCR_NOTE = 'NCR job: apply yourself (link sent to your chat)';

// The NCR searches, in short runs that survive restarts: MNC Workday sites (every 2 h), then LinkedIn and Naukri for a slice
// of the person's role queries. The place in the query list is saved after every query, so a restart resumes instead of
// starting over. The first full pass looks back a week; after that, the last day.
export async function fetchNcr() {
  const c = config(), n = N();
  const queries = [...new Set(Object.values(c.tracks).flatMap((t) => t.queries))];
  const out = [];
  if (Date.now() - Number(getKv('ncr_workday_at', 0)) > 2 * 3600e3) {
    const { fetchWorkday } = await import('./sources/workday.mjs');
    out.push(...(await fetchWorkday(n.workday_cities || ['Gurgaon', 'Gurugram', 'Noida', 'Delhi']).catch((e) => { log(`ncr workday: ${e.message}`); return []; })).filter(isNcr));
    setKv('ncr_workday_at', Date.now());
  }
  const backfill = getKv('ncr_backfill') !== 'done';
  const per = Math.min(backfill ? 6 : n.queries_per_run, queries.length);
  const { fetchLinkedin } = await import('./sources/linkedin.mjs');
  const { toJobs } = await import('./sources/naukri.mjs');
  // Night (23:00-05:00): only sources that don't use the person's account (Workday, LinkedIn public search). Naukri searches
  // run as their logged-in session, so they rest at night; everything found overnight is scored and ready by the morning.
  const h = istHour(), night = h >= 23 || h < 5;
  const naukriOk = !night && hasSession('naukri') && getKv('session_naukri') !== 'expired';
  // LinkedIn: two queries per run with their own place in the list, because its requests are few (src/ligate.mjs).
  for (let k = 0; k < Math.min(2, queries.length) && guestReady('search'); k++) {
    const i = Number(getKv('ncr_li_cursor', 0)) % queries.length;
    out.push(...(await fetchLinkedin({ fresh: true, locations: n.linkedin.map((location) => ({ location })), queries: [queries[i]], pages: backfill ? 2 : 1,
      window: backfill ? 'r604800' : 'r86400', allJobs: true, levels: '2%2C3%2C4' }).catch(() => [])).filter(isNcr));   // + Mid-Senior: many 2-4 yr roles
    setKv('ncr_li_cursor', (i + 1) % queries.length);
  }
  for (let k = 0; k < per; k++) {
    const i = Number(getKv('ncr_cursor', 0)) % queries.length, q = queries[i];
    if (naukriOk) for (const location of n.naukri) {
      const r = await browserTask('naukri_search', { plan: [{ location, queries: [q] }], experience: c.experience_years,
        pages: backfill ? 3 : 2, jobAge: backfill ? 7 : 1 }, 15 * 60e3).catch((e) => { log(`ncr naukri "${q}": ${e.message}`); return { jobs: [] }; });
      if (r.status !== 'session_expired') out.push(...await toJobs((r.jobs || []).filter((j) => NCR.test(j.location || '')), true));
    }
    setKv('ncr_cursor', (i + 1) % queries.length);
    if (backfill && i + 1 >= queries.length) { setKv('ncr_backfill', 'done'); log('ncr: first week-long pass done'); break; }
  }
  return out;
}

// NCR jobs anywhere short of applied: the queue, waiting on a question, failed or stuck on a CAPTCHA, or scored under the
// apply threshold but above the NCR one (last two weeks). All handed over as links instead of being applied to.
export function ncrSweep() {
  if (!ncrOn() || ncrAuto()) return 0;
  const rows = all(`SELECT id, location FROM jobs WHERE status IN ('queued','ready','needs_answer')
    OR (found_at >= ? AND (status IN ('failed','captcha') OR (status = 'scored' AND score >= ?)))`, Date.now() - 14 * 864e5, ncrMin()).filter(isNcr).filter((r) => !getKv(`ncrapply:${r.id}`));   // jobs the person asked the agent to apply to stay in the pipeline
  for (const r of rows) {
    run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", NCR_NOTE, r.id);
    run("UPDATE asks SET status = 'dismissed' WHERE job_id = ? AND status = 'open'", r.id);   // no questions for a job they apply to
  }
  if (rows.length) activity(`📍 ${rows.length} Gurgaon/Noida job(s) moved to "apply yourself" — links go to your chat`);
  return rows.length;
}

// Each unsent NCR match (good matches from the last two weeks) as its own card in the "📍 Delhi NCR jobs" chat, best first:
// an "Open job" link plus Fill & show me / I applied / Not for me. Ten per run so the chat stays readable.
export async function ncrNotify() {
  if (!ncrOn() || ncrAuto()) return 0;
  const [from, to] = N().hours, h = istHour();
  if (h < from || h >= to) return 0;                            // found at night: sent in the morning
  if (getKv('ncr_chat_v2') !== 'done') { run('DELETE FROM ncr_sent'); setKv('ncr_chat_v2', 'done'); }   // re-send the earlier text links as cards
  const rows = all(`SELECT id, title, company, location, score, apply_url, url, posted_at FROM jobs WHERE status = 'manual' AND score >= ?
    AND found_at >= ? AND id NOT IN (SELECT job_id FROM ncr_sent) ORDER BY score DESC, found_at DESC`, ncrMin(), Date.now() - 14 * 864e5)
    .filter(isNcr).slice(0, 10);
  if (rows.length) say(`📍 ${rows.length} new Gurgaon/Noida job${rows.length > 1 ? 's' : ''} ↓`);   // the one ping for this batch
  for (const j of rows) {
    const posted = j.posted_at && !/^\d{4}-/.test(j.posted_at) ? ` · ${j.posted_at}` : '';
    tell(`📍 ${j.title} @ ${j.company} · ${j.score}%\n${j.location}${posted}`,
      { chat: 'ncr', refKind: 'ncrjob', refId: j.id, links: [{ label: 'Open job ↗', url: j.apply_url || j.url }], silent: true });
    run('INSERT OR IGNORE INTO ncr_sent(job_id, sent_at) VALUES(?,?)', j.id, Date.now());
  }
  if (rows.length) log(`ncr: sent ${rows.length} card(s)`);
  return rows.length;
}

// Auto-apply switched on: the cards still waiting go to the queue, and their buttons close.
export function ncrAutoOn() {
  setKv('ncr_auto', '1');
  const rows = all("SELECT id FROM jobs WHERE status = 'manual' AND status_note = ?", NCR_NOTE);
  for (const r of rows) { run("UPDATE jobs SET status = 'queued', attempts = 0, status_note = 'NCR auto-apply' WHERE id = ?", r.id); cardDone('ncrjob', r.id, 'Auto-applying'); }
  return rows.length;
}

function say(text, more = {}) { return tell(text, { chat: 'ncr', ...more }); }
const label = (j) => `${j.title} @ ${j.company}`;

// A job link pasted in the NCR chat: known job, or a new row (Naukri / LinkedIn / any company page).
async function jobFromUrl(url) {
  let m, base;
  if ((m = /naukri\.com\/.*?-(\d{9,})(?:[/?#]|$)/.exec(url))) base = { id: `naukri:${m[1]}`, source: 'naukri', apply_type: 'naukri', url, apply_url: url };
  else if ((m = /linkedin\.com\/jobs\/(?:view\/(?:[^/?#]*-)?|.*[?&]currentJobId=)(\d{6,})/.exec(url))) {
    const u = `https://www.linkedin.com/jobs/view/${m[1]}/`;
    base = { id: `linkedin:${m[1]}`, source: 'linkedin', apply_type: 'linkedin', url: u, apply_url: u };
  } else base = { id: `paste:${createHash('sha1').update(url).digest('hex').slice(0, 12)}`, source: 'paste', apply_type: 'external', url, apply_url: url };
  const known = one('SELECT * FROM jobs WHERE id = ?', base.id);
  if (known) return known;
  let title = 'Job from your link', company = '', location = '', description = '';
  try {
    if (base.source === 'naukri') {
      const d = await browserTask('naukri_job', { jobId: base.id.split(':')[1], url }, 90000);
      description = htmlToText(d.description || ''); if (d.external) base.apply_type = 'external';
    } else if (base.source === 'linkedin') {
      const html = await getText(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${base.id.split(':')[1]}`, { kind: 'urgent' });
      const pick = (re) => decode((re.exec(html)?.[1] || '').replace(/<[^>]+>/g, '').trim());
      title = pick(/top-card-layout__title[^>]*>([\s\S]*?)<\/h2>/) || title;
      company = pick(/topcard__org-name-link[^>]*>([\s\S]*?)<\/a>/);
      location = pick(/topcard__flavor--bullet[^>]*>([\s\S]*?)<\/span>/);
      description = htmlToText(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] || '');
    }
  } catch (e) { log(`ncr paste ${base.id}: ${e.message}`); }
  if (base.source === 'naukri') { const t = /naukri\.com\/job-listings-(.+?)-\d{9,}/.exec(url)?.[1] || ''; title = t.replace(/-/g, ' ') || title; }
  run(`INSERT INTO jobs(id, source, url, apply_url, apply_type, title, company, location, description, posted_at, dedupe, found_at, status, status_note, priority)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'manual','pasted in the NCR chat',1)`, base.id, base.source, base.url, base.apply_url, base.apply_type, title, company, location,
    description, '', dedupeKey(company, title), Date.now());
  return one('SELECT * FROM jobs WHERE id = ?', base.id);
}

// Fill-and-show: fill the form WITHOUT submitting, send the screenshots, submit only on "✓ Submit". The answers used are kept
// (kv fillans:<job>) so the real submit types exactly what the screenshots show.
// chat: 'ncr' (the NCR chat) or null (the person's main chat: review mode for new people, see apply.mjs reviewJob).
export async function ncrFill(jobId, { chat = 'ncr' } = {}) {
  const say = (text, more = {}) => tell(text, { chat, ...more });
  setKv(`fillchat:${jobId}`, chat || '');
  let job = one('SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) return say('I can\'t find that job any more.');
  if (job.status === 'applied') return say(`✅ Already applied: ${label(job)}.`);
  say(`🖊 Filling ${label(job)} — I won't submit. Screenshots in a minute or two.`);
  setKv(`fillans:${job.id}`, '{}');
  let resume = job.resume_path && existsSync(job.resume_path) ? job.resume_path : null;
  if (config().original_resume_only) resume = job.apply_type === 'naukri' ? null : resumeFile();   // their own PDF, never a generated one
  else if (!resume && job.apply_type !== 'naukri') {
    try { const t = job.description ? await tailor(job) : await baseResume(job.track || 'backend'); resume = t.pdf; run('UPDATE jobs SET resume_path = ? WHERE id = ?', resume, job.id); }
    catch (e) { log(`ncr fill resume: ${e.message}`); resume = resumeFile(); }
  }
  // A retry: Naukri's Applied badge may be only my own earlier company-site click (the queue sets the same flag in apply.mjs).
  const tried = !!one('SELECT 1 FROM attempts WHERE job_id = ? LIMIT 1', job.id);
  let res = await browserTask(`apply_${job.apply_type}`, { job: { ...job, tried }, resume, dryRun: true }, 30 * 60e3).catch((e) => ({ status: 'error', reason: e.message }));
  if (job.apply_type === 'linkedin' && res.status === 'manual' && /company site|not Easy Apply/i.test(res.reason || '')) {
    run("UPDATE jobs SET apply_type = 'external' WHERE id = ?", job.id); job = one('SELECT * FROM jobs WHERE id = ?', job.id);
    res = await browserTask('apply_external', { job: { ...job, tried }, resume, dryRun: true }, 30 * 60e3).catch((e) => ({ status: 'error', reason: e.message }));
  }
  // LinkedIn's search listed it as an outside apply, but the job page offers Easy Apply (apply.mjs does the same switch for the queue):
  // use the Easy Apply flow. This was the "is Easy Apply. Apply on the site yourself" message on Fill & show me.
  if (job.apply_type === 'external' && job.source === 'linkedin' && res.status === 'manual' && /is Easy Apply/i.test(res.reason || '')) {
    run("UPDATE jobs SET apply_type = 'linkedin' WHERE id = ?", job.id); job = one('SELECT * FROM jobs WHERE id = ?', job.id);
    res = await browserTask('apply_linkedin', { job: { ...job, tried }, resume, dryRun: true }, 30 * 60e3).catch((e) => ({ status: 'error', reason: e.message }));
  }
  const open = [{ label: 'Open job ↗', url: job.apply_url || job.url }];
  switch (res.status) {
    case 'dry_run': {
      const shots = (res.shots?.length ? res.shots : [res.shot]).filter(Boolean).slice(0, 8);
      if (!chat) setKv(`review:${job.id}`, Date.now());          // review mode: this card is what the person is reviewing
      const how = job.apply_type === 'naukri' ? 'Naukri applies with your Naukri profile and answers its questions from your memory.' : `Resume: ${resume ? resume.split('/').pop() : 'your profile resume'}.`;
      return say(`📋 Filled ${label(job)} — nothing submitted yet. Check the ${shots.length} screenshot(s) above. ${how}\nSubmit it?`,
        { refKind: 'ncrsubmit', refId: job.id, images: shots, links: open, files: job.apply_type !== 'naukri' && resume ? [resume] : null });
    }
    case 'needs_answer': {
      setKv(`ncrwait:${job.id}`, '1');
      for (const u of res.unknown || []) askOwner(u.label, { jobId: job.id, context: `${label(job)} application`, kind: u.type, options: u.options?.length ? u.options : null, chat });
      return say(`❓ ${label(job)} asks ${(res.unknown || []).length} question(s) I don't know yet (above). Answer them and I'll fill it again automatically.`,
        { images: res.shot ? [res.shot] : [], links: open, urgent: job.id });
    }
    case 'already_applied': run("UPDATE jobs SET status = 'applied', status_note = 'already applied before' WHERE id = ?", job.id); return say(`✅ Already applied to ${label(job)}.`);
    case 'closed': run("UPDATE jobs SET status = 'skipped', status_note = 'job closed' WHERE id = ?", job.id); return say(`🚫 ${label(job)} is closed.`);
    case 'email': return say(`✉️ ${label(job)} takes applications by email: ${res.email}.`, { links: open });
    default:
      if (/captcha/i.test(res.reason || '')) return captchaHandoff(job, res, chat);
      return say(`🖐 Couldn't fill ${label(job)}: ${String(res.reason || res.status).slice(0, 200)}. Apply on the site yourself.`, { images: res.shot ? [res.shot] : [], links: open, urgent: job.id });
  }
}

// CAPTCHA: same handoff as the queue (apply.mjs): the job waits in the CAPTCHA list and scripts/finish.sh on the Mac opens it prefilled.
function captchaHandoff(job, res, chat = 'ncr') {
  run("UPDATE jobs SET status = 'captcha', status_note = ? WHERE id = ?", OWNER ? 'CAPTCHA: run ./scripts/finish.sh on the Mac' : 'needs you to finish a human check', job.id);
  return import('./captcha.mjs').then(({ captchaCard }) => captchaCard(job, { chat, images: res.shot ? [res.shot] : null, urgent: job.id }));
}

// "✓ Submit" after the screenshots: the real application, same answers, then the confirmation screenshot.
export async function ncrSubmit(jobId) {
  const chat = getKv(`fillchat:${jobId}`, 'ncr') || null;
  const say = (text, more = {}) => tell(text, { chat, ...more });
  run('DELETE FROM kv WHERE key = ?', `review:${jobId}`);
  const job = one('SELECT * FROM jobs WHERE id = ?', jobId);
  if (!job) return say('I can\'t find that job any more.');
  if (job.status === 'applied') return say(`✅ Already applied: ${label(job)}.`);
  say(`🚀 Submitting ${label(job)}…`);
  const { applyJob } = await import('./apply.mjs');
  const res = await applyJob({ ...job, attempts: 0 }, { dryRun: false }).catch((e) => ({ status: 'error', reason: e.message }));
  run('DELETE FROM kv WHERE key = ?', `fillans:${job.id}`);
  const shots = res.shot ? [res.shot] : [];
  if (res.status === 'applied') return say(`✅ Applied: ${label(job)}.`, { images: shots });
  if (/captcha/i.test(res.reason || '')) return captchaHandoff(job, res, chat);
  if (res.status !== 'needs_answer') run("UPDATE jobs SET status = 'manual', status_note = ? WHERE id = ?", chat === 'ncr' ? NCR_NOTE : String(res.reason || res.status).slice(0, 300), job.id);
  return say(`⚠️ ${label(job)} didn't go through: ${String(res.reason || res.status).slice(0, 200)}. ${res.status === 'needs_answer' ? 'Answer the question(s) and tap Fill again.' : 'Apply on the site yourself.'}`,
    { images: shots, links: [{ label: 'Open job ↗', url: job.apply_url || job.url }], urgent: job.id });
}

// Taps on the NCR cards.
export async function ncrAction(ref, value) {
  const id = ref.ref_id, v = String(value || '').toLowerCase();
  const done = (text) => cardDone(ref.ref_kind, id, text);
  if (ref.ref_kind === 'ncrjob') {
    if (v === 'fill') { done('Filling…'); ncrFill(id).catch((e) => log(`ncr fill ${id}: ${e.message}`)); return; }   // minutes: never make the tap wait
    if (v === 'referral') {                                  // the card stays open: Fill / I applied still work afterwards
      if (Date.now() - Number(getKv(`ncrref:${id}`, 0)) < 15 * 60e3) return say('🤝 Already looking for people at that company. The drafts will appear here in a minute.');   // double taps
      setKv(`ncrref:${id}`, Date.now());
      const { refForJob } = await import('./referrals.mjs');
      refForJob(id, { chat: 'ncr' }).catch((e) => log(`ncr referral ${id}: ${e.message}`));
      return;
    }
    if (v === 'applied') { run("UPDATE jobs SET status = 'applied', applied_at = ?, status_note = 'applied by you' WHERE id = ?", Date.now(), id); return done('Applied ✓'); }
    if (v === 'skip') { run("UPDATE jobs SET status = 'skipped', status_note = 'not for me (NCR chat)' WHERE id = ?", id); return done('Skipped'); }
  }
  if (ref.ref_kind === 'ncrsubmit') {
    if (v === 'submit') { done('Submitting…'); ncrSubmit(id).catch((e) => log(`ncr submit ${id}: ${e.message}`)); return; }
    run('DELETE FROM kv WHERE key = ?', `fillans:${id}`);
    if (getKv(`review:${id}`)) { run('DELETE FROM kv WHERE key = ?', `review:${id}`); run("UPDATE jobs SET status = 'skipped', status_note = 'not submitted: you cancelled it after review' WHERE id = ?", id); }
    return done('Cancelled — not submitted');
  }
}

// After an answer: re-fill NCR jobs that were waiting only on questions.
export async function ncrAfterAnswer() {
  for (const r of all("SELECT key FROM kv WHERE key LIKE 'ncrwait:%'")) {
    const id = r.key.slice('ncrwait:'.length);
    if (one("SELECT 1 FROM asks WHERE job_id = ? AND status = 'open'", id)) continue;
    run('DELETE FROM kv WHERE key = ?', r.key);
    await ncrFill(id, { chat: getKv(`fillchat:${id}`, 'ncr') || null });
  }
}

// What can be said in the NCR chat (the chat also shows these as buttons above the message box).
export const NCR_HELP = `📍 This chat is for Delhi NCR jobs. What you can do here:
• Paste a job link: I fill the form and send screenshots; nothing is submitted until you tap ✓ Submit.
• ncr: the best Gurgaon/Noida jobs waiting for you
• ncr aside: companies where nobody came up on LinkedIn (kept aside for you)
• ncr referrals off / on: stop or restart my automatic connection requests to people who could refer you
• ncr auto on / off: I apply to NCR jobs myself (the watch keeps searching, no cards) / back to cards for you
• ncr off / on: stop or restart this whole NCR watch (off: NCR jobs go back to normal auto-apply)
Each job card has buttons: Fill & show me · Find referral · I applied · Not for me.`;

// Free text in the NCR chat: a job link to fill, an answer ("Q12 …"), or help.
export async function ncrChat(text) {
  const urls = [...new Set((text.match(/https?:\/\/\S+/g) || []).map((u) => u.replace(/[)>.,]+$/, '')))].slice(0, 10);
  if (urls.length > 1) say(`🖊 ${urls.length} links — filling them one by one, screenshots for each. Nothing is submitted until you tap ✓ Submit.`);
  for (const u of urls) { const job = await jobFromUrl(u); await ncrFill(job.id); }
  if (urls.length) return;
  if (/^ncr( referrals| aside| auto)?( on| off)?$/i.test(text.trim())) { const { handleOwner } = await import('./commands.mjs'); return handleOwner(text.trim().toLowerCase()); }
  const qm = /^q(\d+)[:\s]+([\s\S]+)$/i.exec(text.trim());
  if (qm) { const { onAnswered } = await import('./commands.mjs'); return onAnswered(+qm[1], qm[2]); }
  return say(NCR_HELP);
}

// Automatic connections: the best recent matches (NCR ones first, then any other) whose company nobody was asked at yet get the 🤝 Find referral search
// (former colleagues, school alumni, senior people in NCR) and PLAIN connection requests go to the top few, so some have
// accepted by the time the person opens the job. The referral message itself still waits for their OK. One job an hour at
// most in the daytime (LinkedIn limits people searches and invites).
// Recruiting agencies and "hiring for a client" posts: nobody inside them can refer you to the actual employer.
const AGENCY = /(talent|hiring|recruit|staffing|placement|manpower|headhunt)|\b(consultants?|consultancy|hr (solutions?|services)|careers?|jobs?|search partners|training|outsourc\w*|for (a|our) client|client of)\b/i;
let inflight = 0;
export async function ncrReferrals() {
  if (getKv('ncr_ref_off') === '1') return;
  if (!linkedinHours() || linkedinPaused() || !hasSession('linkedin') || getKv('session_linkedin') === 'expired') return;
  if (Date.now() < Number(getKv('ncr_ref_backoff', 0))) return;                                       // LinkedIn did not answer: wait a while
  const key = `ncr_ref_n:${istDate()}`;                                                              // company lookups today (LinkedIn limits people searches)
  const room = Math.min((config().ncr?.parallel || 3) - inflight, (config().ncr?.lookups_per_day || 20) - Number(getKv(key, 0)));
  if (room <= 0) return;
  // A backlog of already-queued plain requests pauses new lookups — but never for NCR jobs: the person is moving north,
  // so those referrals matter even while the general (non-NCR) queue is full.
  const backlogged = one("SELECT count(*) n FROM referrals WHERE stage = 'approved' AND source = 'auto'").n >= 12;
  const asked = new Set(all('SELECT DISTINCT company c FROM referrals').map((r) => companyKey(r.c)));
  const taken = new Set();
  const fresh = (j) => j.company && !asked.has(companyKey(j.company)) && !taken.has(companyKey(j.company)) && !AGENCY.test(`${j.company} ${j.title}`);
  // NCR jobs first, then any other good match (queued ones too: the request goes out before the application does).
  const rows = all(`SELECT * FROM jobs WHERE status IN ('queued','manual','applied') AND score >= ? AND found_at >= ? ORDER BY score DESC, found_at DESC LIMIT 200`,
    Math.max(ncrMin(), 65), Date.now() - 7 * 864e5);
  const picks = [];
  for (const j of ncrOn() ? rows.filter(isNcr) : []) if (picks.length < room && fresh(j)) { picks.push(j); taken.add(companyKey(j.company)); }
  if (!backlogged) for (const j of rows) if (picks.length < room && fresh(j)) { picks.push(j); taken.add(companyKey(j.company)); }
  if (!picks.length) return;
  const { connectForJob } = await import('./referrals.mjs');
  picks.forEach((job, i) => {          // side by side, a few seconds apart: nothing waits for another company, for LinkedIn, or for the applying
    inflight++; setKv(key, Number(getKv(key, 0)) + 1);
    sleep(i * 4000).then(() => connectForJob(job.id)).catch((e) => logError('auto connect', e, { job: job.id })).finally(() => { inflight--; });
  });
}
