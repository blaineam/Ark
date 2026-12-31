// 📈 The sales loop: find where the most buyers are lost, change one thing, measure it, keep it or put it back.
//
// It reads what the stores already report (the facts table) and adds no tracking anywhere. It never changes a
// store or an app by itself: it says what to do next (work()), and whoever ships releases does that. What it
// decides on its own is the reading of a result, at a date fixed before the test started.
//
//   seen → downloaded   (step "store")  people who came across the app on the App Store vs first downloads
//   downloaded → paid   (step "pay")    first downloads vs first payments (one-time purchases, new subscriptions)
//
// Off until you turn it on (growth.enabled). Off, it still measures and ranks.
import { all, get, exec, now, day } from './db.mjs';
import { dispersion, shrink, weeksNeeded, detectableLift, compare, verdict, MIN_SUCCESSES, MAX_WEEKS } from './growth-stats.mjs';

// Who decides. auto: runs alone. look: the owner sees it once before it is public. owner: never a test here.
export const LEVERS = {
  'plans-timing': 'auto',     // when the plans screen first shows
  'plans-order': 'auto',      // which existing plan stands first
  'picture-order': 'auto',    // the order of store pictures that are already public
  'store-pictures': 'look',
  'store-text': 'look',
  campaign: 'look',
  price: 'owner', plan: 'owner', 'free-limit': 'owner', discount: 'owner', 'ad-spend': 'owner',
};
export const METHODS = ['before-after', 'page-test']; // page-test = Apple's product page optimization
export const STEPS = {
  store: { label: 'seen → downloaded', settleDays: 1 },
  pay: { label: 'downloaded → paid', settleDays: 7 }, // people decide some days after the download
};
export const LAG_DAYS = 3;   // Apple calls the store report complete after three days
const WORTH_TESTING = 0.5;   // a test that could only show a bigger rise than this is not worth the weeks
const AT_ONCE = 3;           // the other apps are the comparison, so most of them stay untouched
const LIVE = new Set(['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION']);
const DAY = 864e5;
export const addDays = (d, n) => day(Date.parse(`${d}T00:00:00Z`) + n * DAY);
const bad = (m, status = 400) => Object.assign(new Error(m), { status });

// ---- reading ------------------------------------------------------------------------------------
const daily = (sql, ...p) => new Map(all(sql, ...p).map((r) => [r.date, r.v]));
// One app at a time, so name the per-app index: without table statistics SQLite picks facts_dim,
// which reads every app's rows and held the whole daemon for more than a minute.
const fact = (app, source, metric, from, to, dim = '', dvals = ['']) =>
  daily(`SELECT date, sum(value) v FROM facts INDEXED BY facts_part WHERE app = ? AND source = ? AND metric = ? AND dim = ? AND lower(dval) IN (${dvals.map(() => '?').join(',')}) AND date >= ? AND date <= ? GROUP BY date`,
    app, source, metric, dim, ...dvals.map((x) => x.toLowerCase()), from, to);
const plus = (...maps) => { const out = new Map(); for (const m of maps) for (const [d, v] of m) out.set(d, (out.get(d) || 0) + v); return out; };
const sum = (m) => [...m.values()].reduce((t, v) => t + v, 0);

// The people at each step, per day. Someone sent by a website or another app opens the page without an
// impression first, so those page views count as visitors too.
export function daysOf(app, step, from, to) {
  const analytics = fact(app, 'asc-analytics', 'store_downloads', from, to, 'download_type', ['First-time Download']);
  const downloads = analytics.size ? analytics : fact(app, 'asc-sales', 'downloads', from, to);
  let n, s;
  if (step === 'store') {
    n = plus(fact(app, 'asc-analytics', 'impression_unique', from, to), fact(app, 'asc-analytics', 'page_view_unique', from, to, 'source', ['Web referrer', 'App referrer']));
    s = downloads;
  } else {
    n = downloads;
    s = plus(fact(app, 'asc-sales', 'iap_units', from, to), fact(app, 'asc-subs', 'subev_subscribe', from, to), fact(app, 'asc-subs', 'subev_convert', from, to));
  }
  return [...new Set([...n.keys(), ...s.keys()])].sort().map((date) => ({ date, n: n.get(date) || 0, s: s.get(date) || 0 }));
}
const pool = (days) => days.reduce((t, d) => ({ n: t.n + d.n, s: t.s + d.s }), { n: 0, s: 0 });

