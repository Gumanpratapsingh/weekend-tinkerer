// LinkedIn Easy Apply with the owner's session (data/sessions/linkedin.json, saved by scripts/login.sh on the Mac).
// Steps through the modal: upload the tailored resume, answer fields from memory, Next/Review/Submit.
import { siteContext, shotPath, progress, capture } from './session.mjs';
import { collect, resolveFields, fill, verifyFilled, captchaVisible } from './forms.mjs';

// Easy Apply is a pop-up on the old UI and an in-page panel ("Apply to X · 1/5 pages") on the new one.
// markRoot() tags whichever container holds the form so every step can be scoped to it.
const MODAL = '[data-ja-root="1"]';
async function markRoot(page) {
  return page.evaluate(() => {
    document.querySelectorAll('[data-ja-root]').forEach((e) => e.removeAttribute('data-ja-root'));
    // Not a video player's hidden error box: it is also a dialog, and it came first on pages with a video ("no next button").
    const old = document.querySelector('.jobs-easy-apply-modal, [data-test-modal-id="easy-apply-modal"], div[role="dialog"]:not(.vjs-modal-dialog)');
    let el = old;
    if (!el) {
      const head = [...document.querySelectorAll('h1, h2, h3, span, div')].find((n) => /^Apply to\s/.test(n.textContent.trim()) && n.textContent.trim().length < 120);
      el = head;
      // The panel is the nearest box holding the buttons. Requiring an input too climbed to the whole page on steps with none (the
      // Work experience summary), and the job went into LinkedIn's search box as an answer ("I'm looking for…", 2026-11-02/03).
      while (el && ![...el.querySelectorAll('button')].some((b) => /next|review|submit/i.test(b.textContent))) el = el.parentElement;
    }
    if (!el) return false;
    el.setAttribute('data-ja-root', '1');
    return true;
  });
}

// People search results -> [{ name, headline, url, degree }] (reads profile links and the card text around them).
// Profile's own name + top card (new layout: name is the first <h2> in main, no <h1>).
async function profileHead(page) {
  const name = (await page.locator('main h1, main h2').first().innerText().catch(() => '')).trim();
  const top = page.locator(`main section:has(h1), main section:has(h2:text-is("${name.replace(/"/g, '\\"')}"))`).first();
  return { name, top, topText: await top.innerText().catch(() => '') };
}

