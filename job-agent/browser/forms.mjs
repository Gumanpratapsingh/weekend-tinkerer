// Generic application-form engine used by every site module.
// collect() labels every visible field, resolveFields() asks the agent's memory for answers,
// fill() types/selects/uploads them. Unknown required fields stop the run so the owner can be asked.

import { who } from './session.mjs';
import { solveCaptcha, solverConfigured } from './captcha-solver.mjs';
const AGENT = () => `${who().agent}/internal/resolve`;   // the agent of the person this task is for

// Runs in the page: tag each visible field with data-ja-key and describe it.
function describeFields(rootSel) {
  const root = rootSel ? document.querySelector(rootSel) : document;
  if (!root) return [];
  const shown = (el) => { if (!el) return false; const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  // Styled radios/checkboxes hide the real input behind their label: visible if the label is.
  const visible = (el) => el.type === 'file' || shown(el)
    || ((el.type === 'radio' || el.type === 'checkbox') && [...(el.labels || []), el.closest('label')].some(shown));
  const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/\*/g, '').trim();
  const labelOf = (el) => {
    if (el.type === 'radio' || el.type === 'checkbox') {
      // Smallest box around this one option (contains no other option): its text is the option's name.
      let box = el.parentElement;
      while (box && box.parentElement && box.parentElement.querySelectorAll('input[type="radio"], input[type="checkbox"]').length === 1) box = box.parentElement;
      const t = clean(box?.innerText || box?.textContent);
      if (t && t.length < 120) return t;
    }
    if (el.id) { const l = root.querySelector(`label[for="${CSS.escape(el.id)}"]`); const t = clean(l?.innerText || l?.textContent); if (t) return t; }
    // A box in a table row is named by its row and column: Shul Ventures' "10th | Percentage | Year of Passing" read as just "10th",
    // so the school's name went into the percentage box (2026-12-26).
    const cell = el.closest('td'), head = cell?.cellIndex > 0 && clean(cell.closest('table').querySelector('thead tr')?.cells[cell.cellIndex]?.innerText);
    if (head) { const row = clean(cell.parentElement.cells[0]?.innerText); if (row) return `${row} ${head}`; }
    const by = el.getAttribute('aria-labelledby');
    if (by) { const t = by.split(' ').map((id) => document.getElementById(id)?.innerText).filter(Boolean).join(' '); if (t) return clean(t); }
    if (el.getAttribute('aria-label')) return clean(el.getAttribute('aria-label'));
    // Zoho Recruit keeps the label on the field's wrapper component (no <label for>): without it every answer slid one box down.
    const cx = el.closest('[cx-prop-label]')?.getAttribute('cx-prop-label'); if (clean(cx)) return clean(cx);
    const wrap = el.closest('label'); if (wrap && clean(wrap.innerText || wrap.textContent)) return clean(wrap.innerText || wrap.textContent);
    const fs = el.closest('fieldset'); if (fs?.querySelector('legend')) return clean(fs.querySelector('legend').innerText);
    // A label sitting just before the field ("<label>Notice period</label><span><select>"): the nearest one, so a container
    // holding many fields gives each its own label.
    for (let n = el, k = 0; n && n !== root && k < 3; n = n.parentElement, k++) {
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.matches('label, legend, [class*="label"]') && !s.querySelector('input, select, textarea')) { const t = clean(s.innerText); if (t) return t; }
        if (s.querySelector('input, select, textarea')) break;        // that is another field's block
      }
    }
    let p = el.parentElement;
    // Only while the ancestor holds just this field: higher up, a label belongs to another field (nelgates.com's
    // name and email boxes got the "Position" label and were all filled with one answer).
    for (let i = 0; i < 4 && p && [...p.querySelectorAll('input:not([type="hidden"]), select, textarea')].length <= 1; i++, p = p.parentElement) {
      const l = p.querySelector('label, legend, .label, [class*="label"], [class*="question"]');
      if (l && !l.contains(el) && clean(l.innerText)) return clean(l.innerText);
    }
    if (clean(el.placeholder)) return clean(el.placeholder);
    // The question in plain text above the box (Rippling: <p>Years of Experience</p>, and the box's name is random: "CKHcQrgIMO" reached the person).
    for (let n = el, k = 0; n && n !== root && k < 4; n = n.parentElement, k++) {
      for (let s = n.previousElementSibling; s; s = s.previousElementSibling) {
        if (s.querySelector('input, select, textarea') || s.matches('input, select, textarea')) return clean(el.name || el.id);
        const t = clean(s.innerText);
        if (t && t.length <= 200) return t;
      }
    }
    return clean(el.name || el.id);
  };
  // Text just before an element (question heading above an option list), up to 3 levels up.
  const textBefore = (n) => { for (let k = 0; n && k < 3; k++, n = n.parentElement) {
    for (let p = n.previousElementSibling; p; p = p.previousElementSibling) { const t = clean(p.innerText); if (t && t.length > 2) return t; } } return ''; };
  const fields = [];
  const groups = new Map();
  const pfx = Math.random().toString(36).slice(2, 6);   // keys stay unique across repeated collect() passes
  let n = 0;
  for (const el of root.querySelectorAll('input, select, textarea, [role="combobox"]')) {
    if (el.dataset.jaKey || !visible(el) || el.disabled || el.readOnly && el.getAttribute('role') !== 'combobox') continue;
    // Not questions: react-select's invisible required-field twin beside each dropdown (same label, always empty), and the phone
    // widget's country search box, which vanishes when its list closes. Both made the read-back report filled forms as empty.
    if (el.type !== 'file' && el.getAttribute('aria-hidden') === 'true') continue;
    if (el.getAttribute('role') !== 'combobox' && el.tabIndex === -1 && !el.id && el.type === 'text') continue;
    if (el.closest('.iti__dropdown-content') || el.classList.contains('iti__search-input')) continue;
    // A careers site's chat assistant is not the form: Quest Global's Phenom chatbot got a résumé summary typed into it.
    // (Not <body>: Phenom marks the whole page "ph-chatbot-parent-body".)
    if (el.closest(':not(html, body):is([id*="chatbot" i], [class*="chatbot" i])')) continue;
    // LinkedIn's date picker is a plain text box: read as text it got "30 days from notice" and failed "This field is required".
    const t = (el.getAttribute('role') === 'combobox' && el.tagName !== 'SELECT') ? 'combobox'
      : el.dataset.testid === 'date-picker-input' ? 'date' : (el.type || el.tagName).toLowerCase();
    if (['hidden', 'submit', 'button', 'image', 'reset', 'search'].includes(t)) continue;
    // "Autofill from resume" boxes (Ashby): an upload there re-renders the form and wipes our answers (NETGEAR: Email empty).
    if (t === 'file' && el.closest('[class*="autofill" i]')) continue;
    const required = el.required || el.getAttribute('aria-required') === 'true' || /\*/.test(el.closest('div, fieldset')?.querySelector('label, legend')?.innerText || '');
    if (t === 'radio' || t === 'checkbox') {
      // The question's container: nearest fieldset/group, else the nearest ancestor holding 2+ options of this type.
      let fs = el.closest('fieldset, [role="radiogroup"], [role="group"]');
      if (!fs) { let a = el.parentElement; while (a && a !== root && a.querySelectorAll(`input[type="${t}"]`).length < 2) a = a.parentElement; fs = a && a !== root ? a : null; }
      // Separate consent statements down a page are one question each, not options of the heading above them: Quest Global's two were
      // read as "Add Work Experience", and the ";" in their text broke the answer (2026-12-29).
      // (A fieldset around the whole form, as theirs is, groups nothing: it holds text boxes too.)
      const consent = t === 'checkbox' && (!el.closest('fieldset, [role="group"]') || fs.querySelector('select, textarea, input:not([type="checkbox"], [type="radio"], [type="hidden"])')) && /\bI (hereby )?(agree|consent|acknowledge|accept|certify|declare|confirm|understand|have read)\b/i.test(labelOf(el));
      if (consent) fs = null;
      const opts = fs ? [...fs.querySelectorAll(`input[type="${t}"]`)].map(labelOf) : [];
      // Question text = the container's first text that isn't one of its options.
      const lead = fs ? [...fs.querySelectorAll('legend, label, span, p, div, h3, h4')].map((n) => clean(n.childElementCount ? n.firstChild?.textContent : n.innerText))
        .find((x) => x && x.length > 2 && !opts.includes(x)) : '';
      const groupLabel = clean(fs?.querySelector('legend')?.innerText) || lead || textBefore(fs || el) || labelOf(fs || el);
      const gname = t === 'radio' && el.name ? `r:${el.name}` : consent ? `consent:${labelOf(el)}` : `${t}:${groupLabel || el.name || el.closest('fieldset')?.id || ''}`;
      const optLabel = labelOf(el);
      if (!groups.has(gname)) {
        const key = `f${pfx}${n++}`; groups.set(gname, key);
        fields.push({ key, label: t === 'checkbox' && !fs ? optLabel : groupLabel, type: t, options: [],
          required: required || /\*/.test(fs?.innerText?.split('\n')[0] || '') || fs?.getAttribute('aria-required') === 'true' });
      }
      const key = groups.get(gname);
      el.dataset.jaKey = key;
      el.dataset.jaOpt = optLabel;
      fields.find((f) => f.key === key).options.push(optLabel);
      continue;
    }
    const key = `f${pfx}${n++}`;
    el.dataset.jaKey = key;
    const f = { key, label: labelOf(el), type: t === 'select-one' ? 'select' : t, required, value: el.value || '' };
    if (el.tagName === 'SELECT') f.options = [...el.options].map((o) => clean(o.text)).filter((o) => o && !/^(select|choose|--)/i.test(o));
    // A dropdown with no empty first choice shows its first option before anyone picks it ("Male" for someone whose answer is Female,
    // 2026-12-20 and 26): that is not an answer, so it is asked like an empty box.
    // (Not a dial code "+91 India" or a bare number, "0" months: right as they stand, and a pointless question.)
    if (f.type === 'select' && f.options.length > 1 && el.selectedIndex === 0 && !el.options[0].defaultSelected && !/^(\+\d|\d+$)/.test(clean(el.options[0].text))) f.value = '';
    if (t === 'file') f.accept = el.accept || '';
    fields.push(f);
  }
  return fields;
}