const listing = (app) => JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'appstore' AND app = ? AND key = 'listing'`, app)?.json || 'null');
const paidApp = (app) => (listing(app)?.price || 0) > 0;

// Where every app stands: `days` whole days ending when Apple's numbers are complete.
export function baseline(apps, { today = day(), days = 90 } = {}) {
  const to = addDays(today, -LAG_DAYS), from = addDays(to, -(days - 1));
  const rows = apps.map((a) => {
    const app = a.name, store = pool(daysOf(app, 'store', from, to)), pay = pool(daysOf(app, 'pay', from, to));
    const L = listing(app);
    const last = (source, metric) => get(`SELECT value v FROM facts INDEXED BY facts_part WHERE source = ? AND app = ? AND metric = ? AND dim = '' AND dval = '' AND date <= ? ORDER BY date DESC LIMIT 1`, source, app, metric, today)?.v ?? null;
    return {
      app, price: L?.price ?? null, version: L?.version ?? null,
      seen: store.n, pageViews: sum(fact(app, 'asc-analytics', 'page_view_unique', from, to)), downloads: pay.n || store.s,
      purchases: paidApp(app) ? null : pay.s, trials: sum(fact(app, 'asc-subs', 'subev_trial_start', from, to)),
      proceeds: sum(fact(app, 'asc-sales', 'proceeds_usd', from, to)), mrr: last('asc-subs', 'mrr_usd') || 0,
      rating: L?.ratingAvg ?? null, ratings: L?.ratingCount ?? 0,
      storeRate: store.n ? store.s / store.n : null, payRate: !paidApp(app) && pay.n ? pay.s / pay.n : null,
      measured: store.n > 0,
    };
  });
  return { asOf: today, from, to, days, apps: rows.sort((x, y) => y.proceeds - x.proceeds || y.downloads - x.downloads) };
}

// ---- choosing -----------------------------------------------------------------------------------
// The gap to what the other apps manage at the same step, in money a month, and whether this app has the
// traffic to prove a fix. A step nobody can measure is a reach problem: more visitors first.
export function rank(apps, opts = {}) {
  const b = baseline(apps, opts), months = b.days / 30.4375, out = [];
  const revenue = b.apps.reduce((t, x) => t + x.proceeds, 0), downloads = b.apps.reduce((t, x) => t + x.downloads, 0);
  const perDownload = downloads ? revenue / downloads : 0;
  // Every app is compared with every other one: read each app's days once, not once per comparison.
  const read = new Map();
  const daysIn = (app, step) => { const k = `${step} ${app}`; if (!read.has(k)) read.set(k, daysOf(app, step, b.from, b.to)); return read.get(k); };
  for (const row of b.apps) for (const step of Object.keys(STEPS)) {
    if (step === 'pay' && paidApp(row.app)) continue;
    const days = daysIn(row.app, step), me = pool(days);
    if (!me.n) continue;
    const others = b.apps.filter((x) => x.app !== row.app && !(step === 'pay' && paidApp(x.app))).map((x) => pool(daysIn(x.app, step))).reduce((t, x) => ({ n: t.n + x.n, s: t.s + x.s }), { n: 0, s: 0 });
    const peers = others.n ? others.s / others.n : me.s / me.n;
    const rate = Math.min(0.95, shrink(me.s, me.n, peers)), phi = dispersion(days), visitorsPerDay = me.n / b.days;
    const lift = Math.min(0.6, Math.max(0.1, peers / rate - 1)); // what is worth hoping for: 10% to 60%
    const worth = Math.max(row.proceeds, row.downloads * perDownload * 0.25) / months; // an app that sells nothing yet still has some value
    const weeks = weeksNeeded({ rate, lift, visitorsPerDay, phi });
    out.push({ app: row.app, step, visitors: me.n, successes: me.s, rate, peers, lift, monthlyGain: worth * lift, weeks, phi, testable: weeks <= MAX_WEEKS, detectable: detectableLift({ rate, visitorsPerDay, phi }) });
  }
  return out.sort((x, y) => Number(y.testable) - Number(x.testable) || y.monthlyGain - x.monthlyGain);
}

// ---- the tests ----------------------------------------------------------------------------------
const J = (s) => JSON.parse(s || 'null');
const row = (r) => (r ? { ...r, design: J(r.design), result: J(r.result), who: LEVERS[r.lever] } : null);
export const tests = (where = '1', ...p) => all(`SELECT * FROM growth_tests WHERE ${where} ORDER BY created DESC`, ...p).map(row);
export const test = (id) => row(get('SELECT * FROM growth_tests WHERE id = ?', id));
function set(id, fields) {
  const k = Object.keys(fields);
  exec(`UPDATE growth_tests SET ${k.map((x) => `${x} = ?`).join(', ')}, updated = ? WHERE id = ?`, ...k.map((x) => (fields[x] && typeof fields[x] === 'object' ? JSON.stringify(fields[x]) : fields[x])), now(), id);
  return test(id);
}
const need = (id) => test(id) || (() => { throw bad(`no test ${id}`, 404); })();

export function propose({ app, step, lever, method = 'before-after', idea, original = null, version = null }, apps, { today = day() } = {}) {
  if (!apps.some((a) => a.name === app)) throw bad(`unknown app ${app}`);
  if (!STEPS[step]) throw bad(`step is ${Object.keys(STEPS).join(' or ')}`);
  if (!LEVERS[lever]) throw bad(`lever is one of ${Object.keys(LEVERS).join(', ')}`);
  if (LEVERS[lever] === 'owner') throw bad(`${lever} is the owner's decision, never a test the loop starts`);
  if (!METHODS.includes(method)) throw bad(`method is ${METHODS.join(' or ')}`);
  if (method === 'page-test' && !['store-pictures', 'picture-order'].includes(lever)) throw bad("Apple's page test takes pictures, previews and icons only");
  if (!idea?.trim()) throw bad('say in one line what changes');
  if (get(`SELECT 1 FROM growth_tests WHERE app = ? AND state IN ('proposed', 'ready', 'running')`, app)) throw bad(`${app} already has a test: one change at a time`);
  const to = addDays(today, -LAG_DAYS), from = addDays(to, -89);
  const days = daysOf(app, step, from, to), me = pool(days), phi = dispersion(days);
  const rate = me.n ? me.s / me.n : 0, visitorsPerDay = me.n / 90, share = method === 'page-test' ? 0.5 : 1;
  const detectable = detectableLift({ rate, visitorsPerDay, phi, share });
  const design = { rate, visitorsPerDay, phi, detectable, weeks: detectable == null ? null : weeksNeeded({ rate, lift: detectable, visitorsPerDay, phi, share }) };
  const n = get('SELECT count(*) n FROM growth_tests WHERE app = ?', app).n + 1;
  const id = `${app.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${n}`;
  exec(`INSERT INTO growth_tests (id, app, step, lever, method, idea, original, version, design, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, app, step, lever, method, idea.trim(), original, version, JSON.stringify(design), now(), now());
  return test(id);
}

// The owner has seen what the public will see. Only the dashboard and the command line call this.
export function seen(id) { const t = need(id); return t.state === 'proposed' ? set(id, { seen_at: now() }) : t; }
export function drop(id, why = '') { const t = need(id); if (!['proposed', 'ready'].includes(t.state)) throw bad('only a test that has not started can be dropped'); return set(id, { state: 'dropped', learned: why || null }); }

// Why a test can't start yet, or null.
export function blocked(t, { cfg, today = day() }) {
  if (!cfg.growth?.enabled) return 'the sales loop is off';
  if (cfg.growth.hold) return `on hold: ${cfg.growth.hold}`;
  if (LEVERS[t.lever] === 'look' && !t.seen_at) return 'the owner has not seen it yet';
  if (!(t.design?.detectable <= WORTH_TESTING)) return `too few visitors: ${t.design?.detectable ? `only a rise of ${pc(t.design.detectable)} would show` : 'even a doubling would not show'} in ${MAX_WEEKS} weeks`;
  if (tests(`state = 'running'`).length >= AT_ONCE) return `${AT_ONCE} tests are already running`;
  const price = priceChange(t.app, addDays(today, -t.design.weeks * 7), today);
  if (price && t.method === 'before-after') return `its price changed on ${price}, so the weeks before can't be compared yet`;
  if (get(`SELECT 1 FROM review_cycles WHERE app = ? AND outcome = 'pending'`, t.app) && !t.version) return 'the app is with App Review';
  return null;
}