async function peopleOn(page) {
  return page.evaluate(() => {
    const prof = (h) => (/\/in\/[^/?#]+/.exec(h) || [''])[0];
    const seen = new Map();
    for (const a of document.querySelectorAll('main a[href*="/in/"]')) {
      const key = prof(a.href);
      if (!key || seen.has(key) || /\/in\/(me|ACo)/.test(key)) continue;
      // The person's card: grow while the container still holds only THIS profile's links.
      let card = a;
      while (card.parentElement && card.parentElement !== document.body
        && new Set([...card.parentElement.querySelectorAll('a[href*="/in/"]')].map((x) => prof(x.href)).filter(Boolean)).size === 1) card = card.parentElement;
      const text = String(card.innerText || '');
      const lines = text.split('\n').map((x) => x.replace(/\s*•\s*(1st|2nd|3rd\+?)\s*$/, '').trim())
        .filter((x) => x && !/^(•|·)?\s*(1st|2nd|3rd\+?|Connect|Follow|Message|Pending|View .* profile|Status is .*|Mutual connections?.*)$/i.test(x));
      const name = lines[0] || '';
      if (!name || name.length > 60 || /LinkedIn Member/i.test(name)) continue;
      const degree = (/(1st|2nd|3rd)/.exec(text) || [])[1] || '';
      seen.set(key, { name, headline: (lines[1] || '').slice(0, 200), location: lines[2] || '', url: `https://www.linkedin.com${key}/`, degree, text: text.slice(0, 700) });
    }
    return [...seen.values()];
  });
}

// The current jobs from a profile's Experience text: the lines of every entry whose dates run to "Present". Entries end at their date line.
export function currentWork(text) {
  const lines = String(text || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const from = lines.findIndex((l) => /^experience$/i.test(l));                // -1 on the Experience page itself: the list starts at the top
  const to = lines.findIndex((l, i) => i > from && /^(education|licenses|skills|interests|projects|volunteering|languages|recommendations)\b/i.test(l));
  const body = lines.slice(from + 1, to < 0 ? undefined : to).filter((l) => !/^(show all|… ?more|\.\.\. ?more)/i.test(l));
  const DATE = /\b(19|20)\d{2}\b.*(-|–|to).*(present|\b(19|20)\d{2}\b)/i;
  const out = []; let block = [];
  for (const l of body) {
    if (!DATE.test(l)) { if (l.length <= 90) block.push(l); continue; }
    if (/present/i.test(l)) out.push(...block);
    block = [];
  }
  return out;
}

export const JOB_GONE = /page you are looking for doesn.?t exist|job you are looking for is expired|no longer (accepting|available)|not (currently )?accepting applications|this job (posting )?(has )?expired|position (has been )?(filled|closed)|applications? (are |is )?(now )?closed/i;

export function inboxRows(page) {
  return page.evaluate(() => [...document.querySelectorAll('.msg-conversation-card')].map((c) => {
    const text = (sel) => (c.querySelector(sel)?.textContent || '').replace(/\s+/g, ' ').trim();
    return { name: text('.msg-conversation-listitem__participant-names'), snippet: text('.msg-conversation-card__message-snippet'), time: text('.msg-conversation-listitem__time-stamp') };
  }).filter((r) => r.name));
}

export default {
  // Connection request with a note. Returns invited | connected | pending | limit | manual | dry_run.
  async linkedin_connect({ url, note, dryRun = false }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired' };
      await page.waitForTimeout(4000 + Math.random() * 2000);
      const { name, top, topText } = await profileHead(page);
      if (/·\s*1st|\b1st\b/.test(topText.slice(0, 400))) return { status: 'connected' };
      if (await top.locator('button:has-text("Pending")').count()) return { status: 'pending' };
      // The button labelled for THIS person (the sidebar has "Invite <someone else> to connect" too).
      let btn = page.locator(`main [aria-label="Invite ${name.replace(/"/g, '\\"')} to connect"]`).first();
      if (!await btn.isVisible().catch(() => false)) {                     // Connect hides under "More"
        // The new page's "…" button is labelled just "More" and has no text: not finding it failed 100 of Vertika's invites as "no Connect option".
        await top.locator('button[aria-label="More actions"], button[aria-label="More"], button:has-text("More")').first().click({ timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(1200);
        // Their own invite link, never the "More profiles" sidebar's (those Connect links are for other people).
        const vanity = /\/in\/([^/?#]+)/.exec(url)?.[1] || '';
        btn = page.locator(`a[href*="custom-invite"][href*="vanityName=${vanity}"], [role="menu"] [aria-label="Invite ${name.replace(/"/g, '\\"')} to connect"], [role="menu"] :text-is("Connect"), [role="menuitem"]:has-text("Connect")`).first();
      }
      if (!await btn.count()) return { status: 'manual', reason: 'no Connect option (they may only allow Follow)', shot: await snap(page, 'ref-noconnect') };
      await btn.click({ timeout: 8000 });
      await page.waitForTimeout(2000);
      // Some profiles ask in a native <dialog>, like Withdraw does: looking only for div[role="dialog"] is the likely cause of
      // 19 invites ending "waiting for Send without a note" (10 days to 2026-12-26). Only a box with a button on screen counts.
      const dialog = page.locator('dialog, [role="dialog"]').filter({ has: page.locator('button:visible') }).last();
      await dialog.waitFor({ state: 'attached', timeout: 6000 }).catch(() => {});
      const dtext = await dialog.innerText({ timeout: 3000 }).catch(() => '');
      if (/weekly (invitation )?limit|reached the (weekly )?limit/i.test(dtext)) return { status: 'limit' };
      if (/enter their email|know .* outside of linkedin/i.test(dtext)) { await page.keyboard.press('Escape'); return { status: 'manual', reason: 'LinkedIn asks for their email to connect' }; }
      let withoutNote = false;
      const addNote = dialog.locator('button:has-text("Add a note")');
      if (note && await addNote.count()) {
        await addNote.click();
        await page.waitForTimeout(1200);
        const box = page.locator(':is(dialog, [role="dialog"]) textarea').last();
        if (await box.count()) await box.fill(note);
        else withoutNote = true;                                           // note needs Premium / monthly note limit used
        if (/premium|personalized invitations/i.test(await dialog.innerText({ timeout: 3000 }).catch(() => ''))) withoutNote = true;
      } else withoutNote = true;
      progress(`LinkedIn: invite ready for ${url}${withoutNote ? ' (without note)' : ' with note'}`);
      if (dryRun) { const shot = await snap(page, 'ref-dry'); await page.keyboard.press('Escape'); return { status: 'dry_run', withoutNote, shot }; }
      const sendBtn = page.locator(':is(dialog, [role="dialog"]) button:is([aria-label*="Send"], :has-text("Send")):visible').last();   // "Send without a note" too
      if (!await sendBtn.count()) return { status: 'manual', reason: 'no Send button after Connect', shot: await snap(page, 'ref-nosend') };
      await sendBtn.click({ timeout: 8000 });
      await page.waitForTimeout(3000);
      if (/weekly (invitation )?limit/i.test(await page.innerText('body').catch(() => ''))) return { status: 'limit' };
      return { status: 'invited', withoutNote, shot: await snap(page, 'ref-sent') };
    } finally { await ctx.saveSession().catch(() => {}); await ctx.close(); }
  },

  // Is a job posting still open? Only a page that says it is gone counts as closed; anything unclear stays open.
  async job_page_alive({ url }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(6000);
      const text = (await page.innerText('body').catch(() => '')).slice(0, 8000);
      return { status: 'ok', alive: !JOB_GONE.test(text), url: page.url() };
    } catch (e) { return { status: 'error', alive: true, reason: e.message.slice(0, 120) }; } finally { await ctx.close(); }
  },

  // Read one profile to judge whether to contact them: the top card and their current jobs. Sends nothing.
  async linkedin_profile({ url }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired' };
      await page.waitForTimeout(3000 + Math.random() * 2000);
      const { topText } = await profileHead(page);
      // The profile page only loads Experience as it scrolls: its own page has the whole list.
      await page.goto(`${url.replace(/\/$/, '')}/details/experience/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000 + Math.random() * 2000);
      const text = await page.locator('main').first().innerText().catch(() => '');
      return { status: 'ok', top: topText.slice(0, 500), current: currentWork(text), sample: text.slice(0, 500) };
    } finally { await ctx.close(); }
  },

  // Take back a connection request still pending. Returns withdrawn | not_pending | manual | dry_run.
  async linkedin_withdraw({ url, dryRun = false }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired' };
      await page.waitForTimeout(4000 + Math.random() * 2000);
      const { top, topText } = await profileHead(page);
      if (/·\s*1st|\b1st\b/.test(topText.slice(0, 400))) return { status: 'connected' };
      const PENDING = 'button:has-text("Pending"), a:has-text("Pending"), [aria-label*="Pending" i]';
      let btn = top.locator(PENDING).first();
      if (!await btn.isVisible().catch(() => false)) {                     // it can sit under the "…" menu, like Connect
        await top.locator('button[aria-label="More actions"], button[aria-label="More"], button:has-text("More")').first().click({ timeout: 6000 }).catch(() => {});
        await page.waitForTimeout(1200);
        btn = page.locator(`${PENDING}, [role="menuitem"]:has-text("Withdraw"), :text-is("Pending")`).first();
      }
      if (!await btn.isVisible().catch(() => false)) return { status: 'not_pending', shot: await snap(page, 'ref-nopending') };
      await btn.click({ timeout: 8000 });
      await page.waitForTimeout(1800);
      const confirm = page.locator('button[aria-label^="Withdraw invitation sent to"]:visible, dialog button:has-text("Withdraw"):visible, [role="dialog"] button:has-text("Withdraw"):visible').last();
      if (!await confirm.isVisible().catch(() => false)) return { status: 'manual', reason: 'no Withdraw confirmation', shot: await snap(page, 'ref-nowithdraw') };
      if (dryRun) { const shot = await snap(page, 'ref-withdraw-dry'); await page.keyboard.press('Escape'); return { status: 'dry_run', shot }; }
      await confirm.click({ timeout: 8000 });
      await page.waitForTimeout(2500);
      return { status: 'withdrawn', shot: await snap(page, 'ref-withdrawn') };
    } finally { await ctx.saveSession().catch(() => {}); await ctx.close(); }
  },

  // Are we connected now? Any email they publish in Contact info?
  async linkedin_state({ url }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3500);
      const { topText } = await profileHead(page);
      const connected = /·\s*1st|\b1st\b/.test(topText.slice(0, 400));
      let email = null;
      if (connected) {
        await page.goto(url.replace(/\/$/, '') + '/overlay/contact-info/', { waitUntil: 'domcontentloaded', timeout: 60000 });
        await page.waitForTimeout(3000);
        email = await page.locator('a[href^="mailto:"]').first().getAttribute('href').then((h) => h?.replace('mailto:', '') || null).catch(() => null);
      }
      return { status: 'ok', connected, email };
    } finally { await ctx.close(); }
  },

  // The conversation list only: who wrote last and how it starts. Read-only, and no chat is opened, so nothing gets marked as read.
  async linkedin_inbox() {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto('https://www.linkedin.com/messaging/', { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired', rows: [] };
      await page.locator('.msg-conversation-listitem__participant-names').first().waitFor({ timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(2500);
      // The list loads about 10 at a time as it scrolls.
      for (let i = 0, before = -1; i < 8; i++) {
        const count = await page.locator('.msg-conversation-card').count();
        if (count === before || count >= 80) break;
        before = count;
        await page.locator('.msg-conversation-card').last().scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => {});
        await page.waitForTimeout(1500);
      }
      return { status: 'ok', rows: await inboxRows(page) };
    } finally { await ctx.close(); }
  },

  // Message a 1st-degree connection, resume attached. Returns sent | manual | dry_run.
  async linkedin_message({ url, text, attach = null, dryRun = false }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000);
      const { name } = await profileHead(page);
      // The profile's own Message link goes to /messaging/compose/?recipient=...; open it as a full page.
      const href = await page.locator('main a[href*="/messaging/compose/"][href*="NON_SELF_PROFILE_VIEW"], main a[href*="/messaging/compose/"]').first().getAttribute('href').catch(() => null);
      if (!href) return { status: 'manual', reason: 'no Message link (not connected?)' };
      const composeUrl = new URL(href.replace(/&amp;/g, '&'), 'https://www.linkedin.com');
      composeUrl.searchParams.delete('interop');
      await page.goto(composeUrl.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000);
      const view = page;
      // Composer opens as an overlay or on /messaging: wait for an editable box either way.
      const box = view.locator('div.msg-form__contenteditable[contenteditable="true"], div[role="textbox"][contenteditable="true"], div[contenteditable="true"][aria-label*="message" i]').last();
      await box.waitFor({ state: 'visible', timeout: 12000 }).catch(() => {});
      progress(`LinkedIn: message box for ${name || url} ${await box.count() ? 'open' : 'not found'}`);
      if (!await box.count()) return { status: 'manual', reason: 'message box did not open', shot: await snap(view, 'ref-nomsg') };
      await box.click(); await box.fill(text);
      if (attach) {
        const file = view.locator('.msg-form input[type="file"], form input[type="file"], input[type="file"]').last();
        if (await file.count()) { await file.setInputFiles(attach); await page.waitForTimeout(5000); }
      }
      if (dryRun) {                                                          // leave no unsent draft or attachment behind
        const shot = await snap(view, 'ref-msg-dry'); await box.fill('');
        await view.locator('button[aria-label*="Remove attachment" i], button[aria-label*="Remove" i]').first().click({ timeout: 2000 }).catch(() => {});
        await view.waitForTimeout(800); return { status: 'dry_run', shot };
      }
      await view.locator('button.msg-form__send-button, button[type="submit"]:has-text("Send"), button:text-is("Send")').last().click({ timeout: 8000 });
      await view.waitForTimeout(3000);
      return { status: 'sent', shot: await snap(view, 'ref-msg-sent') };
    } finally { await ctx.saveSession().catch(() => {}); await ctx.close(); }
  },

  // Recent posts for referral-ish queries -> [{ author, profile, headline, verified, text, postUrl }].
  async linkedin_posts({ queries }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    const out = new Map();
    try {
      for (const q of queries) {
        await page.goto(`https://www.linkedin.com/search/results/content/?keywords=${encodeURIComponent(q)}&datePosted=%22past-24h%22&sortBy=%22date_posted%22`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired', posts: [] };
        await page.waitForTimeout(4500);
        for (let i = 0; i < 3; i++) { await page.mouse.wheel(0, 2200); await page.waitForTimeout(1800); }
        // Expand "…more" so the whole post is read: the roles and job IDs a referrer lists are usually below the fold.
        for (const more of await page.locator('button:has-text("…more"), button:has-text("...more"), button[aria-label*="see more" i]').all()) {
          await more.click({ timeout: 2000 }).catch(() => {});
        }
        const posts = await page.evaluate(() => {
          const prof = (h) => (/\/in\/[^/?#]+/.exec(h) || [''])[0];
          const res = [];
          // Each result starts with a hidden "Feed post" heading: its post = the largest ancestor holding just one of them.
          const isMark = (n) => n.textContent.trim() === 'Feed post';
          const marks = [...document.querySelectorAll('h2')].filter(isMark);
          for (const m of marks) {
            let b = m;
            while (b.parentElement && b.parentElement !== document.body
              && [...b.parentElement.querySelectorAll('h2')].filter(isMark).length === 1) b = b.parentElement;
            const a = b.querySelector('a[href*="/in/"]');
            if (!a) continue;
            const text = String(b.innerText || '').replace(/^Feed post\s*/, '');
            const verified = !!b.querySelector('[aria-label*="Verified Profile"], [id="verified-small"], use[href*="verified"]');
            const lines = text.split('\n').map((x) => x.trim()).filter(Boolean);
            const author = (lines[0] || '').replace(/\s*•.*$/, '').replace(/\s*Verified.*$/i, '').trim();
            const headline = lines.find((x, i) => i > 0 && x.length > 12 && !/^•|^(1st|2nd|3rd)|^Follow$|^\d+\s*[hmdw]\b|^(Just now|Edited)/.test(x)) || '';
            res.push({ author, profile: `https://www.linkedin.com${prof(a.href)}/`, headline: headline.slice(0, 220), verified, text: text.slice(0, 4000), postUrl: '' });
          }
          return res;
        });
        for (const p of posts) if (!out.has(p.profile + p.text.slice(0, 60))) out.set(p.profile + p.text.slice(0, 60), p);
        progress(`LinkedIn posts: "${q}" → ${out.size} so far`);
        await page.waitForTimeout(5000 + Math.random() * 5000);
      }
      return { status: 'ok', posts: [...out.values()] };
    } finally { await ctx.close(); }
  },

  // Find people at a company: SRM alumni first, then engineers in India. Keeps those whose card mentions the company.
  // LinkedIn's own "People you can reach out to" panel on a job page (read-only): former colleagues ("Company alumni who work
  // at X"), school alumni, the hiring team. Each person is tagged by the panel section they are listed under.
  async linkedin_job_network({ url }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired', people: [] };
      await page.waitForTimeout(5000 + Math.random() * 2000);
      // "People you can reach out to" card → its "Show all" opens a native <dialog> "In your network".
      const more = page.locator('h2:has-text("People you can reach out to")').locator('xpath=ancestor::*[.//a[normalize-space()="Show all"] or .//button[normalize-space()="Show all"]][1]')
        .locator('a, button', { hasText: /^\s*Show all\s*$/ }).first();
      if (await more.count()) { await more.click().catch(() => {}); await page.waitForTimeout(4000); }
      const people = await page.evaluate(() => {
        const dlg = [...document.querySelectorAll('dialog, [role="dialog"]')].find((d) => /in your network|alumni/i.test(d.innerText || ''));
        const root = dlg || document.querySelector('main') || document.body;
        // Read it top to bottom: a section line ("Company alumni who work at X", "School alumni…", "Meet the hiring team"),
        // then each person as name / • 2nd / headline. Names come from the profile links, so section titles are never people.
        const prof = (h) => (/\/in\/[^/?#]+/.exec(h) || [''])[0];
        const names = new Map();
        for (const a of root.querySelectorAll('a[href*="/in/"]')) {
          const key = prof(a.href), first = String(a.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean)[0] || '';
          if (key && !/\/in\/(me|ACo)/.test(key) && first && !/^(message|connect|follow|view)/i.test(first) && !names.has(first)) names.set(first, key);
        }
        const lines = String(root.innerText || '').split('\n').map((x) => x.trim()).filter(Boolean);
        const out = new Map();
        let sec = '', org = '';
        for (let i = 0; i < lines.length; i++) {
          if (/alumni who work at|hiring team|recent .* hires|people you can reach out to/i.test(lines[i])) { sec = lines[i]; org = ''; continue; }
          if (/^used to work at /i.test(lines[i])) { org = lines[i].replace(/^used to work at /i, ''); continue; }   // "Used to work at finzly"
          const key = names.get(lines[i]);
          if (!key || out.has(key)) continue;
          let j = i + 1;
          while (j < lines.length && /^(•\s*)?(1st|2nd|3rd\+?)$|^•$|^verified/i.test(lines[j])) j++;
          const tag = /company alumni/i.test(sec) ? 'colleague' : /school alumni/i.test(sec) ? 'alumni' : /hiring team/i.test(sec) ? 'hiring' : /hires/i.test(sec) ? 'hire' : 'other';
          out.set(key, { name: lines[i], headline: (lines[j] || '').slice(0, 200), url: `https://www.linkedin.com${key}/`,
            degree: (/(1st|2nd|3rd)/.exec(lines.slice(i, j + 1).join(' ')) || [])[1] || '', tag, section: sec.slice(0, 80), org });
        }
        return { inDialog: !!dlg, people: [...out.values()] };
      });
      return { status: 'ok', ...people };
    } finally { await ctx.close(); }
  },

  async linkedin_people({ company, school = 'SRM', queries = null }) {
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    const out = new Map();
    try {
      // queries: [[search text, tag]] from the caller (referral finder: ex-colleagues, seniors in a region); default: alumni + engineers.
      for (const [q, alumni] of queries || [[`${company} ${school}`, true], [`${company} software engineer`, false], [`${company} java`, false]]) {
        await page.goto(`https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent(q)}&origin=GLOBAL_SEARCH_HEADER`, { waitUntil: 'domcontentloaded', timeout: 60000 });
        if (/\/(login|authwall|checkpoint)/.test(page.url())) return { status: 'session_expired', people: [] };
        await page.waitForTimeout(4000 + Math.random() * 2000);
        const first = company.toLowerCase().split(/\s+/)[0];
        for (const p of await peopleOn(page)) {
          if (!p.text.toLowerCase().includes(first)) continue;                     // must work there (headline/current)
          const isAlum = alumni === true && new RegExp(school, 'i').test(p.text);
          if (!out.has(p.url)) out.set(p.url, { ...p, alumni: isAlum, tag: typeof alumni === 'string' ? alumni : isAlum ? 'alumni' : 'other' });
          else if (isAlum) out.get(p.url).alumni = true;
        }
        progress(`LinkedIn people: "${q}" → ${out.size} so far`);
        await page.waitForTimeout(5000 + Math.random() * 5000);
      }
      await ctx.saveSession().catch(() => {});
      return { status: 'ok', people: [...out.values()].map(({ text, ...p }) => p) };
    } finally { await ctx.close(); }
  },

  async apply_linkedin({ job, resume, dryRun = false }) {
    progress(`LinkedIn: Easy Apply to ${job.title} @ ${job.company}`);
    const ctx = await siteContext('linkedin');
    const page = await ctx.newPage();
    try {
      await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(4000 + Math.random() * 2000);
      if (/\/(login|authwall|checkpoint)/.test(page.url()) || await page.locator('a:has-text("Sign in"), button:has-text("Sign in")').first().isVisible().catch(() => false))
        return { status: 'session_expired' };
      if (await page.locator('.artdeco-inline-feedback:has-text("Applied"), span:has-text("Applied on")').count()) return { status: 'already_applied' };
      if (/no longer accepting applications/i.test(await page.innerText('main').catch(() => ''))) return { status: 'closed' };

      const btn = page.locator('button.jobs-apply-button, button:has-text("Easy Apply")').first();
      if (!await btn.count()) return { status: 'manual', reason: 'not Easy Apply' };
      if (!/easy apply/i.test(await btn.innerText())) return { status: 'manual', reason: 'applies on company site' };
      await btn.click();
      let found = false;
      for (let i = 0; i < 10 && !found; i++) { await page.waitForTimeout(1500); found = await markRoot(page); }
      if (!found) return { status: 'failed', reason: 'Easy Apply form did not open', shot: await snap(page, 'li-noform') };

      let lastStep = '', retriedStep = null;
      const steps = [], sent = [];                           // sent: every step's answers as read back, for "what I sent"
      const past = new Map();                                // every field filled so far, with what went in
      for (let step = 0; step < 15; step++) {
        await page.waitForTimeout(1500 + Math.random() * 1000);
        await markRoot(page);                                // the panel re-renders between steps
        if (await captchaVisible(page)) return await discard(page, { status: 'manual', reason: 'captcha' });
        const modal = page.locator(MODAL).first();

        // Resume step: upload this job's tailored PDF.
        const upload = modal.locator('input[type="file"]').first();
        if (resume && await upload.count()) {
          await upload.setInputFiles(resume);
          await page.waitForTimeout(3500);
          // LinkedIn keeps the previously used resume selected: tick the one we just uploaded, by its file name.
          const name = resume.split('/').pop();
          const mine = modal.locator('label, [role="radio"], div').filter({ hasText: name.slice(0, 40) }).last();
          if (await mine.count()) await mine.click({ timeout: 5000 }).catch(() => {});
          const chosen = await modal.evaluate((root, n) => {
            const r = [...root.querySelectorAll('input[type="radio"]')].find((x) => x.checked);
            return r ? (r.closest('label, div')?.innerText || '').includes(n) : true;
          }, name.slice(0, 40)).catch(() => true);
          progress(`LinkedIn: resume ${chosen ? `"${name}" selected` : 'upload NOT selected, previous resume still ticked'}`);
          if (!chosen) return await discard(page, { status: 'failed', reason: 'could not select the tailored resume', shot: await snap(page, 'li-resume') });
        }

        // LinkedIn's own resume picker (saved resumes as radio options) is not a question: it keeps the upload.
        const fields = (await collect(page, MODAL)).filter((f) => f.type !== 'file' && !/\.(pdf|docx?)/i.test(f.label + (f.options || []).join(' '))
          && !/top choice|follow .{0,60}(page|updates|up to date)|review your application/i.test(f.label + ' ' + (f.options || []).join(' ')));
        progress(`LinkedIn: step ${step + 1}, ${fields.length} field(s)`);
        const { answers, unknown } = await resolveFields(fields, job);
        const blocking = unknown;                            // LinkedIn's extra questions are effectively all required
        if (blocking.length) return await discard(page, { status: 'needs_answer', unknown: blocking, shot: await snap(page, 'li-question') });
        progress(`LinkedIn: ${fields.map((f) => `"${f.label.slice(0, 40)}"${f.type === 'radio' ? `[${f.options.join('/')}]` : ''} = ${answers[f.key] ?? (unknown.some((u) => u.key === f.key) ? '??' : '(prefilled)')}`).join(' · ').slice(0, 380)}`);
        await fill(page, fields, answers, {});
        for (const f of fields) past.set(f.key, { f, v: answers[f.key] ?? f.value });
        // Read the step back before Next/Submit: an answer LinkedIn dropped or changed must never be sent.
        const check = await verifyFilled(page, fields, answers, {});
        if (check.reason) return await discard(page, { status: 'manual', reason: check.reason, filled: [...sent, ...check.sent], shot: await snap(page, 'li-check') });
        sent.push(...check.sent);
        if (dryRun) steps.push(await snap(page, 'li-step'));        // fill-and-show: a screenshot of every step

        const follow = modal.locator('input#follow-company-checkbox');
        if (await follow.count() && await follow.isChecked()) await follow.uncheck({ force: true }).catch(() => {});

        const submit = modal.locator('button[aria-label="Submit application"], button:has-text("Submit application")');
        if (await submit.count()) {
          if (dryRun) { const shot = await snap(page, 'li-dry'); return await discard(page, { status: 'dry_run', shot, shots: [...steps.slice(0, -1), shot] }); }
          const sentShot = await snap(page, 'li-sent');              // the review step: everything that is about to go out
          await submit.first().click();
          await page.waitForTimeout(5000);
          const ok = await page.locator(':text("application was sent"), :text("Application submitted"), h3:has-text("Your application was sent")').count();
          const shot = await snap(page, ok ? 'li-done' : 'li-unsure');
          await page.locator('button[aria-label="Dismiss"]').first().click().catch(() => {});
          return ok ? { status: 'applied', shot, filled: sent, sent_shot: sentShot } : { status: 'failed', reason: 'no confirmation seen', shot, filled: sent };
        }
        const next = modal.locator('button[aria-label="Continue to next step"], button[aria-label="Review your application"], button:has-text("Next"), button:has-text("Review")').first();
        if (!await next.count()) return await discard(page, { status: 'failed', reason: 'no next button', shot: await snap(page, 'li-stuck') });
        const stepText = (await modal.innerText()).slice(0, 400);
        if (stepText === lastStep) {
          const errs = (await modal.innerText().catch(() => '')).split('\n').filter((l) => /invalid|required|please (enter|select|make)|must be|whole number|decimal/i.test(l)).slice(0, 4);
          // One self-retry for a number-shaped error ("30 days" rejected by a field that only wants "30"): strip
          // units/text from any currently-filled numeric-looking field and try Next once more before giving up.
          if (errs.length && retriedStep !== stepText) {
            retriedStep = stepText;
            const stripped = {};
            // Not just this pass's fields: one filled on the pass before is not collected again (GetixHealth: "2 years"
            // on "What is your over all experience?" stayed Invalid input), so check every earlier one still on the page.
            for (const { f, v } of past.values()) {
              if (!await modal.locator(`[data-ja-key="${f.key}"]`).count()) continue;
              if (v == null || f.options?.length || !/\d/.test(String(v))) continue;
              // "2.25" years in a box that takes whole numbers only (Embitel, 3 tries on 2026-12-28): the full years, never rounded up.
              if (/^\d+\.\d+$/.test(String(v).trim()) && /years?|experience/i.test(f.label) && !/ctc|salary|lpa/i.test(f.label)) { stripped[f.key] = String(Math.floor(+v)); continue; }
              if (!/[a-z]/i.test(String(v))) continue;
              if (!/ctc|salary|lpa|years?|experience|notice|tenure|age|days|months|number|how many|gpa|cgpa|percentage/i.test(f.label)) continue;
              const n = String(v).match(/\d+(\.\d+)?/)?.[0];
              if (n && n !== String(v)) stripped[f.key] = n;
            }
            if (Object.keys(stripped).length) {
              progress(`LinkedIn: stuck (${errs.join(' | ').slice(0, 120)}) — retrying with numbers only: ${Object.entries(stripped).map(([k, v]) => `"${past.get(k)?.f.label.slice(0, 30)}"=${v}`).join(', ')}`);
              await fill(page, [...past.values()].map((p) => p.f).filter((f) => stripped[f.key] != null), stripped, {});
              await next.click();
              await page.waitForTimeout(2000);
              continue;
            }
          }
          return await discard(page, { status: 'failed', reason: `stuck: ${errs.join(' | ').slice(0, 200)}`, shot: await snap(page, 'li-stuck') });
        }
        lastStep = stepText;
        await next.click();
      }
      return await discard(page, { status: 'failed', reason: 'too many steps' });
    } finally { await ctx.saveSession().catch(() => {}); await ctx.close(); }
  },
};

async function discard(page, result) {
  await page.locator('button[aria-label="Dismiss"]').first().click({ timeout: 3000 }).catch(() => {});
  await page.locator('button[data-control-name="discard_application_confirm_btn"], button:has-text("Discard")').first().click({ timeout: 3000 }).catch(() => {});
  return result;
}
const snap = (page, name) => capture(page, name, { fullPage: false });
