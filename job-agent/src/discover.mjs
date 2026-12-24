// Discovery: pull jobs from every source, drop what fails cheap filters or is already known, score the rest,
// and queue the ones at or above min_score for applying.
import { config, log, sleep } from './core.mjs';
import { one, all, run, event, dedupeKey, getKv, setKv } from './db.mjs';
import { guestReady } from './ligate.mjs';
import { experienceOk, maxSalaryLpa } from './sources/common.mjs';
import { fetchAts } from './sources/ats.mjs';
import { fetchLinkedin, fetchCompanyJobs, linkedinDescription } from './sources/linkedin.mjs';
import { fetchRemotive } from './sources/remotive.mjs';
import { fetchFeeds, atsFromUrl } from './sources/feeds.mjs';
import { fetchAggregators } from './sources/aggregators.mjs';
import { fetchNaukri, fetchNaukriFresh } from './sources/naukri.mjs';
import { fetchWellfound } from './sources/wellfound.mjs';
import { scoreJob } from './score.mjs';
import { fetchNcr, ncrOn, ncrAuto, isNcr, ncrMin, NCR_NOTE } from './ncr.mjs';

export const SOURCES = { ats: fetchAts, linkedin: () => fetchLinkedin({ max: 15 }), remotive: fetchRemotive, naukri: fetchNaukri, feeds: fetchFeeds, aggregators: fetchAggregators, wellfound: fetchWellfound,
  fresh: async () => [...await fetchNaukriFresh(), ...await fetchLinkedin({ max: 3 })], ncr: fetchNcr, companies: fetchCompanyJobs };

// Any Greenhouse/Lever/Ashby link seen in a feed adds that company's board to the list searched directly.
function learnBoard(url) {
  const a = atsFromUrl(url);
  if (!a) return;
  const known = JSON.parse(getKv('ats_discovered', '{}'));
  known[a.kind] ||= [];
  if (!known[a.kind].includes(a.slug)) { known[a.kind].push(a.slug); setKv('ats_discovered', JSON.stringify(known)); log(`new ${a.kind} board: ${a.slug}`); }
}

function insert(job) {
  if (one('SELECT 1 FROM jobs WHERE id = ?', job.id)) return false;
  const dedupe = dedupeKey(job.company, job.title);
  // A 'manual' match was never sent, so it doesn't block a Naukri one-click posting of the same role: up to 23 Dec 2026, one
  // failed company-site copy ("could not find the application form", "needs an account") skipped 16 + 21 one-click jobs.
  // Once one of them is applied, that one blocks the rest, so it is still one application per company + title.
  const blocking = job.apply_type === 'naukri'
    ? "('queued','applying','ready','applied','needs_answer','claimed','interview')"
    : "('queued','applying','ready','applied','needs_answer','manual','claimed','interview')";
  const dup = one(`SELECT id FROM jobs WHERE dedupe = ? AND status IN ${blocking}`, dedupe);
  run(`INSERT INTO jobs(id, source, url, apply_url, apply_type, title, company, location, description, posted_at, dedupe, found_at, status, status_note, priority)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    job.id, job.source, job.url, job.apply_url, job.apply_type, job.title, job.company, job.location,
    job.description || '', job.posted_at || '', dedupe, Date.now(), dup ? 'skipped' : 'new', dup ? `same role as ${dup.id}` : null, job.fresh ? 1 : 0);
  return !dup;
}

export async function discover(sourceName) {
  // Browser-based sources wait while the phone cools down (thermal guard in agent.mjs).
  if (['naukri', 'fresh', 'ncr'].includes(sourceName) && getKv('thermal_pause') === '1') { log(`discover ${sourceName}: skipped, phone cooling down`); return 0; }
  let jobs = [];
  try { jobs = await SOURCES[sourceName](); } catch (e) { log(`discover ${sourceName}: ${e.message}`); return 0; }
  for (const j of jobs) learnBoard(j.apply_url);
  const added = jobs.filter(insert).length;
  log(`🔎 discover ${sourceName}: ${jobs.length} jobs match your filters, ${added} new`);
  return added;
}

// Score new jobs (oldest first). Stops quietly when the free LLM budget runs out; picks up next round.
export async function scoreNew(limit = 25) {
  const min = config().min_score;
  // While LinkedIn requests must wait (src/ligate.mjs) its jobs with no description can't be scored: leave them out so they don't fill the batch and block every other source.
  const noJd = !guestReady('jd') ? "AND NOT (source = 'linkedin' AND COALESCE(description, '') = '')" : '';
  const jobs = all(`SELECT * FROM jobs WHERE status = 'new' ${noJd} ORDER BY priority DESC, found_at LIMIT ?`, limit);
  let queued = 0, noTurn = false;
  for (const job of jobs) {
    if (!job.description && job.source === 'linkedin') {
      if (noTurn) continue;
      try { job.description = await linkedinDescription(job); run('UPDATE jobs SET description = ? WHERE id = ?', job.description, job.id); }
      catch (e) { noTurn = /^429/.test(e.message); log(`linkedin jd ${job.id}: ${e.message}`); continue; }
    }
    const lpa = maxSalaryLpa(job.description);
    if ((config().min_salary_lpa || 0) && lpa != null && lpa < config().min_salary_lpa) {
      run("UPDATE jobs SET status = 'filtered', status_note = ? WHERE id = ?", `pays up to ${lpa} LPA (< ${config().min_salary_lpa})`, job.id);
      continue;
    }
    if (!experienceOk(job.description)) {
      run("UPDATE jobs SET status = 'filtered', status_note = 'asks for more experience' WHERE id = ?", job.id);
      continue;
    }
    let s;
    try { s = await scoreJob(job); } catch (e) { if (e.rateLimited) break; log(`score ${job.id}: ${e.message}`); continue; }
    // Gurgaon/Noida (NCR watch): never applied automatically; a good match goes to the person's chat as a link instead.
    const ncr = ncrOn() && isNcr(job) && s.score >= ncrMin();
    // Auto-apply on: the same NCR matches that would have been cards go to the queue (NCR threshold, not the normal one).
    const status = ncr && !ncrAuto() ? 'manual' : ncr || s.score >= min ? 'queued' : 'scored';   // external sites too: browser/external.mjs
    run('UPDATE jobs SET score = ?, track = ?, score_reasons = ?, status = ?, status_note = ? WHERE id = ?', s.score, s.track, s.reasons, status,
      ncr && !ncrAuto() ? NCR_NOTE : null, job.id);
    if (status === 'queued') queued++;
    await sleep(6000);                                 // stay under the free tier's tokens-per-minute limit
  }
  return queued;
}