function priceChange(app, from, to) {
  const p = all(`SELECT date, value v FROM facts WHERE source = 'appstore' AND app = ? AND metric = 'price' AND dim = '' AND date >= ? AND date <= ? ORDER BY date`, app, from, to);
  for (let i = 1; i < p.length; i++) if (p[i].v !== p[i - 1].v) return p[i].date;
  return null;
}
const releases = (app, from, to) => all(`SELECT DISTINCT version, substr(resolved_at, 1, 10) date FROM review_cycles WHERE app = ? AND outcome = 'approved' AND substr(resolved_at, 1, 10) BETWEEN ? AND ?`, app, from, to);
const isLive = (app, version) => Object.values(J(get(`SELECT json FROM snapshots WHERE source = 'asc' AND app = ? AND key = 'versions'`, app)?.json)?.platforms || {}).some((l) => l.some((v) => v.version === version && LIVE.has(v.state)));

// The clock starts when the change is really public, and the end is fixed right then.
export function begin(id, { today = day() } = {}) {
  const t = need(id);
  const started = addDays(today, 1 + (t.method === 'page-test' ? 0 : STEPS[t.step].settleDays));
  return set(id, { state: 'running', started, ends: addDays(started, t.design.weeks * 7 - 1) });
}

export function measure(t, apps, { today = day() } = {}) {
  const complete = addDays(today, -LAG_DAYS), end = t.ends < complete ? t.ends : complete;
  if (end < t.started) return null;
  const len = Math.round((Date.parse(end) - Date.parse(t.started)) / DAY) + 1;
  // Whole weeks right before the change, so weekends weigh the same on both sides.
  const span = Math.max(7, Math.ceil(len / 7) * 7), changed = addDays(t.started, -(1 + STEPS[t.step].settleDays));
  const b0 = addDays(changed, -span), b1 = addDays(changed, -1);
  const quiet = apps.filter((a) => a.name !== t.app && !a.archived && !(t.step === 'pay' && paidApp(a.name))
    && !releases(a.name, b0, end).length && !priceChange(a.name, b0, end)
    && !get(`SELECT 1 FROM growth_tests WHERE app = ? AND started IS NOT NULL AND started <= ? AND coalesce(decided, ends) >= ?`, a.name, end, b0));
  const joined = (from, to) => { const by = new Map(); for (const a of quiet) for (const d of daysOf(a.name, t.step, from, to)) { const x = by.get(d.date) || { n: 0, s: 0 }; x.n += d.n; x.s += d.s; by.set(d.date, x); } return [...by.values()]; };
  const own = (step) => [daysOf(t.app, step, b0, b1), daysOf(t.app, step, t.started, end)];
  const [before, after] = own(t.step), cb = joined(b0, b1), ca = joined(t.started, end);
  let phi = Math.max(dispersion(before), dispersion(after), t.design?.phi || 1);
  const cBefore = pool(cb), cAfter = pool(ca);
  // Nothing to compare with: a season or a news story could be the cause, so ask for twice the evidence.
  const controlled = cBefore.s >= MIN_SUCCESSES && cAfter.s >= MIN_SUCCESSES;
  if (!controlled) phi *= 2;
  const c = compare({ before: pool(before), after: pool(after), controlBefore: cBefore, controlAfter: cAfter, phi, controlPhi: Math.max(dispersion(cb), dispersion(ca)) });
  const others = releases(t.app, b0, end).filter((r) => r.version !== t.version);
  return { ...c, from: b0, to: end, people: { before: pool(before), after: pool(after) }, comparedWith: quiet.length, alsoReleased: others, price: priceChange(t.app, b0, end) };
}