// Open a dropdown. An empty Angular Material select sits under its own floating label, which swallows the click (Stark's
// "more than one year of exp?" never opened, 2026-11-25): then the click is sent to the box's own trigger.
async function openBox(el, timeout) {
  await el.click({ timeout }).catch(async () => {
    await el.focus({ timeout: 2000 });
    await el.evaluate((e) => (e.querySelector('[class*="trigger"]') || e).click());
  });
}

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// Every calendar day a date string can mean: "23-09-2002" (day first, as the profile keeps it), ISO, "Sep 23, 2002", "23 September 2002", "23-sep-2002".
// A numeric date with both parts <= 12 is ambiguous, so both readings are returned.
function dayReadings(s) {
  const t = String(s ?? '').trim(), out = [];
  const add = (y, m, d) => { if (y > 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31) out.push(`${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`); };
  let m;
  if ((m = t.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/))) add(+m[1], +m[2], +m[3]);
  else if ((m = t.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) { add(+m[3], +m[2], +m[1]); add(+m[3], +m[1], +m[2]); }
  else if ((m = t.match(/^([a-z]{3,})\.? (\d{1,2}),? (\d{4})$/i)) || (m = t.match(/^(\d{1,2})[ -]([a-z]{3,})\.?,?[ -](\d{4})$/i))) {
    const [name, d] = /^\d/.test(m[1]) ? [m[2], m[1]] : [m[1], m[2]];
    const mi = MONTHS.findIndex((x) => x.startsWith(name.toLowerCase().slice(0, 3)));
    if (mi >= 0) add(+m[3], mi + 1, +d);
  }
  return out;
}
const sameDay = (want, got) => { const w = dayReadings(want); return !!w.length && dayReadings(got).includes(w[0]); };

