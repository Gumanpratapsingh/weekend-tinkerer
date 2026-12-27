// Fill in a plan page by chatting. A private page (pages.mjs) that is a daily plan can describe itself with
//   <script type="application/json" id="cupboard-plan">{"ticks": {id: label}, "stages": {id: label}, "starts": {id: day}, "later": [ids "everything" leaves out], "ask": "20:30", "about": "..."}</script>
// Its owner then tells their Health & glow chat what they did, in their own words ("did the walk, weight 106.4, started
// running today"), and the assistant's answer carries actions that are checked here and saved to that page's own store.
// Each evening the chat asks how the day went. Nothing about a person's plan is in this file: it all comes from their page.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DATA, one, all, run, getKv, setKv } from './db.mjs';
import { merge } from './pages.mjs';

const ROOT = join(DATA, 'pages'), IST = 5.5 * 3600e3, DAY = 86400e3;
const ist = (t = Date.now()) => new Date(t + IST).toISOString();
const today = () => ist().slice(0, 10);
const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(s));
const nice = (d) => new Date(d).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
const clean = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const num = (v, lo, hi) => { const n = typeof v === 'string' ? Number(v.replace(',', '.')) : v; return typeof n === 'number' && n >= lo && n <= hi ? Math.round(n * 10) / 10 : null; };

const cache = new Map();                                      // file -> {at, plan}
export function planOf(user) {
  let names = [];
  try { names = readdirSync(ROOT); } catch { return null; }
  for (const page of names) {
    const file = join(ROOT, page, `${user.username}.html`);
    try {
      const at = statSync(file).mtimeMs;
      if (cache.get(file)?.at !== at) {
        const m = /<script type="application\/json" id="cupboard-plan">([\s\S]*?)<\/script>/.exec(readFileSync(file, 'utf8'));
        const p = m ? JSON.parse(m[1]) : null;
        cache.set(file, { at, plan: p && p.ticks ? { page, ticks: p.ticks, stages: p.stages || {}, ask: /^\d\d:\d\d$/.test(p.ask) ? p.ask : '20:30', about: clean(p.about, 1500), starts: p.starts || {}, later: Array.isArray(p.later) ? p.later : [] } : null });
      }
      if (cache.get(file).plan) return cache.get(file).plan;
    } catch { /* not this person's page, or not a plan */ }
  }
  return null;
}
const read = (user, page, k) => { const r = one('SELECT v FROM page_data WHERE user_id = ? AND page = ? AND k = ?', user.id, page, k); return r ? JSON.parse(r.v) : null; };
const save = (user, page, k, patch) => run(`INSERT INTO page_data(user_id, page, k, v, updated) VALUES(?,?,?,?,?)
  ON CONFLICT(user_id, page, k) DO UPDATE SET v = excluded.v, updated = excluded.updated`, user.id, page, k, JSON.stringify(merge(read(user, page, k) || {}, patch)), Date.now());
const startOf = (plan, set, id) => (isDay(set.starts?.[id]) ? set.starts[id] : isDay(plan.starts[id]) ? plan.starts[id] : null);