// Unhappy people end a test at once, whatever the sales say.
function guard(t, today) {
  const low = get(`SELECT count(*) n FROM reviews WHERE app = ? AND rating <= 2 AND substr(created, 1, 10) BETWEEN ? AND ?`, t.app, t.started, today).n;
  return low >= 3 ? { stop: true, why: `${low} one- or two-star reviews since it started` } : null;
}

const pc = (x) => `${x >= 0 ? '+' : ''}${Math.round(x * 100)}%`;
function lesson(t, m, v) {
  if (v.verdict === 'void') return `No result: ${v.why}.`;
  if (!m?.enough) return `Proves nothing: ${v.why}.`;
  const range = `${pc(m.lift)} (probably between ${pc(m.interval90[0])} and ${pc(m.interval90[1])})`;
  const notes = [m.controlled ? null : 'no quiet app to compare with', m.alsoReleased?.length ? `other versions came out in these weeks: ${m.alsoReleased.map((x) => x.version).join(', ')}` : null].filter(Boolean);
  return `${{ keep: 'Kept', put_back: 'Put back', no_proof: 'Proves nothing, put back', stop: 'Stopped' }[v.verdict]}: ${range}, ${v.why}${notes.length ? `; ${notes.join('; ')}` : ''}.`;
}
const STATE = { keep: 'kept', put_back: 'put_back', no_proof: 'no_proof', stop: 'stopped', void: 'void' };