// Read-only boxes that open a calendar dialog (react-day-picker: Akrivia HCM's "Date Of Birth", 3 forms not sent on 2026-11-27):
// typing does nothing, so open it, go to the year and month, and click the day.
async function isDayPicker(page, el) {
  const [ro, pop] = await el.first().evaluate((e) => [e.readOnly, e.getAttribute('aria-haspopup')]).catch(() => []);
  if (!ro || pop !== 'dialog') return false;
  await openBox(el.first(), 4000);
  await page.waitForTimeout(500);
  const owned = await el.first().getAttribute('aria-controls').catch(() => null);    // only set while the dialog is open
  if (owned && await page.locator(`[id="${owned}"] table[role="grid"]`).count().catch(() => 0)) return owned;
  await page.keyboard.press('Escape').catch(() => {});
  return false;
}
async function pickDay(page, owned, iso) {
  const cal = page.locator(`[id="${owned}"]`);
  const [y, mo] = iso.split('-').map(Number);
  const shown = async () => {                     // the month grid's label, "November 2026"
    const m = String(await cal.locator('table[role="grid"]').first().getAttribute('aria-label').catch(() => '')).match(/([a-z]+) (\d{4})/i);
    return m ? +m[2] * 12 + MONTHS.indexOf(m[1].toLowerCase()) : null;
  };
  // A year view (caption "2026, Select year") saves hundreds of month clicks for a birth date: page to the year and pick it.
  const yearBtn = cal.locator('[data-slot="calendar-caption-year"], button[aria-label$="Select year"]').first();
  if (await yearBtn.count()) {
    await yearBtn.click().catch(() => {});
    for (let i = 0; i < 20; i++) {
      const pick = cal.locator('[role="gridcell"] button').filter({ hasText: new RegExp(`^\\s*${y}\\s*$`) }).first();
      if (await pick.count()) { await pick.click(); break; }
      const first = parseInt(await cal.locator('[role="gridcell"] button').first().innerText().catch(() => ''), 10);
      const step = cal.locator(`button[aria-label="${first > y ? 'Previous' : 'Next'} years"]`).first();
      if (!first || !await step.count()) break;
      await step.click(); await page.waitForTimeout(150);
    }
    await page.waitForTimeout(300);
    // Some pickers show a month grid next; others go straight back to the days.
    const month = cal.locator('[role="gridcell"] button').filter({ hasText: new RegExp(`^\\s*${MONTHS[mo - 1].slice(0, 3)}`, 'i') }).first();
    if (!await cal.locator('td[data-day]').count() && await month.count()) { await month.click(); await page.waitForTimeout(300); }
  }
  // Then month by month to the exact month (bounded: 100 years).
  for (let i = 0; i < 1200; i++) {
    const at = await shown();
    if (at == null || at === y * 12 + mo - 1) break;
    await cal.locator(`button[aria-label="${at > y * 12 + mo - 1 ? 'Previous' : 'Next'} month"]`).first().click();
  }
  await cal.locator(`td[data-day="${iso}"] button`).first().click();
  await page.waitForTimeout(400);
}