/** What the assistant needs to know to turn this person's words into actions. */
export function prompt(user) {
  const plan = planOf(user);
  if (!plan) return '';
  const set = read(user, plan.page, 'settings') || {}, t = today(), done = read(user, plan.page, `lists/days/${t}`)?.ticks || {};
  const habits = Object.entries(set.habits || {}).filter(([, h]) => h && !h.until);
  return `
${user.name.split(' ')[0]} follows a daily plan page in Cupboard, and this chat fills it in for them. ${plan.about}
Whenever they tell you what they did, ate, weighed, started, stopped or postponed, understand it from their own words (typos, Hindi or Hinglish too) and add actions:
- {"type":"log","date":"YYYY-MM-DD","done":["id"],"undone":["id"],"weight":106.4,"waist":110,"note":"short note"}
  done: only ids from the list below that they clearly said they did (just "all" when they say they did everything, never the whole list); undone: ids they say they missed, every one of them ("everything except X and Y" is done ["all"], undone [id of X, id of Y]).
  date: today unless they say otherwise ("yesterday"). weight in kg and waist in cm, only if they gave the number. note: anything worth remembering that is not a tick (ate something else, knee pain).
- {"type":"stage","stage":"id","start":"YYYY-MM-DD"} when they say they started a stage (today unless they say when), or will start it on another day. "Not yet" with no date: today plus 7 days.
- {"type":"habit","title":"short name","time":"HH:MM" or null,"days":[0-6, 0 is Sunday] or null} when they started something regular that is NOT in the list below. {"type":"habit","remove":"h1"} when they stopped one.
Ids to tick: ${Object.entries(plan.ticks).map(([k, v]) => `${k} = ${v}`).join('; ')}.
Already ticked today (${t}): ${Object.keys(done).filter((k) => done[k] === true).join(', ') || 'nothing yet'}.
Stages: ${Object.entries(plan.stages).map(([k, v]) => `${k} = ${v}, ${set.said?.[k] ? 'started' : 'planned for'} ${startOf(plan, set, k)}`).join('; ') || 'none'}.
Habits they added: ${habits.map(([k, h]) => `${k} = ${h.title}${h.time ? ` at ${h.time}` : ''}`).join('; ') || 'none'}.
Never invent something they did not say. Do not list what you saved: the app adds that line. Reply in one or two short, friendly sentences; if something is unclear, ask one question.
Never change medicines or doses. For pain, dizziness or breathlessness tell them to stop and see a doctor.`;
}

