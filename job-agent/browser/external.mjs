// Any other careers site: follow the Apply links to the real application form and fill it with the generic engine.
// Hands the job back to the owner only for account walls (we never create accounts), CAPTCHAs (never bypassed),
// or questions only the owner can answer.
import { siteContext, shotPath, progress, capture } from './session.mjs';
import { fillForm, captchaVisible } from './forms.mjs';
import ats from './ats.mjs';
import { isWorkday, applyWorkday } from './workday.mjs';
import { solveCaptcha, solverConfigured } from './captcha-solver.mjs';

// Sites that require creating a candidate account before applying.
// JobDiva's apply form is a login-only route; PeopleStrong shows "Please login to apply" (BMW Techworks' job list has one
// "Register And Apply" per job: clicking each in turn ran out the 12-minute task limit, 4 times on 2026-11-18).
const ACCOUNT_WALL = /jobdiva\.com|peoplestrong\.com|taleo\.net|icims\.com|successfactors|oraclecloud\.com|brassring|jobvite\.com\/.*\/login|darwinbox|ultipro|paylocity|adp\.com|kenexa|phenompeople.*login|passport\.amazon\.jobs|idmsa\.apple\.com|talent\.cognizant\.com\/\d+\/login/i;
const SIGNIN_WALL = /sign in to apply|sign in or create your (candidate )?(profile|account)|send (a )?login code|(log ?in|sign ?in) to apply|create an account to apply/i;
// "Submit your application now" (Persistent) has no "apply" in it and was never clicked.
const APPLY_TEXT = /^(apply( now| for this (job|position|role))?|apply on company (site|website)|easy apply|i'?m interested|submit (your )?application( now)?|start application|apply online|jetzt bewerben)$/i;
// New tabs that are ad/analytics trackers, not the job page (e.g. a doubleclick tab opened by the Apply click).
const TRACKER = /doubleclick\.net|googleadservices|googlesyndication|google-analytics|googletagmanager|facebook\.com\/tr|bat\.bing|linkedin\.com\/px|ads\.|adservice|analytics\./i;
// "Application and CV submitted successfully!" (Lovee, twice on 2026-12-23) and Webflow's "Your submission has been received!" were sent but read as failed.
// So was Elementor's "Your submission was successful." (Clar Aqua, 2026-12-26).
const DONE = /thank(s| you) for (applying|your (application|interest))|application (has been )?(submitted|received|sent)|we('ve| have) received your application|we('ve| have) got your (submission|application)|successfully (submit?ted|applied)|your application is on (its|the) way|thanks? (you )?for submitting|application and (cv|resume) submitted|your submission (has been received|(was|is|has been) successful)/i;

export async function knownAts(url) {
  const m = /(?:boards|job-boards)\.greenhouse\.io\/([\w-]+)\/jobs\/(\d+)|greenhouse\.io\/embed\/job_app\?.*for=([\w-]+).*token=(\d+)/.exec(url);
  if (m) return { task: 'apply_greenhouse', id: `greenhouse:${m[1] || m[3]}:${m[2] || m[4]}`, apply_url: url };
  const l = /jobs\.lever\.co\/([\w-]+)\/([0-9a-f-]{36})/.exec(url);
  if (l) return { task: 'apply_lever', id: `lever:${l[1]}:${l[2]}`, apply_url: `https://jobs.lever.co/${l[1]}/${l[2]}/apply` };
  const a = /jobs\.ashbyhq\.com\/([\w.-]+)\/([0-9a-f-]{36})/.exec(url);
  if (a) return { task: 'apply_ashby', id: `ashby:${a[1]}:${a[2]}`, apply_url: `https://jobs.ashbyhq.com/${a[1]}/${a[2]}/application` };
  // CareerPuck is a front page over a Greenhouse board: its Apply only scrolls to an email box, but the same job id opens the real
  // form on Greenhouse (TrueFoundry 2026-12-25). Only when Greenhouse knows that job: other CareerPuck boards sit on other systems.
  const c = /app\.careerpuck\.com\/job-board\/([\w-]+)\/job\/(\d+)/.exec(url);
  if (c && await fetch(`https://boards-api.greenhouse.io/v1/boards/${c[1]}/jobs/${c[2]}`, { signal: AbortSignal.timeout(15000) }).then((r) => r.ok, () => false))
    return { task: 'apply_greenhouse', id: `greenhouse:${c[1]}:${c[2]}`, apply_url: url };
  return null;
}

// Small company sites often take applications by email ("send your resume to jobs@…", or an Apply link that is a
// mailto: with the role in the subject). Pick the address for this job: a mailto whose subject matches the title best,
// else one careers-style address named on the page. Returns {email, subject} or null.
export async function emailApply(page, job) {
  const found = await page.evaluate(() => {
    // Skip honeypot-style links hidden from people (aria-hidden or pushed off-screen); hidden modals are fine.
    const trap = (a) => a.getAttribute('aria-hidden') === 'true' || a.getAttribute('tabindex') === '-1' || /-9999px|opacity-\[0\.0/.test(a.className || '');
    const all = [...document.querySelectorAll('a[href^="mailto:" i]')].filter((a) => !trap(a));
    const links = all.map((a) => a.getAttribute('href'));
    const onApply = all.filter((a) => /apply/i.test(a.innerText || a.getAttribute('aria-label') || '')).map((a) => a.getAttribute('href'));
    const text = document.body.innerText || '';
    const said = [...text.matchAll(/(?:send|email|mail|forward|share)[^.\n]{0,60}?(?:resume|cv|profile|application)[^.\n]{0,40}?([\w.+-]+@[\w-]+(?:\.[\w-]+)+)/gi)].map((m) => m[1]);
    return { links, onApply, said };
  }).catch(() => ({ links: [], onApply: [], said: [] }));
  const norm = (x) => ` ${String(x || '').toLowerCase().replace(/\.net\b/g, 'dot net').replace(/[^a-z0-9]+/g, ' ')} `;
  const words = (x) => norm(x).trim().split(' ').filter((w) => w.length > 1 && !/^(the|and|for|of|in|at|to|sr|jr|ii|iii)$/.test(w));
  const want = words(job.title);
  const opts = found.links.map((h) => {
    const m = /^mailto:([^?]+)(?:\?(.*))?$/i.exec(h || '');
    if (!m) return null;
    const subject = decodeURIComponent((/(?:^|&)subject=([^&]*)/i.exec(m[2] || '') || [])[1] || '').replace(/\+/g, ' ');
    const have = words(subject);
    const overlap = want.filter((w) => have.includes(w)).length;
    return { email: decodeURIComponent(m[1]).trim(), subject, score: subject ? overlap / Math.max(1, want.length) : 0 };
  }).filter((o) => o && /@/.test(o.email) && !/privacy|support|info@|sales|press|media|legal|abuse|noreply|no-reply/i.test(o.email));
  const best = opts.filter((o) => o.subject).sort((a, b) => b.score - a.score)[0];
  if (best && best.score >= 0.5) return { email: best.email, subject: best.subject };
  if (opts.some((o) => o.subject)) return null;                     // role-specific addresses, none for this role
  const one = (list) => { const u = [...new Set(list.map((e) => String(e).replace(/^mailto:/i, '').split('?')[0].trim().toLowerCase()))].filter((e) => /@/.test(e)); return u.length === 1 ? u[0] : null; };
  // 1) "send your resume to X" on the page, 2) the address behind the Apply button, 3) one careers-style address.
  const pick = one(found.said) || one(found.onApply)
    || one(opts.map((o) => o.email).filter((e) => /career|job|hr|recruit|talent|hiring|resume|cv|people/i.test(e)));
  return pick ? { email: pick, subject: '' } : null;
}

// Form that looks like a job application: has a file input, or an email field plus a few others.
// The page's fillable form is a contact / demo / job-alert / newsletter form, not a job application: skip it rather than
// hand someone's details to a sales or alert widget (IDFC: job-alert sign-up filled 24 times). Unclear forms still go ahead.
async function notApplication(page) {
  return page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const inputs = [...document.querySelectorAll('input, textarea, select')].filter((e) => e.type === 'file' || (vis(e) && !['hidden', 'submit', 'button'].includes(e.type)));
    if (!inputs.length) return false;
    const fieldText = inputs.map((e) => `${e.labels?.[0]?.innerText || ''} ${e.placeholder || ''} ${e.name || ''} ${e.getAttribute('aria-label') || ''}`).join(' ');
    // Each field's surroundings: the nearest ancestor with some words in it (a bare <form> often has none).
    const around = (e) => { let a = e.parentElement; while (a && a !== document.body && (a.innerText || '').trim().length < 60) a = a.parentElement; return a && a !== document.body ? a.innerText.slice(0, 600) : ''; };
    const formText = [...new Set(inputs.map(around))].join(' ');
    // Only an email box (a job-alert or newsletter sign-up): no application asks for just that.
    const emailOnly = inputs.every((e) => e.type === 'email' || /e-?mail/i.test(`${e.name} ${e.placeholder || ''} ${e.labels?.[0]?.innerText || ''}`));
    const app = inputs.some((e) => e.type === 'file') || /resume|\bcv\b|cover letter|experience|notice period|ctc|salary|linkedin|portfolio|qualification|position|applying|apply|application|candidate/i.test(`${fieldText} ${formText}`);
    const other = /job alert|tailored job|subscribe|newsletter|book a demo|request a demo|schedule a demo|how can we help|get a quote|talk to (sales|us)|project (budget|details)|contact us|enquiry|inquiry/i.test(`${fieldText} ${formText}`);
    return emailOnly || (!app && other);
  }).catch(() => false);
}