export async function collect(page, rootSel = null) {
  const fields = await page.evaluate(describeFields, rootSel);
  // React comboboxes: open each to read its options.
  for (const f of fields.filter((x) => x.type === 'combobox')) {
    const el = page.locator(`[data-ja-key="${f.key}"]`);
    try {
      await openBox(el, 3000);
      await page.waitForTimeout(400);
      // Only this combobox's open listbox (other widgets keep hidden option lists in the DOM).
      const owned = await el.getAttribute('aria-controls') || await el.getAttribute('aria-owns');
      const opts = owned ? page.locator(`[id="${owned}"] [role="option"]`) : page.locator('[role="option"]:visible');
      f.options = (await opts.allInnerTexts()).map((s) => s.trim()).filter(Boolean).slice(0, 400);
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
    } catch { f.options = []; }
    if (!f.options.length) f.type = 'text';
  }
  return fields;
}

// A lone checkbox: the answer means "tick it" if it agrees, or simply names the box's own label (Okta's "I acknowledge").
const saysYes = (f, v) => /^(yes|true|(i\s+)?(agree|acknowledge|accept|consent|confirm|understand|certify|have read))/i.test(String(v).trim())
  || (f.options?.length === 1 && String(v).trim().toLowerCase() === String(f.options[0]).trim().toLowerCase() && !/^no\b/i.test(String(v).trim()));
const PICKER = /location|city|address|town|where.*based|college|school|university/i;   // autocomplete boxes: a suggestion replaces the typed text
// Photo and ID-proof slots (an image-only accept list, "Aadhar card photocopy", "Latest Photograph") never get the resume.
const NOT_RESUME = /cover|photo|picture|image|avatar|aadh?a?r|pan card|passport|id proof|identity/i;
const isResume = (f) => f.type === 'file' && /resume|cv|curriculum/i.test(`${f.label} ${f.accept}`)
  || (f.type === 'file' && !NOT_RESUME.test(f.label) && !/^[\s,]*((image\/[\w*+.-]+|\.(bmp|gif|jfif|jpe?g|png|tiff?|webp|heic))[\s,]*)+$/i.test(f.accept || ''));
const isCover = (f) => f.type === 'file' && /cover/i.test(f.label);
const filled = (f) => f.value && !['checkbox', 'radio', 'file'].includes(f.type) && !/^(select|choose)/i.test(f.value);

/** Ask the agent for answers. Returns {answers, unknown}; resume/cover-letter files are handled locally. */
export async function resolveFields(fields, job) {
  const ask = fields.filter((f) => f.type !== 'file' && !filled(f));
  if (!ask.length) return { answers: {}, unknown: [] };
  const r = await fetch(AGENT(), { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ job_id: job.id, context: `${job.title} at ${job.company}`, fields: ask }) });
  if (r.status === 503) { const e = new Error('AI busy, retry later'); e.retryLater = true; throw e; }
  if (!r.ok) throw new Error(`agent resolve ${r.status}`);
  return r.json();
}