/** Carries out one action from the assistant, after checking it. Returns the line that tells the person what was saved. */
export function apply(user, a) {
  const plan = planOf(user);
  if (!plan || !a) return null;
  const { page } = plan, t = today(), set = read(user, page, 'settings') || {};
  if (a.type === 'log') {
    const date = isDay(a.date) ? a.date : t;
    if (date > t || Date.parse(t) - Date.parse(date) > 14 * DAY) return null;
    // The AI may answer with the name instead of the id ("isabgol"): accept a name that fits exactly one thing.
    const known = { ...plan.ticks, ...Object.fromEntries(Object.entries(set.habits || {}).filter(([, h]) => h && !h.until).map(([k, h]) => [k, h.title])) };
    const find = (x) => { const w = clean(x, 80).toLowerCase(); if (Object.hasOwn(known, w)) return w; const hit = w.length > 2 ? Object.keys(known).filter((k) => known[k].toLowerCase().includes(w)) : []; return hit.length === 1 ? hit[0] : null; };
    const list = (x) => (Array.isArray(x) ? x : []).map(String), missed = list(a.undone).map(find), many = list(a.done).length > 4 || list(a.done).includes('all');
    if (many && missed.includes(null)) return '⚠️ I could not tell which one you missed, so I ticked nothing. Say it once more, for example "all except dinner".';
    const ids = (x) => list(x).flatMap((i) => (i === 'all' ? Object.keys(plan.ticks) : [find(i)])).filter(Boolean);
    const no = [...new Set(ids(a.undone))], yes = [...new Set(ids(a.done))].filter((i) => !no.includes(i) && !(many && date === t && plan.later.includes(i))), out = [];   // "everything except X" leaves X out
    const label = (i) => known[i], when = date === t ? '' : ` (${nice(date)})`;
    const note = clean(a.note, 160), patch = {};
    if (yes.length || no.length) patch.ticks = Object.fromEntries([...yes.map((i) => [i, true]), ...no.map((i) => [i, false])]);
    if (note) patch.notes = [...(read(user, page, `lists/days/${date}`)?.notes || []), note].slice(-6);
    if (Object.keys(patch).length) save(user, page, `lists/days/${date}`, { date, ...patch });
    if (yes.length) out.push(`✅ Ticked${when}: ${yes.length > 6 ? `${yes.length} things` : yes.map(label).join(', ')}`);
    if (no.length) out.push(`⬜ Not done${when}: ${no.map(label).join(', ')}`);
    const kg = num(a.weight, 40, 250), waist = num(a.waist, 50, 200);
    if (kg || waist) { save(user, page, `lists/weights/${date}`, { date, ...(kg && { kg }), ...(waist && { waist }) }); out.push(`⚖️ Saved${when}: ${[kg && `${kg} kg`, waist && `waist ${waist} cm`].filter(Boolean).join(', ')}`); }
    if (note) out.push(`📝 Noted${when}`);
    return out.join('\n') || null;
  }
  if (a.type === 'stage' && Object.hasOwn(plan.stages, String(a.stage))) {
    const start = isDay(a.start) ? a.start : t;
    if (Math.abs(Date.parse(start) - Date.parse(t)) > 200 * DAY) return null;
    save(user, page, 'settings', { starts: { [a.stage]: start }, said: { [a.stage]: start <= t } });
    const name = plan.stages[a.stage].replace(/^./, (c) => c.toUpperCase());
    return start <= t ? `🏁 ${name}: started ${start === t ? 'today' : nice(start)}. Your plan and alerts follow this now.` : `📅 ${name}: moved to ${nice(start)}. I'll ask you again then.`;
  }
  if (a.type === 'habit') {
    if (a.remove) {
      const h = /^h\d+$/.test(a.remove) && set.habits?.[a.remove];
      if (!h || h.until) return null;
      save(user, page, 'settings', { habits: { [a.remove]: { until: t } } });
      return `🗑 Removed from your plan: ${h.title}`;
    }
    const title = clean(a.title, 60), live = Object.values(set.habits || {}).filter((h) => !h.until);
    if (!title || live.length >= 10 || live.some((h) => h.title.toLowerCase() === title.toLowerCase())) return null;
    const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(a.time || '') ? a.time : null;
    const days = Array.isArray(a.days) ? [...new Set(a.days.map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    const id = `h${1 + Math.max(0, ...Object.keys(set.habits || {}).map((k) => Number(k.slice(1)) || 0))}`;
    save(user, page, 'settings', { habits: { [id]: { title, time, from: t, ...(days.length && days.length < 7 ? { days } : {}) } } });
    return `➕ Added to your plan: ${title}${time ? ` at ${time}` : ''}`;
  }
  return null;
}

/** The evening question for this person: how the day went, plus a stage that should have begun or a missing weight. */
export function question(user) {
  const plan = planOf(user), t = today(), set = read(user, plan.page, 'settings') || {};
  const lines = ['How did today go? Tell me in your own words and I\'ll fill in your plan, for example: "did the morning walk, ate everything, missed the evening walk".'];
  const due = Object.keys(plan.stages).find((s) => !set.said?.[s] && startOf(plan, set, s) <= t);
  if (due) lines.push(`Have you started ${plan.stages[due]} yet? If not, tell me which day you will.`);
  const last = one("SELECT max(k) k FROM page_data WHERE user_id = ? AND page = ? AND k LIKE 'lists/weights/%'", user.id, plan.page)?.k?.slice(-10);
  if (!last || Date.parse(t) - Date.parse(last) >= 3 * DAY) lines.push('What did the scale say this morning?');
  return lines.join('\n');
}

export function install({ postMessage, botId, log }) {
  async function tick() {
    const now = ist().slice(11, 16), t = today();
    for (const c of all("SELECT c.id conv, u.* FROM convs c JOIN members m ON m.conv_id = c.id JOIN users u ON u.id = m.user_id WHERE c.kind = 'group' AND c.name LIKE 'Health & glow%' AND u.role != 'bot' AND u.active = 1")) {
      const plan = planOf(c);
      if (!plan || now < plan.ask || now > '22:30' || getKv(`plan_asked:${c.id}`) === t) continue;
      setKv(`plan_asked:${c.id}`, t);
      await postMessage(c.conv, botId(), { kind: 'text', text: question(c) }, { pushOnly: [c.id], pushAs: { title: '🌿 How did today go?', body: 'Tell me and I\'ll fill in your plan.' } });
    }
  }
  setInterval(() => tick().catch((e) => log('planlog', e.message)), 30e3);
  return { tick };
}