// One pass: arm what may start, start the clock on what went live, read what is running.
export function tick(cfg, apps, { today = day() } = {}) {
  const did = [];
  for (const t of tests(`state = 'proposed'`)) if (!blocked(t, { cfg, today })) { set(t.id, { state: 'ready' }); did.push(`${t.id}: ready to build`); }
  if (cfg.growth?.enabled && !cfg.growth.hold) for (const t of tests(`state = 'ready' AND method = 'before-after' AND version IS NOT NULL`)) if (isLive(t.app, t.version)) { const r = begin(t.id, { today }); did.push(`${t.id}: running until ${r.ends}`); }
  for (const t of tests(`state = 'running'`)) {
    const stop = guard(t, today);
    if (t.method === 'page-test' && !stop) continue; // Apple measures it; see record()
    const m = measure(t, apps, { today });
    if (!m && !stop) continue;
    const ended = today >= addDays(t.ends, LAG_DAYS);
    const v = m?.price ? { verdict: 'void', why: `the price changed on ${m.price}` } : verdict(m || { enough: false }, { ended, guard: stop });
    set(t.id, { result: { ...m, ...v, read: today } });
    if (v.verdict === 'running') continue;
    const learned = lesson(t, m, v);
    set(t.id, { state: STATE[v.verdict], decided: today, learned });
    did.push(`${t.id}: ${learned}`);
  }
  return did;
}

// Apple shows a page test's result only on its own Analytics page, so someone reads it there and types it in.
export function record(id, { outcome, lift = null, confidence = null }, { today = day() } = {}) {
  const t = need(id);
  if (t.state !== 'running') throw bad('that test is not running');
  const v = { better: 'keep', worse: 'put_back', inconclusive: 'no_proof' }[outcome];
  if (!v) throw bad('outcome is better, worse or inconclusive');
  if (v !== 'no_proof' && !(confidence >= 90)) throw bad('Apple calls a result at 90% confidence; below that it is inconclusive');
  const learned = `${{ keep: 'Kept', put_back: 'Put back', no_proof: 'Proves nothing, put back' }[v]}: Apple's page test says ${outcome}${lift != null ? ` (${pc(lift / 100)})` : ''}${confidence != null ? ` at ${confidence}% confidence` : ''}.`;
  return set(id, { state: STATE[v], decided: today, learned, result: { verdict: v, outcome, lift, confidence, read: today } });
}
export function restored(id) { need(id); return set(id, { restored_at: now() }); }
export function ride(id, version) { need(id); return set(id, { version }); }