// The Apply click can start a redirect chain that outlasts the wait, and a read landing mid-way threw "Execution context was
// destroyed", ending the attempt. The retry then saw Naukri's Applied badge from that click and gave up (naukri:021126919232).
async function settled(page, read) {
  for (let i = 0; ; i++) {
    try { return await read(); } catch (e) {
      if (i >= 3 || !/execution context was destroyed/i.test(e.message)) throw e;
      await page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await page.waitForTimeout(1500);
    }
  }
}

// Decline a cookie banner that covers the form. Only a button inside something that talks about cookies: a form's own
// "Decline to answer" must never be pressed.
const declineBanner = (page) => page.evaluate(() => {
  const b = [...document.querySelectorAll('button, a, [role="button"]')].find((e) => {
    if (!e.getClientRects().length || !/^\s*((reject|decline)( all)?( cookies)?|only (necessary|essential)( cookies)?|(necessary|essential) only|(agree to|accept) necessary)\s*$/i.test(e.innerText || '')) return false;
    for (let a = e.parentElement, i = 0; a && i < 6 && !a.querySelector('input[type="file"], textarea'); a = a.parentElement, i++) if (/cookie/i.test(a.innerText || '')) return true;
    return false;
  });
  b?.click();
  return !!b;
}).then((did) => did && page.waitForTimeout(1000)).catch(() => {});