export async function fill(page, fields, answers, { resume } = {}) {
  page.setDefaultTimeout(6000);
  for (const f of fields) {
    let el = page.locator(`[data-ja-key="${f.key}"]`);
    // React forms re-render and drop our marker: fall back to the field's visible label (a text box first:
    // "Phone" can also match the country-code picker next to it).
    if (!await el.count() && f.label) {
      const name = f.label.slice(0, 80);
      el = page.getByRole('textbox', { name, exact: false }).first();
      if (!await el.count()) el = page.getByLabel(name, { exact: false }).first();
    }
    try {
      if (isResume(f) && resume) { await el.first().setInputFiles(resume); await page.waitForTimeout(1500); continue; }
      if (isCover(f)) continue;
      const v = answers[f.key];
      if (v == null || v === '') continue;
      if (f.type === 'email' && !/^\S+@\S+\.\S+$/.test(String(v).trim())) { console.error(`fill ${f.key} "${f.label}": not an email, left empty`); continue; }
      const day = dayReadings(v)[0];
      const owned = day && ['text', 'date', 'combobox'].includes(f.type) && await isDayPicker(page, el);
      if (owned) { await pickDay(page, owned, day); continue; }
      if (f.type === 'select') { await el.selectOption({ label: v }).catch(() => el.selectOption(v)); }
      else if (f.type === 'combobox') {
        await openBox(el, 6000); await el.fill(String(v)).catch(() => page.keyboard.type(String(v)));
        await page.waitForTimeout(600);
        // Only this box's open list (the phone widget keeps hidden country options in the DOM, and "4" matched one of those),
        // the exact option first so "4" can't pick "14".
        const owned = await el.first().getAttribute('aria-controls').catch(() => null) || await el.first().getAttribute('aria-owns').catch(() => null);
        const pool = owned ? page.locator(`[id="${owned}"] [role="option"]`) : page.locator('[role="option"]:visible');
        const exact = pool.filter({ hasText: new RegExp(`^\\s*${String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i') }).first();
        const opt = await exact.count() ? exact : pool.filter({ hasText: String(v) }).first();
        if (await opt.count()) await opt.click(); else await page.keyboard.press('Enter');
      } else if (f.type === 'radio') {
        const marked = page.locator(`[data-ja-key="${f.key}"][data-ja-opt="${String(v).replace(/"/g, '\\"')}"]`).first();
        if (await marked.count()) {
          await marked.evaluate((e) => (e.labels?.[0] || e.closest('label') || e).click());
          if (!await marked.isChecked().catch(() => true)) await marked.check({ force: true }).catch(() => {});
        }
        else {                                    // re-rendered custom radios: pick the option by its visible text
          const byRole = page.getByRole('radio', { name: String(v), exact: true }).first();
          if (await byRole.count()) await byRole.check({ force: true });
          else await page.getByText(String(v), { exact: true }).first().click();
        }
      } else if (f.type === 'checkbox') {
        const wanted = String(v).split(/\s*[;|]\s*/);
        // Semantic UI boxes (greytHR's "I agree to Terms") keep the label beside the hidden input, not linked to it: ticking the
        // input alone shows checked but the site's model stays unticked ("Terms and Conditions field is required", 2026-11-24).
        const tick = async (loc) => { if (await loc.isChecked().catch(() => false)) return;
          await loc.evaluate((e) => (e.labels?.[0] || e.closest('label')
            || (e.parentElement?.querySelectorAll('input').length === 1 && e.parentElement.querySelector(':scope > label')) || e).click()).catch(() => {});
          if (!await loc.isChecked().catch(() => true)) await loc.check({ force: true }).catch(() => {}); };
        if (f.options.length <= 1) { if (saysYes(f, v)) await tick(el.first()); }   // a lone box has no option list
        else for (const w of wanted) await tick(page.locator(`[data-ja-key="${f.key}"][data-ja-opt="${w.replace(/"/g, '\\"')}"]`).first());
      } else if (f.type === 'date') {
        // "Immediately" / "30 days from notice" (a start date): that many days from today.
        const rel = String(v).match(/(\d+)\s*(day|week|month)s?\b/i);
        // Day first, as the profile keeps it: new Date("23-09-2002") is invalid and left the birth date empty (3 forms).
        const dt = day ? new Date(`${day}T00:00`) : /^immediate/i.test(String(v)) ? new Date() : rel ? new Date() : new Date(/^\w+ \d{4}$/.test(String(v)) ? `1 ${v}` : String(v));
        if (rel) dt.setDate(dt.getDate() + +rel[1] * { day: 1, week: 7, month: 30 }[rel[2].toLowerCase()]);
        const native = await el.evaluate((e) => e.type === 'date').catch(() => true);
        // Local parts, not toISOString: midnight in India is still the day before in UTC (a birth date went in as 22 Sep, 2026-11-24).
        const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const mdy = (d) => `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}/${d.getFullYear()}`;
        await el.fill(Number.isNaN(+dt) ? String(v) : native ? iso(dt) : mdy(dt));
      } else {
        const isPicker = PICKER.test(f.label);
        try {
          if (isPicker) { await el.fill(''); await el.pressSequentially(String(v), { delay: 70 }); }   // key by key: pickers only suggest on keystrokes
          else await el.fill(String(v));
        } catch (e) {
          // Looks like a field but is a custom dropdown ("How did you hear…"): open it and pick the option by text.
          if (!/not an <input>|not editable/i.test(e.message)) throw e;
          await openBox(el, 5000);
          await page.waitForTimeout(600);
          const opt = page.getByRole('option', { name: String(v), exact: false }).first();
          if (await opt.count()) await opt.click(); else await page.getByText(String(v), { exact: false }).first().click({ timeout: 4000 });
          continue;
        }
        // Autocomplete fields (city/location pickers): a suggestion must be chosen or the site treats it as empty.
        if (isPicker) {
          await page.waitForTimeout(2000);
          const opts = page.locator('[role="option"]:visible, .pac-item:visible, li[class*="suggestion"]:visible, li[class*="option"]:visible');
          const city = String(v).split(',')[0].trim();
          const match = (all) => all.findIndex((t) => !/^\s*no (match|result|location)/i.test(t) && t.toLowerCase().includes(city.toLowerCase()));
          // "Chennai, India" finds nothing where "Chennai" does (openings.co: "No matching locations", then "Select a location
          // from the list" at Submit, 6 times on 2026-12-23): search again with the city alone.
          if (city !== String(v).trim() && await opts.count() && match(await opts.allInnerTexts()) < 0) {
            await el.fill(''); await el.pressSequentially(city, { delay: 70 });
            await page.waitForTimeout(2000);
          }
          if (await opts.count()) {
            const i = Math.max(0, match(await opts.allInnerTexts()));
            await opts.nth(i).click().catch(() => {});
          }                                                 // (never press Enter here: it can submit the form early)
        }
      }
    } catch (e) { console.error(`fill ${f.key} "${f.label}": ${e.message}`); }
  }
  // Forms that re-render after a choice (Protionix: picking "Experienced" emptied "Years of Experience") lose typed
  // values: refill any text box that came back empty.
  for (const f of fields) {
    const v = answers[f.key];
    if (v == null || v === '' || !['text', 'textarea', 'number', 'tel', 'email', 'url'].includes(f.type)) continue;
    const el = page.locator(`[data-ja-key="${f.key}"]`).first();
    if (await el.count() && await el.inputValue().catch(() => 'x') === '') await el.fill(String(v)).catch(() => {});
  }
}

// Dropdowns whose list changed because of another answer (Codec Networks: picking the Team reloads "Job title", so the title chosen
// from the old list was gone, 3 forms on 2026-12-29): returned with the new list, to be asked again.
async function changedLists(page, fields, answers) {
  const asked = fields.filter((f) => f.type === 'select' && answers[f.key] != null && answers[f.key] !== '');
  const now = await page.evaluate((keys) => keys.map((k) => { const el = document.querySelector(`select[data-ja-key="${k}"]`);
    return el && [...el.options].map((o) => o.text.replace(/\s+/g, ' ').replace(/\*/g, '').trim()).filter((o) => o && !/^(select|choose|--)/i.test(o)); }), asked.map((f) => f.key)).catch(() => []);
  return asked.flatMap((f, i) => now[i]?.length && now[i].join('|') !== f.options.join('|') && !now[i].some((o) => norm(o) === norm(answers[f.key]))
    ? [Object.assign(f, { options: now[i], value: '' })] : []);
}

// Runs in the page: what each tagged field holds right now (null: the field is gone, the form re-rendered).
function readValues(keys) {
  const out = {};
  for (const key of keys) {
    const els = [...document.querySelectorAll(`[data-ja-key="${key}"]`)];
    const el = els[0];
    if (!el) out[key] = null;
    else if (el.type === 'radio') {
      // LinkedIn rebuilds the option it ticks, so the new one has no marker and only the unticked one kept it: look at the whole group
      // and read that option's own text (real answers reported as empty, 9 forms not sent on 2026-11-02/03).
      const on = (el.name ? [...document.querySelectorAll(`input[type="radio"][name="${CSS.escape(el.name)}"]`)] : els).find((e) => e.checked);
      let box = on?.parentElement;
      while (box?.parentElement && box.parentElement.querySelectorAll('input[type="radio"]').length === 1) box = box.parentElement;
      out[key] = on ? on.dataset.jaOpt || (box?.innerText || '').trim() : '';
    }
    else if (el.type === 'checkbox') out[key] = els.filter((e) => e.checked).map((e) => e.dataset.jaOpt || 'yes').join('; ');
    else if (el.tagName === 'SELECT') out[key] = `${el.selectedOptions[0]?.text?.trim() || ''}\n${el.value}`;
    else if (el.getAttribute('role') === 'combobox' && !el.value) {
      // React selects show the choice beside the input: the nearest box around it that has text.
      let box = el.parentElement, t = '';
      for (let i = 0; !t && box && i < 4; i++, box = box.parentElement) t = (box.innerText || '').trim();
      out[key] = t;
    } else out[key] = el.value ?? '';
  }
  return out;
}

const norm = (s) => String(s ?? '').toLowerCase().replace(/\*/g, '').replace(/\s+/g, ' ').trim();
// Does what the page shows match what we meant to send? Lenient on formatting (phone codes, picker suggestions, dates).
function sameValue(f, want, got) {
  if (f.type === 'checkbox' && f.options.length <= 1) return saysYes(f, want) ? !!got : true;
  const w = norm(want), g = norm(got);
  if (!g) return false;
  if (g === w || g.includes(w)) return true;
  if (sameDay(want, got)) return true;                                  // "23-09-2002" shown as "23/09/2002" or "Sep 23, 2002"
  const digits = (s) => String(s).replace(/\D/g, '');
  // The same number, shown with the site's own formatting: "95712 42175", "₹15,00,000" (2 forms not sent on 2026-11-03).
  if (/^[\d\s+(),.-]+$/.test(String(want)) && digits(want).length >= 5 && digits(want) === digits(got)) return true;
  if (/\+/.test(`${want}${got}`) && digits(want).length && digits(want).length <= 4 && digits(want) === digits(got)) return true;   // "(+91)" = "India+91"
  if (f.type === 'tel') return digits(got).length >= 6 && digits(want).endsWith(digits(got).slice(-10));
  if (f.type === 'number') return parseFloat(g) === parseFloat(w);
  if (f.type === 'date') return true;                                   // date pickers reformat: filled is enough
  if (f.type === 'checkbox') return w.split(/\s*[;|]\s*/).every((x) => g.split('; ').includes(x));
  if (PICKER.test(f.label) && w.split(',')[0].length >= 3 && g.includes(w.split(',')[0])) return true;   // "Chennai" -> "Chennai, Tamil Nadu, India"
  return !['radio', 'select', 'combobox'].includes(f.type) && w.includes(g) && g.length >= Math.min(20, w.length / 2);   // text cut by a maxlength
}

/** Read the form back after fill(): {sent: what the page holds, wrong: answers it doesn't show}. Fields the form re-rendered
 *  (our marker gone) are found again by their label. */
export async function checkForm(page, fields, answers) {
  // Boxes without a real question for a label ("", "Select", a currency code "INR") are skipped: a mismatch there says
  // nothing about our answers (Keka's read-only currency box flagged every time in the offline test).
  const meant = fields.filter((f) => !['file'].includes(f.type) && answers[f.key] != null && answers[f.key] !== ''
    && f.label.trim() && !NOT_A_QUESTION.test(f.label) && !/^[A-Z]{2,4}$/.test(f.label.trim())
    && !(f.type === 'email' && !/^\S+@\S+\.\S+$/.test(String(answers[f.key]).trim())));   // fill() leaves a non-email empty on purpose
  const shown = fields.filter((f) => !['file', 'radio', 'checkbox'].includes(f.type) && filled(f));   // prefilled by the site (name, email)
  const vals = await page.evaluate(readValues, [...meant, ...shown].map((f) => f.key)).catch(() => ({}));
  const lost = [...meant, ...shown].filter((f) => vals[f.key] == null);
  if (lost.length) {
    const again = await page.evaluate(describeFields, null).catch(() => []);
    const now = await page.evaluate(readValues, again.map((g) => g.key)).catch(() => ({}));
    // Give the found box our key back: the refill and the second read only know the old key (TD Synnex's re-rendered form read
    // as "nothing" in every box on the second pass, 2026-11-08).
    for (const f of lost) {
      const g = again.find((x) => norm(x.label) === norm(f.label) && (x.type === f.type || x.type === 'text'));
      if (!g) continue;
      vals[f.key] = now[g.key];
      await page.evaluate(([from, to]) => document.querySelectorAll(`[data-ja-key="${from}"]`).forEach((e) => { e.dataset.jaKey = to; }), [g.key, f.key]).catch(() => {});
    }
  }
  const show = (f, v) => f.type === 'select' ? String(v ?? '').split('\n')[0] : String(v ?? '');
  const sent = [...meant, ...shown].filter((f) => vals[f.key]).map((f) => ({ label: f.label, value: show(f, vals[f.key]).slice(0, 300) }));
  const wrong = meant.filter((f) => !sameValue(f, answers[f.key], vals[f.key])).map((f) => ({ key: f.key, label: f.label, want: String(answers[f.key]), got: vals[f.key] == null ? null : show(f, vals[f.key]) }));
  return { sent, wrong };
}
// Read back, refill what didn't stick once (slow re-renders), read again. Returns {sent, wrong, reason}.
export async function verifyFilled(page, fields, answers, more = {}) {
  let check = await checkForm(page, fields, answers);
  if (check.wrong.length) {
    await fill(page, fields.filter((f) => check.wrong.some((w) => w.key === f.key)), answers, more);
    check = await checkForm(page, fields, answers);
  }
  const reason = check.wrong.length ? `form check failed, not submitted: ${check.wrong.map((w) => `"${w.label.slice(0, 50)}" shows "${String(w.got ?? 'nothing').slice(0, 30)}" instead of "${w.want.slice(0, 30)}"`).join('; ')}`.slice(0, 450) : null;
  return { ...check, reason };
}

export async function captchaVisible(page) {
  for (const fr of page.frames()) {
    if (/hcaptcha\.com\/.*(challenge|checkbox)|recaptcha\/api2\/(bframe|anchor)|challenges\.cloudflare\.com/.test(fr.url())) {
      const box = await fr.frameElement().then((h) => h.boundingBox()).catch(() => null);
      if (box && box.width > 50 && box.height > 50) {
        if (solverConfigured()) {
          const r = await solveCaptcha(page).catch(() => ({ solved: false }));
          if (r.solved) return false;
        }
        return true;
      }
    }
  }
  return false;
}

// Fields that are not questions for a person: a text CAPTCHA (a human check, never answered by us), placeholders,
// error messages and links to some other form. They hand the job to the person instead of becoming a question.
export const CAPTCHA_Q = /captcha|enter (all )?\d+ characters|characters? (exactly )?as shown|type the (text|characters|word)s? (you see|shown)|security check/i;
export const NOT_A_QUESTION = /^(select|choose|please (select|choose)|--+)[\s.…-]*$|unable to process (this|the) file|please answer this to continue|forms\.gle|docs\.google\.com\/forms|fill (the|this) (google )?form/i;
// A box's random internal name, not a question: "QJGjjLVmtI", "-ibDqAd62s".
const randomName = (label) => /^[\w-]{8,40}$/.test(label) && (label.match(/(?=[a-z][A-Z]|[A-Z][a-z]|\d[a-zA-Z]|[a-zA-Z]\d)/g) || []).length >= 3;
export function oddField(unknown) {
  const cap = unknown.find((u) => CAPTCHA_Q.test(u.label));
  if (cap) return { status: 'manual', reason: 'captcha (text CAPTCHA in the form)' };
  if (unknown.some((u) => randomName(u.label.trim()))) return { status: 'manual', reason: 'form needs you: a box has no readable question' };
  const odd = unknown.find((u) => NOT_A_QUESTION.test(u.label));
  if (odd) return { status: 'manual', reason: `form needs you: "${odd.label.slice(0, 80)}"` };
  return null;
}

/** Shared flow for one-page forms: collect -> resolve -> (stop if unknown) -> fill -> optional submit. */
export async function fillForm(page, job, { root = null, resume, dryRun, partial = false }) {
  let fields = await collect(page, root);
  if (fields.length < 3 && root) fields = [...fields, ...await collect(page, null)];   // root matched the wrong form: whole page
  // A sign-in box beside the upload (BMC Helix): never ask for a password or type one. The person signs in or applies there.
  if (fields.some((f) => f.type === 'password')) return { status: 'manual', reason: `needs an account on ${new URL(page.url()).hostname}`, fields: fields.length, filled: [] };
  const { answers, unknown } = await resolveFields(fields, job);
  // A text CAPTCHA is a human check: never keep an answer for it (the AI typed "YES" into Zoho's), hand it to the person.
  for (const f of fields.filter((x) => x.type !== 'file' && CAPTCHA_Q.test(x.label))) {
    delete answers[f.key];
    if (!unknown.some((u) => u.key === f.key)) unknown.push({ key: f.key, label: f.label, type: f.type, required: true });
  }
  // Consent boxes are often not marked required but block submission: never submit with one unanswered.
  // An optional box for marketing messages is not one of those: it stays unticked (Quest Global's SMS box).
  const blocking = unknown.filter((u) => u.required || (/agree|acknowledg|consent|terms|privacy|certify/i.test(u.label)
    && !(u.type === 'checkbox' && /\bmarketing\b|\bpromotional\b|newsletter/i.test(u.label))));
  const filled = fields.filter((f) => answers[f.key] != null).map((f) => ({ label: f.label, value: String(answers[f.key]) }));
  const odd = !partial && oddField(blocking);
  if (odd) return { ...odd, fields: fields.length, filled };
  if (blocking.length && !partial) return { status: 'needs_answer', unknown: blocking, fields: fields.length, filled };
  await fill(page, fields, answers, { resume });                 // partial (owner handoff): fill all we know anyway
  if (blocking.length) return { status: 'needs_answer', unknown: blocking, fields: fields.length, filled };
  const moved = await changedLists(page, fields, answers);
  if (moved.length) {
    const again = await resolveFields(moved, job);
    for (const f of moved) answers[f.key] = again.answers[f.key];
    // It had an answer before, so never leave the site's own first choice standing in for one.
    const open = moved.filter((f) => answers[f.key] == null || answers[f.key] === '');
    if (open.length && !partial) return { status: 'needs_answer', unknown: open.map((f) => again.unknown.find((u) => u.key === f.key) || f), fields: fields.length, filled };
    await fill(page, moved, answers, { resume });
  }
  // Read the form back before anything is submitted: a field the site emptied or changed after we filled it must never go
  // out (NETGEAR's Ashby form re-rendered and showed "No" for work authorization while our answer was "Yes").
  const check = await verifyFilled(page, fields, answers, { resume });
  if (check.reason) return { status: 'manual', reason: check.reason, fields: fields.length, filled: check.sent };
  return { status: dryRun ? 'dry_run' : 'filled', fields: fields.length, unknown, filled: check.sent };
}