// What someone has to do now, for the release pipeline. Nothing here is done by Hopps.
export function work(cfg, { today = day() } = {}) {
  const w = [];
  for (const t of tests(`state = 'ready'`).reverse()) if (!t.version || t.method === 'page-test') w.push({ do: 'build', id: t.id, app: t.app, change: t.idea, lever: t.lever, how: t.method === 'page-test' ? "Apple's page test, half the visitors" : 'in the next release, then `hopps growth version`' });
  for (const t of tests(`state IN ('put_back', 'no_proof', 'stopped', 'void') AND restored_at IS NULL`).reverse()) if (t.method !== 'page-test') w.push({ do: 'put back', id: t.id, app: t.app, change: t.original || `undo: ${t.idea}` });
  for (const t of tests(`state = 'kept' AND method = 'page-test' AND restored_at IS NULL`)) w.push({ do: 'apply', id: t.id, app: t.app, change: t.idea });
  for (const t of tests(`state = 'running' AND method = 'page-test' AND ends <= ?`, today)) w.push({ do: 'read', id: t.id, app: t.app, change: "read the result on Apple's page and type it in with `hopps growth result`" });
  for (const t of tests(`state = 'proposed'`)) if (LEVERS[t.lever] === 'look' && !t.seen_at) w.push({ do: 'show', id: t.id, app: t.app, change: t.idea });
  return w;
}

// ---- the report ---------------------------------------------------------------------------------
const $ = (x) => `$${(x || 0).toFixed(2)}`, N = (x) => Math.round(x || 0).toLocaleString('en-US'), P = (x) => (x == null ? '–' : `${(100 * x).toFixed(1)}%`);
export function markdown(cfg, apps, { today = day() } = {}) {
  const b = baseline(apps, { today }), r = rank(apps, { today });
  const line = (t) => `- **${t.app}** (${t.id}, ${STEPS[t.step].label}): ${t.idea}${t.learned ? ` ${t.learned}` : ''}`;
  const block = (title, list, empty) => `## ${title}\n\n${list.length ? list.map(line).join('\n') : empty}\n`;
  return [`# Sales loop, ${today}`, `Private: holds sales figures. ${cfg.growth?.enabled ? (cfg.growth.hold ? `On hold: ${cfg.growth.hold}.` : 'Running.') : 'Off: it measures and starts nothing.'}`,
    `## Where every app stands\n\n${b.from} to ${b.to}, ${b.days} days. Proceeds after Apple's share.\n`,
    '| App | Proceeds | Monthly recurring | Seen by | Downloads | Seen → downloaded | Purchases | Downloaded → paid | Ratings |\n|---|--:|--:|--:|--:|--:|--:|--:|--:|',
    ...[b.apps.map((x) => `| ${x.app}${x.price ? ` ($${x.price})` : ''} | ${$(x.proceeds)} | ${$(x.mrr)} | ${x.measured ? N(x.seen) : 'no report'} | ${N(x.downloads)} | ${P(x.storeRate)} | ${x.purchases == null ? 'paid app' : N(x.purchases)} | ${P(x.payRate)} | ${x.ratings ? `${x.rating.toFixed(1)} from ${x.ratings}` : 'none'} |`).join('\n')],
    `\n## Where the most money is lost\n\n${r.slice(0, 8).map((x) => `- **${x.app}**, ${STEPS[x.step].label}: ${P(x.rate)} against ${P(x.peers)} elsewhere. ${x.testable ? `A test needs ${x.weeks} weeks.` : x.detectable ? `Only a rise of ${pc(x.detectable)} or more would show in ${MAX_WEEKS} weeks.` : 'Too few visitors for any test: it needs more people first.'}`).join('\n') || 'Nothing measured yet.'}\n`,
    block('Running', tests(`state = 'running'`), 'Nothing.'),
    block('Waiting', tests(`state IN ('proposed', 'ready')`), 'Nothing.'),
    block('Tried and learned', tests(`state IN ('kept', 'put_back', 'no_proof', 'stopped', 'void')`), 'Nothing yet.')].join('\n');
}
export async function writeReport(cfg, apps, opts = {}) {
  const { reportsDir } = await import('./report.mjs');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = join(reportsDir(cfg), 'Growth'), file = join(dir, `Sales loop ${opts.today || day()}.md`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(file, markdown(cfg, apps, opts), { mode: 0o600 });
  return file;
}