// A bot-check page that never let us through (Cloudflare's "Just a moment...", "Confirm you are human"). Its checkbox sits in a frame, so
// the page has no "verify you are human" text of its own and ended as "could not find the application form" (10 on 2026-12-29).
const botWall = async (page) => /^\s*(just a moment|checking your browser)/i.test(await page.title().catch(() => ''))
  || /performing security verification|confirm you are human/i.test((await page.innerText('body').catch(() => '')).slice(0, 600));

async function formScore(page) {
  return settled(page, () => page.evaluate(() => {
    const vis = (el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
    const chat = (e) => /chat|bot|search|newsletter|subscribe/i.test(`${e.id} ${e.name} ${e.className} ${e.placeholder || ''} ${e.getAttribute('aria-label') || ''}`);
    const inputs = [...document.querySelectorAll('input, textarea, select')].filter((e) => (e.type === 'file' || vis(e)) && !chat(e) && e.type !== 'checkbox');
    // Recruitee keeps the whole form in a closed tab until Apply is pressed: its file input is not a reached form. Only the resume got
    // attached, and "Submit" was the button that opens the form or "Apply with Indeed" (Aftershoot, FlexTrade 2026-12-31).
    const closed = (form) => {
      const fields = form ? [...form.querySelectorAll('input:not([type="file"]):not([type="hidden"]), textarea, select')] : [];
      return fields.length > 0 && !form.getClientRects().length && !fields.some(vis);
    };
    const hasFile = inputs.some((e) => e.type === 'file' && !closed(e.form));
    const hasEmail = inputs.some((e) => e.type === 'email' || /email/i.test(e.name + e.id + (e.placeholder || '')));
    const hasPassword = inputs.some((e) => e.type === 'password' && vis(e));
    // Not the email box itself: a job-alert box hinting "name@email.com" passed for a name and an email field (Quest Global).
    const hasName = inputs.some((e) => e.type !== 'email' && /name/i.test(`${e.name} ${e.id} ${e.placeholder || ''} ${e.getAttribute('autocomplete') || ''}`));
    return { n: inputs.length, hasFile, hasEmail, hasName, hasPassword };
  }));
}

export default {
  // Also reports the last company-site address reached (company_url), so referral notes can cite the company's own job ID.
  async apply_external(args) {
    const seen = {};
    const res = await applyExternal({ ...args, seen });
    return res && seen.url ? { ...res, company_url: seen.url } : res;
  },
};

async function applyExternal({ job, resume, dryRun = false, keepOpen = false, seen = {} }) {
  if (isWorkday(job.apply_url)) {
    return applyWorkday({ job, resume, dryRun, keepOpen });
  }
  {
    const ctx = await siteContext(/naukri\.com/.test(job.apply_url) ? 'naukri' : /linkedin\.com/.test(job.apply_url) ? 'linkedin' : 'external');
    // Record every address the page asks to open in a new tab (LinkedIn's Apply does this): the real company link
    // can then be opened directly, without chasing tabs or tracker redirects.
    await ctx.addInitScript(() => {
      const open = window.open;
      window.__jaOpened = [];
      window.open = function (u, ...rest) { try { window.__jaOpened.push(new URL(String(u), location.href).href); } catch { /* bad url */ } return open.call(this, u, ...rest); };
    });
    let page = await ctx.newPage();
    progress(`Company site: opening ${job.title} @ ${job.company}`);
    const snap = (name) => capture(page, name);
    try {
      const startUrl = /^https:\/\/www\.naukri\.com(undefined)?\/?$/.test(job.apply_url || '') ? `https://www.naukri.com/job-listings-${String(job.id).replace(/^naukri:/, '')}` : job.apply_url;
      await page.goto(startUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3000);

      // Follow Apply links/buttons (new tabs included) until a form shows up. At most 4 hops.
      for (let hop = 0; hop < 4; hop++) {
        // Still on the job board (Naukri / LinkedIn) while the company site opened in another tab, sometimes seconds later
        // (Naukri shows "You were redirected to the company website"): switch to that tab.
        if (/naukri\.com|linkedin\.com/.test(page.url())) {
          const offBoard = () => ctx.pages().filter((p) => p !== page && !p.isClosed() && /^https?:/.test(p.url()) && !TRACKER.test(p.url()) && !/naukri\.com|linkedin\.com/.test(p.url())).at(-1);
          for (let w = 0; w < 15 && !offBoard() && /showAcp|redirected to the company/i.test(page.url() + (await page.innerText('body').catch(() => '')).slice(0, 600)); w++) await page.waitForTimeout(1000);
          const other = offBoard();
          if (other) { progress(`Company site: switching to the company tab ${other.url().slice(0, 90)}`); page = other; await page.waitForLoadState('domcontentloaded').catch(() => {}); await page.waitForTimeout(2000); }
        }
        const url = page.url();
        progress(`Company site: hop ${hop + 1} at ${url.slice(0, 120)}`);
        // Real addresses only: a page that fails to load leaves the browser on chrome-error://chromewebdata/.
        if (/^https?:/.test(url) && !/naukri\.com|linkedin\.com/.test(url)) seen.url = url;
        // Bot-check walls (DataDome, Cloudflare, "verify you are human"): auto-solve or hand to CAPTCHA list.
        if (/captcha-delivery|challenges\.cloudflare|\/captcha\b|perimeterx|hcaptcha\.com/i.test(url)
            || /verify (you are|that you're) (a )?human|are you a robot|press (&|and) hold/i.test((await page.innerText('body').catch(() => '')).slice(0, 2000))) {
          if (solverConfigured()) {
            const solved = await solveCaptcha(page).catch(() => ({ solved: false }));
            if (solved.solved) {
              await page.waitForTimeout(3000);
              continue;
            }
          }
          if (!keepOpen) return { status: 'manual', reason: 'captcha', shot: await snap('ext-captcha') };
          // Mac handoff: the owner solves it in the open window; then carry on to the form and prefill it.
          console.log('   Bot check on the page: solve it in the browser window, the form will be filled right after.');
          const start = page.url();
          for (let w = 0; w < 150 && page.url() === start; w++) await page.waitForTimeout(2000);
          await page.waitForTimeout(3000);
          continue;
        }
        if (isWorkday(url)) {
          await ctx.close().catch(() => {});
          return applyWorkday({ job: { ...job, apply_url: url }, resume, dryRun, keepOpen });
        }
        if (ACCOUNT_WALL.test(url)) return { status: 'manual', reason: `needs an account on ${new URL(url).hostname}`, shot: await snap('ext-account') };
        // Jobicy's "Apply Now" opens its sign-up gate (#jv-open-apply-auth) and the employer link sits behind it; its hidden
        // resume-upload input made the page look like a form, ending in "no submit button found" (3 jobs 2026-11-23, 12 since 10-12).
        if (/(^|\.)jobicy\.com$/i.test(new URL(url).hostname) && await page.locator('#jv-open-apply-auth').count().catch(() => 0))
          return { status: 'manual', reason: 'needs an account on jobicy.com', shot: await snap('ext-account') };
        // OpenCATS careers pages: "Apply to Position" is an image link (no text to rank), and its "registered before?" step
        // only asks for an email; p=applyToJob opens the plain application form directly (ats.mlopssol.com: 12 jobs 2026-11-27).
        if (/[?&]m=careers\b/i.test(url) && /[?&]p=(showJob|candidateRegistration)\b/i.test(url) && /[?&]ID=\d+/i.test(url)
            && await page.locator('img[src*="CATS-powered"], #applyToPosition, form#register').count().catch(() => 0)) {
          const u = new URL(url); u.searchParams.set('p', 'applyToJob');
          progress('Company site: OpenCATS, opening its application form');
          await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
          await page.waitForTimeout(1500);
          continue;
        }
        const known = await knownAts(url);
        if (known) { await ctx.close(); return ats[known.task]({ job: { ...job, id: known.id, apply_url: known.apply_url }, resume, dryRun, keepOpen }); }
        const bodyText = await page.innerText('body').catch(() => '');
        // Listed as a company-site job, but its "Apply" applied on Naukri itself: the saveApply page ("Applied to …",
        // multiApplyResp 200) is Naukri's own confirmation, not a missing form (SNM Technologies 2026-11-21, 4 since 11-12).
        if (/naukri\.com\/myapply\/saveApply/i.test(url) && /^\s*Applied to\b/im.test(bodyText.slice(0, 3000))) return { status: 'applied', shot: await snap('ext-naukri-applied') };
        if (/no longer (accepting|available)|not (currently )?accepting applications|applications? (are |is )?(now )?closed|position (has been )?(filled|closed)|job (is |has )?(closed|expired)|this job (posting )?(has )?expired|looking for (is|has) (been )?expired|job you are looking for does not exist/i.test(bodyText)) return { status: 'closed' };
        // Greenhouse sends a removed job to its board with ?error=true.
        if (/greenhouse\.io\/[^?#]*\?error=true/i.test(url)) return { status: 'closed' };
        // Naukri silently bounces an expired/removed listing to its own generic search page (no "expired" text, just
        // a "<role>-jobs-in-<city>" URL instead of "job-listings-..."): the specific posting is gone either way.
        if (/naukri\.com\/[a-z0-9-]+-jobs-in-[a-z-]+(\?|$)/i.test(url) && !/\/job-listings-/i.test(url)) return { status: 'closed' };
        // Already applied on the job board (an earlier attempt or by hand): nothing left to do.
        // Naukri marks a job "Applied" as soon as "Apply on company site" is clicked: on a retry that badge is my own earlier
        // click, not a sent form (Sneh, Intech: company form failed, then the retry recorded them as applied).
        const naukriBadge = /naukri\.com/.test(url) && await page.locator('#already-applied, button:has-text("Applied"):visible').count().catch(() => 0);
        // When no earlier attempt got as far as Submit, go straight to the company page it had reached (108 retries ended here by 2026-12-26).
        if (naukriBadge && job.unsent && /^https?:/.test(job.company_url || '') && !/naukri\.com/.test(job.company_url)) {
          progress(`Company site: back to ${job.company_url.slice(0, 100)}`);
          await page.goto(job.company_url, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await page.waitForTimeout(3000);
          continue;
        }
        if (naukriBadge && job.tried) return { status: 'manual', reason: 'company form not confirmed (Naukri only shows my company-site click as Applied)', shot: await snap('ext-unconfirmed') };
        if (naukriBadge
          || (/linkedin\.com/.test(url) && /\bApplied \d+ (seconds?|minutes?|hours?|days?|weeks?|months?) ago\b/i.test(bodyText.slice(0, 4000)))) return { status: 'already_applied' };
        // LinkedIn's search listed it as an outside apply, but the job page offers Easy Apply: that flow (linkedin.mjs) handles it.
        if (/linkedin\.com\/jobs\/view/.test(url) && await page.locator('button:visible').filter({ hasText: /^\s*easy apply\s*$/i }).count().catch(() => 0))
          return { status: 'manual', reason: 'is Easy Apply' };

        // A form embedded in an iframe: open the iframe's page directly.
        // Only visible frames, never trackers (LinkedIn job pages carry a hidden doubleclick frame whose URL mentions
        // "/jobs/": following it lost 27 applications), and only frames that look like an application form.
        const frameUrl = (await page.evaluate(() => [...document.querySelectorAll('iframe')]
          .filter((f) => { const r = f.getBoundingClientRect(); return r.width > 200 && r.height > 150; }).map((f) => f.src)).catch(() => []))
          .find((u) => /^https?:/.test(u || '') && !TRACKER.test(u) && !/recaptcha|hcaptcha|youtube|vimeo|maps\.google|facebook|twitter|linkedin\.com/i.test(u)
            && /greenhouse|lever|ashby|workable|smartrecruiters|recruitee|bamboohr|breezy|teamtailor|personio|zohorecruit|\/apply|application|careers?\//i.test(u));
        if (frameUrl) { await page.goto(frameUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }); await page.waitForTimeout(2500); continue; }

        const f = await formScore(page);
        if (f.hasPassword) return { status: 'manual', reason: `needs an account on ${new URL(page.url()).hostname}`, shot: await snap('ext-account') };
        if (f.hasFile || (f.hasEmail && f.hasName && f.n >= 3)) break;          // reached the application form

        // Let single-page career sites finish rendering; decline cookie banners (privacy-friendly) so they don't cover buttons.
        await page.waitForLoadState('networkidle', { timeout: 12000 }).catch(() => {});
        await page.locator('button, a').filter({ hasText: /^\s*(reject all|decline|only (necessary|essential)|(necessary|essential) only|(agree to|accept) necessary)/i }).first().click({ timeout: 2000 }).catch(() => {});
        await page.mouse.wheel(0, 900).catch(() => {}); await page.waitForTimeout(800); await page.mouse.wheel(0, -900).catch(() => {});
        // The form may only have rendered now (Phenom's hvhapply at join.disneycareers.com, 2026-11-23): check again before hunting for Apply.
        const late = await formScore(page);
        if (late.hasPassword) return { status: 'manual', reason: `needs an account on ${new URL(page.url()).hostname}`, shot: await snap('ext-account') };
        if (late.hasFile || (late.hasEmail && late.hasName && late.n >= 3)) break;

        // Click the most likely Apply control (best-ranked first); follow a popup if it opens one.
        const target = page.locator('a, button, [role="button"], input[type="submit"], input[type="button"]');
        const ranked = [];
        for (const el of await settled(page, () => target.all())) {
          // An image-only link reads as its <img alt> (OpenCATS's "Apply to Position" is a broken-image link with no text:
          // 10 "could not find the application form" on 2026-11-27, ats.mlopssol.com).
          const text = ((await el.innerText().catch(() => '')) || (await el.getAttribute('value').catch(() => '')) || (await el.getAttribute('aria-label').catch(() => ''))
            || (await el.evaluate((e) => e.querySelector('img[alt]')?.alt || '').catch(() => '')) || '').trim();
          const href = (await el.getAttribute('href').catch(() => '')) || '';
          if (/^mailto:/i.test(href)) continue;                      // email applications are handled below
          const rank = /^apply( now)?$/i.test(text) ? 3 : APPLY_TEXT.test(text) ? 2
            : (/apply/i.test(text) && text.length <= 40 && !/applied|how to apply|why apply|apply filter/i.test(text)) || /\/apply\b/i.test(href) ? 1 : 0;
          if (rank) ranked.push({ el, text: text || href, href, rank });
        }
        ranked.sort((a, b) => b.rank - a.rank);
        // LinkedIn's outbound links go through linkedin.com/safety/go?url=<company page>: the address is right there.
        const safetyUrl = (h) => { try { const u = new URL(h, page.url()); return /linkedin\.com\/safety\/go/.test(u.href) ? u.searchParams.get('url') : null; } catch { return null; } };
        let clicked = false, tries = 0;
        for (const { el, text, href } of ranked) {
          if (!(await el.isVisible().catch(() => false))) continue;
          // A job list with an Apply per row is not one job's page: past a few duds, stop rather than click every row.
          if (++tries > 6) break;
          progress(`Company site: clicking "${text.slice(0, 40)}"`);
          const before = page.url();
          // Every tab the click opens (the company site, and often an ad-tracker tab too) is collected; once their real
          // addresses are known, trackers are closed and the real page is followed.
          const opened = [];
          const onPage = (pg) => opened.push(pg);
          ctx.on('page', onPage);
          // A cookie banner or overlay can swallow the click: decline cookies, then press it anyway.
          await el.click({ timeout: 8000 }).catch(async () => {
            await page.locator('button, a').filter({ hasText: /^\s*(reject all|decline|only (necessary|essential)|(necessary|essential) only|(agree to|accept) necessary)/i }).first().click({ timeout: 2000 }).catch(() => {});
            await el.click({ timeout: 5000 }).catch(() => el.click({ force: true, timeout: 5000 }).catch(() => {}));
          });
          // LinkedIn asks "Share your profile?" before sending people to the company site: Continue opens it.
          // Newer pages use a native <dialog> whose Continue is a link through linkedin.com/safety/go?url=<company page>.
          const share = page.locator('dialog, [role="dialog"], .artdeco-modal').filter({ hasText: /share your profile/i }).locator('button, a').filter({ hasText: /^\s*continue\s*$/i }).first();
          let via = safetyUrl(href);
          // It appears a moment after the click: wait for it (isVisible checks once and ignores its timeout).
          if (/linkedin\.com/.test(page.url()) && await share.waitFor({ state: 'visible', timeout: 4000 }).then(() => true, () => false)) {
            progress('Company site: LinkedIn "Share your profile?" → Continue');
            via = safetyUrl(await share.getAttribute('href').catch(() => null)) || via;
            await share.click({ timeout: 8000 }).catch(() => {});
          }
          let p2 = null;
          // Best: the company address the page itself tried to open (window.open, or the Continue link), followed in this same tab.
          await page.waitForTimeout(1500);
          const asked = [...(await page.evaluate(() => window.__jaOpened || []).catch(() => [])), ...(via ? [via] : [])].filter((u) => /^https?:/.test(u) && !TRACKER.test(u) && !/linkedin\.com/.test(u));
          if (asked.length) {
            progress(`Company site: following ${asked.at(-1).slice(0, 100)}`);
            for (const pg of opened) await pg.close().catch(() => {});
            await page.goto(asked.at(-1), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await page.waitForTimeout(2500);
            opened.length = 0;
          }
          // The click itself navigated this tab onto a tracker: step back and treat it as a new-tab click.
          if (TRACKER.test(page.url())) { await page.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {}); }
          for (let w = 0; w < 24 && !p2 && !asked.length; w++) {               // up to ~12 s
            await page.waitForTimeout(500);
            for (const pg of opened) {
              const u = pg.isClosed() ? '' : pg.url();
              if (!u || u === 'about:blank') continue;
              if (TRACKER.test(u)) { await pg.close().catch(() => {}); continue; }
              p2 = pg;
            }
            if (!opened.length && w >= 7) break;               // nothing opened after ~4 s: same-page navigation or a dud
          }
          ctx.off('page', onPage);
          for (const pg of opened) if (pg !== p2 && !pg.isClosed() && TRACKER.test(pg.url())) await pg.close().catch(() => {});
          if (p2) { page = p2; await page.waitForLoadState('domcontentloaded').catch(() => {}); }
          await page.waitForTimeout(3500);
          // Zoho Recruit asks "Fill Manually" or "Easy Apply" in a pop-up first (Royal Cyber 2026-11-25): the form is behind "Fill Manually".
          const manually = page.locator('input[type="button"][value="Fill Manually" i]:visible').first();
          if (await manually.count().catch(() => 0)) { await manually.click({ timeout: 5000 }).catch(() => {}); await page.waitForTimeout(4000); }
          let g = await formScore(page);
          // A cookie banner with no "decline" swallowed the click (Quest Global: 11 attempts on 2 jobs by 2026-12-28): the link's own
          // address is the same step. Without this the next "Apply Now" down the page is tried, and that one is a similar job's.
          const link = !p2 && !asked.length && page.url() === before && !g.hasFile && !(g.hasEmail && g.hasName) ? URL.parse(href, before) : null;
          if (link && /^https?:$/.test(link.protocol) && /\/apply\b/i.test(link.pathname) && link.href.split('#')[0] !== before.split('#')[0]) {
            progress(`Company site: the click did nothing, opening ${link.href.slice(0, 100)}`);
            await page.goto(link.href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            await page.waitForTimeout(3500);
            g = await formScore(page);
          }
          // Nothing happened (same page, no form, no new tab): try the next-best Apply control.
          if (!p2 && !asked.length && page.url() === before && !g.hasFile && !(g.hasEmail && g.hasName)) continue;
          clicked = true;
          break;
        }
        if (!clicked) {
          // Checked only now, since many of these pages open by themselves within seconds. Always the owner's to solve.
          if (await botWall(page)) {
            if (!keepOpen) return { status: 'manual', reason: 'captcha', shot: await snap('ext-captcha') };
            console.log('   Bot check on the page: solve it in the browser window, the form will be filled right after.');
            for (let w = 0; w < 150 && await botWall(page); w++) await page.waitForTimeout(2000);
            await page.waitForTimeout(3000);
            continue;
          }
          const mail = await emailApply(page, job);
          if (mail) { progress(`Company site: applications go by email to ${mail.email}`); return { status: 'email', email: mail.email, subject: mail.subject, shot: await snap('ext-email') }; }
          // A passwordless sign-in page (an emailed login code, LinkedIn/Google sign-in) is an account wall too, not a missing form:
          // VHire's "Sign in to Apply" (Bootminds), Fynd's "Continue to apply… Send login code", login.ibm.com (2026-11-20: 6 jobs).
          if (SIGNIN_WALL.test((await page.innerText('body').catch(() => '')).slice(0, 3000)) || /\/\/login\.|\/candidate\/login\b/i.test(page.url()))
            return { status: 'manual', reason: `needs an account on ${new URL(page.url()).hostname}`, shot: await snap('ext-account') };
          const seen = ranked.map((r) => r.text).slice(0, 8);
          progress(`Company site: no Apply control matched; candidates: ${JSON.stringify(seen).slice(0, 200)}`);
          return { status: 'manual', reason: 'could not find the application form', shot: await snap('ext-noform') };
        }
      }
      if (!keepOpen && await captchaVisible(page)) return { status: 'manual', reason: 'captcha', shot: await snap('ext-captcha') };

      if (await notApplication(page)) return { status: 'manual', reason: 'only a contact / job-alert form here, not an application', shot: await snap('ext-notapp') };
      progress(`Company site: form found on ${new URL(page.url()).hostname}, filling…`);
      const res = await fillForm(page, job, { root: null, resume, dryRun: dryRun || keepOpen, partial: keepOpen });
      if (keepOpen) return { ...res, status: 'handoff', page };
      const shot = await snap(`ext-${dryRun ? 'dry' : 'filled'}`);
      if (res.status !== 'filled') return { ...res, shot };
      if (!res.fields) return { status: 'manual', reason: 'no fillable form found', shot };

      // Only a Submit the person could actually press (hidden duplicates made clicks time out).
      let submit = page.locator('button[type="submit"]:visible, input[type="submit"]:visible, button:visible').filter({ hasText: /submit|apply|send application|send|start application/i, hasNotText: /apply with (indeed|linkedin)/i }).last();
      // OpenCATS submits from an <img alt="Submit Application Now" onclick=…> with no button at all.
      if (!await submit.count()) submit = page.locator('img#submitApplicationNow:visible, img[alt="Submit Application Now"]:visible').first();
      if (!await submit.count()) return { status: 'manual', reason: 'no submit button found', shot };
      // A cookie banner that came up late covered Submit, so the click never reached it (Workable, 2026-12-28).
      await declineBanner(page);
      // Disabled while the resume is still uploading (Workable again): give it up to 20 s.
      for (let w = 0; w < 10 && !await submit.isEnabled().catch(() => true); w++) await page.waitForTimeout(2000);
      // Submit stays disabled while a required field is empty: name the empty fields instead of clicking in vain.
      if (!await submit.isEnabled().catch(() => true)) {
        const empty = await page.evaluate(() => [...document.querySelectorAll('input[required], select[required], textarea[required], [aria-required="true"]')]
          .filter((e) => !e.value && e.type !== 'hidden').map((e) => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') || e.placeholder || e.name || '').trim()).filter(Boolean).slice(0, 6));
        return { status: 'failed', reason: `form incomplete, Submit disabled${empty.length ? `: empty ${empty.join(', ')}` : ''}`, shot };
      }
      await submit.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
      // A sticky footer or cookie bar can sit on top of it: then press it directly.
      await submit.click({ timeout: 10000 }).catch(async () => {
        await submit.click({ force: true, timeout: 5000 }).catch(() => submit.evaluate((b) => (b.form?.requestSubmit ? b.form.requestSubmit(b.type === 'submit' ? b : undefined) : b.click())));
      });
      await page.waitForTimeout(6000);
      // Some company forms submit by ajax and show a spinner for a while: give them up to ~20 s more before judging.
      for (let w = 0; w < 7 && !DONE.test(await page.innerText('body').catch(() => '')) && !/thank|success|confirm/i.test(page.url())
          && await page.locator('[class*="spinner"]:visible, [class*="loading"]:visible, [class*="loader"]:visible, [role="progressbar"]:visible').count().catch(() => 0); w++) await page.waitForTimeout(3000);
      // Emailed "security code" / "confirm you're a human" step (Greenhouse and others): a human check for the owner.
      if (/security code|verification code (was|has been) sent|confirm you'?re a human/i.test(await page.innerText('body').catch(() => '')))
        return { status: 'manual', reason: 'captcha (emailed security code)', shot: await snap('ext-securitycode') };
      if (await captchaVisible(page)) return { status: 'manual', reason: 'captcha', shot: await snap('ext-captcha') };
      const body = await page.innerText('body').catch(() => '');
      if (DONE.test(body) || /thank|success|confirm/i.test(page.url())) return { status: 'applied', shot: await snap('ext-done'), filled: res.filled, sent_shot: shot };
      // The form filled was the site's job-alert sign-up, not an application (IDFC: "already subscribed for this job", tried 12 times).
      if (/already subscribed/i.test(body)) return { status: 'manual', reason: 'only a job-alert sign-up form found, not an application', shot: await snap('ext-alert') };
      // The form only opens a mailto: draft ("Your email app should now open…"), so nothing was sent: apply by email instead
      // (Smart Software Services 2026-11-21: 4 jobs ended "no confirmation seen").
      if (/(email|mail) (app|client|program) (should|will) (now )?open/i.test(body)) {
        const mail = await emailApply(page, job);
        if (mail) { progress(`Company site: the form only opens an email draft; applications go by email to ${mail.email}`); return { status: 'email', email: mail.email, subject: mail.subject, shot: await snap('ext-email') }; }
      }
      const errors = await page.locator('[class*="error"]:visible, [aria-invalid="true"]').allInnerTexts().catch(() => []);
      return { status: 'failed', reason: errors.filter(Boolean).slice(0, 4).join(' | ') || 'no confirmation seen', shot: await snap('ext-unsure') };
    } finally { if (!keepOpen) await ctx.close().catch(() => {}); }
  }
}
