// LinkedIn's public (logged-out) job search, jobs posted in the last 24 hours. Every request waits its turn in src/ligate.mjs.
// A run does a few searches and the next run goes on from there, so each query + place + Easy Apply pass comes round about once a
// day. Applying itself happens in the browser with the owner's session.
import { guestReady } from '../ligate.mjs';
import { linkedinPaused } from '../liguard.mjs';
import { config, log } from '../core.mjs';
import { getKv, setKv, run } from '../db.mjs';
import { getText, htmlToText, decode, locationOk, titleOk } from './common.mjs';

const pick = (html, re) => decode((re.exec(html)?.[1] || '').replace(/<[^>]+>/g, '').trim());

const PAGE = 10;                                             // results per page (it was 25 once; stepping by 25 skipped 11-25)

// Options (the NCR watch, target companies): other locations/queries, page count, time window (r86400 = 24 h), and allJobs = one
// search for every job (Easy Apply included) instead of an Easy Apply pass plus a company-site pass. `max`: searches in this run,
// taking turns through the whole list; the place in it survives restarts. Without it every search is done.
export async function fetchLinkedin({ fresh = false, locations = null, queries: only = null, pages = 1, window = 'r86400', allJobs = false, levels = null, max = 0 } = {}) {
  const c = config();
  const queries = only || Object.values(c.tracks).flatMap((t) => t.queries);
  const seen = new Set();
  const out = [];
  if (linkedinPaused()) return out;
  const searches = [...new Set(queries)].flatMap((q) => (locations || c.locations.linkedin)
    .flatMap(({ location: loc, remote }) => (allJobs ? [false] : [true, false]).map((easy) => ({ q, loc, remote, easy }))));
  const turns = max ? Math.min(max, searches.length) : searches.length;
  for (let k = 0; k < turns; k++) {
    if (!guestReady('search')) return out;
    const i = max ? Number(getKv('linkedin_cursor', 0)) % searches.length : k, { q, loc, remote, easy } = searches[i];
    for (let start = 0; start < pages * PAGE; start += PAGE) {
      // f_TPR=r86400: last 24h; f_AL=true: Easy Apply (false: all jobs, applied on the company's site); f_E=2,3: entry + associate
      const url = `https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=${encodeURIComponent(q)}`
        + `&location=${encodeURIComponent(loc)}&f_TPR=${window}${easy ? '&f_AL=true' : ''}&f_E=${levels || c.linkedin_levels || '2%2C3'}${remote ? '&f_WT=2' : ''}&start=${start}`;
      let html;
      try { html = await getText(url, { kind: 'search' }); }
      catch (e) {
        log(`linkedin search: ${e.message}`);
        if (/^429/.test(e.message)) return out;
        break;
      }
      const cards = html.split('<li>').slice(1);
      if (!cards.length) break;                              // no more pages
      for (const card of cards) {
        const id = /jobPosting:(\d+)/.exec(card)?.[1];
        if (!id || seen.has(id)) continue;
        seen.add(id);
        const title = pick(card, /base-search-card__title[^>]*>([\s\S]*?)<\/h3>/);
        const company = pick(card, /base-search-card__subtitle[^>]*>([\s\S]*?)<\/h4>/);
        const location = pick(card, /job-search-card__location[^>]*>([\s\S]*?)<\/span>/);
        if (!titleOk(title) || !(remote || locationOk(location))) continue;
        // Easy Apply jobs are applied on LinkedIn; the rest go through their company site (browser/external.mjs).
        out.push({ fresh, id: `linkedin:${id}`, source: 'linkedin', apply_type: easy ? 'linkedin' : 'external',
          url: `https://www.linkedin.com/jobs/view/${id}/`, apply_url: `https://www.linkedin.com/jobs/view/${id}/`,
          title, company, location: remote ? `Remote · ${location}` : location, posted_at: pick(card, /datetime="([^"]+)"/) });
      }
      if (cards.length < PAGE) break;                        // that was the last page
    }
    if (max) setKv('linkedin_cursor', (i + 1) % searches.length);
  }
  return out;
}

// Openings at the people's target companies, searched by company name instead of waiting for a role search to turn them up.
// A few companies per run, taking turns; the place in the list survives restarts. Only for people with company_focus on.
export async function fetchCompanyJobs(perRun = 4) {
  const c = config(), names = c.referrals?.companies || [];
  if (!Number.isFinite(c.company_focus?.small_daily_cap) || !names.length) return [];
  const out = [];
  for (let k = 0; k < Math.min(perRun, names.length); k++) {
    const i = Number(getKv('company_jobs_cursor', 0)) % names.length, name = names[i];
    const same = new RegExp(`(^|[^a-z0-9])${name.toLowerCase().replace(/[.*+?^\${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`, 'i');
    if (!guestReady('search')) break;                         // this company keeps its turn
    const jobs = await fetchLinkedin({ fresh: true, locations: [{ location: 'India' }], queries: [name], pages: 1, window: 'r604800', allJobs: true });
    out.push(...jobs.filter((j) => same.test(j.company)));
    setKv('company_jobs_cursor', (i + 1) % names.length);
  }
  return out;
}

// Description is fetched lazily, only for jobs that survive the title/location filters and dedupe.
export async function linkedinDescription(job) {
  const id = job.id.split(':')[1];
  let html;
  try { html = await getText(`https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`); }
  catch (e) {
    // Taken down: stop retrying it every scoring round.
    if (/^404/.test(e.message)) run("UPDATE jobs SET status = 'skipped', status_note = 'job removed from LinkedIn' WHERE id = ?", job.id);
    throw e;
  }
  return htmlToText(/show-more-less-html__markup[^>]*>([\s\S]*?)<\/div>/.exec(html)?.[1] || '');
}
