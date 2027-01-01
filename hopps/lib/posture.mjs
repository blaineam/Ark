// The Security page: is each app safe right now, and when was that last really checked?
//
// Two sources, kept apart. GitHub says what its own scanners have open (lib/collectors/security.mjs reads
// it with your `gh` sign-in). A code audit says what a person or an agent found by reading: that is a JSON
// file YOU keep somewhere private (security.audit in the config; format in the README). Neither is in this repo,
// and with neither set up every app reads "unknown".
//
// A finding's fix moves through stages: applied (in the app's code or final build), tested (that build's tests passed),
// submitted (that build is with the store), released. The file says which version carries the fix ("ships"); whether that
// version is with the store, turned down or out is read from what Hopps already knows of the stores, every time the page
// is opened. A submitted fix no longer alarms. Rejected or pulled, it is open again by itself.
//
// The rule that matters: a check that never ran, can't run or is too old is unknown, never fine. Age is worked
// out when the page is read, so a page whose data stopped arriving goes grey by itself.
import { all, get } from './db.mjs';

export const CHECKS = {
  libs: { label: 'Libraries', days: 2, about: 'Known holes in the libraries the app uses' },
  code: { label: 'Code scan', days: 10, about: "GitHub's or Semgrep's scan of the app's own code" },
  secrets: { label: 'Leaked keys', days: 100, about: 'Passwords and keys left in the code or its history' },
  build: { label: 'Build setup', days: 100, about: 'Who could change what gets built and released' },
  audit: { label: 'Full audit', days: 100, about: 'The code read from end to end' },
  privacy: { label: 'Privacy promises', days: 100, about: "What leaves the device, against what the privacy page says" },
};
export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'];
export const STATES = {
  new: 'Not started', 'handed over': 'Handed over to be fixed, not started', 'being fixed': 'Being fixed now',
  'fix written': 'Fix written, not in the app yet', 'in the next release': 'Goes out with the next release', 'waits on you': 'Waits on you',
  applied: 'Applied', tested: 'Applied and tested',
  accepted: 'Left as it is, your decision', fixed: 'Fixed',
};
const CLOSED = new Set(['fixed', 'accepted']);
export const STAGES = ['open', 'applied', 'tested', 'submitted', 'released'];
export const STAGE_NAMES = { open: 'Not in the app yet', applied: 'Applied', tested: 'Tested', submitted: 'Fixed, waiting for review', released: 'Released' };
const at = (s) => STAGES.indexOf(s);
const RESULTS = new Set(['ok', 'found', 'none', 'na']);
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const ORDER = { red: 0, yellow: 1, unknown: 2, waiting: 3, green: 4 };
const DAY = 86400_000;

export const isRepo = (s) => REPO.test(String(s || '')) && !/\/\.{1,2}$/.test(s);
const text = (v, max = 400) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max));
// A bare date means that day everywhere: midnight UTC would read as the day before in the Americas.
const time = (v) => { const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T12:00Z` : v); return Number.isFinite(t) ? new Date(t).toISOString() : null; };
const list = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);

/** Reads the audit file. Throws on one that isn't an audit; anything odd inside it is dropped, never guessed. */
export function parseAudit(source) {
  let d;
  try { d = typeof source === 'string' ? JSON.parse(source) : source; } catch { throw new Error('the audit file is not valid JSON'); }
  if (!d || !Array.isArray(d.apps) || !Array.isArray(d.findings)) throw new Error('the audit file needs "apps" and "findings" lists');
  const owner = /^[A-Za-z0-9-]{1,39}$/.test(d.owner || '') ? d.owner : null;
  const full = (r) => { const s = String(r); return s.includes('/') ? s : owner ? `${owner}/${s}` : ''; };
  const apps = list(d.apps, 500).filter((a) => a?.id && a?.name).map((a) => ({
    id: text(a.id, 80), name: text(a.name, 80), aliases: list(a.aliases, 20).map((x) => text(x, 80)), group: a.group === 'app' ? 'app' : 'behind',
    repos: [...new Set(list(a.repos, 20).map(full).filter(isRepo))],
    worst: Array.isArray(a.worst) ? { id: text(a.worst[0], 80), text: text(a.worst[1]) } : null,
    checks: Object.fromEntries(Object.keys(CHECKS).filter((k) => RESULTS.has(a.checks?.[k]?.r)).map((k) => [k, { r: a.checks[k].r, at: time(a.checks[k].at), note: text(a.checks[k].note, 200) }])),
  }));
  const ids = new Set(apps.map((a) => a.id));
  const findings = list(d.findings, 5000).map((f) => ({
    id: text(f?.id, 80), apps: list(f?.apps, 50).map((x) => text(x, 80)).filter((x) => ids.has(x)), title: text(f?.title),
    // An unknown severity or state must not make a finding look harmless or finished.
    severity: SEVERITIES.includes(f?.severity) ? f.severity : 'high', state: Object.hasOwn(STATES, f?.state) ? f.state : 'new',
    note: text(f?.note), found: time(f?.found), fixedAt: time(f?.fixedAt), proof: text(f?.proof), before: f?.before === true,
    packages: list(f?.packages, 20).map((x) => text(x, 120)), short: text(f?.short, 160), waits: text(f?.waits, 200), check: Object.hasOwn(CHECKS, f?.covers) ? f.covers : null,
    // Which version of which app carries the fix. An entry without a version says the fix is in that app's code; only a version can be followed to a store.
    ships: list(f?.ships, 60).map((x) => ({ app: text(x?.app, 80), version: /^\d+(\.\d+)*$/.test(text(x?.version, 30)) ? text(x.version, 30) : null, build: x?.build == null ? null : text(x.build, 20),
      platform: PLATFORMS.has(x?.platform) ? x.platform : null, tested: x?.tested === true })).filter((x) => ids.has(x.app)),
  })).filter((f) => f.id && f.title && f.apps.length);
  return { apps, findings, last: time(d.audit?.last), next: time(d.audit?.next), updatedAt: time(d.updatedAt) };
}

const PLATFORMS = new Set(['IOS', 'MAC_OS', 'TV_OS', 'VISION_OS', 'ANDROID', 'WINDOWS', 'GITHUB']);
const LIVE = new Set(['READY_FOR_SALE', 'READY_FOR_DISTRIBUTION']);
const WITH_STORE = new Set(['WAITING_FOR_REVIEW', 'IN_REVIEW', 'PENDING_DEVELOPER_RELEASE', 'PENDING_APPLE_RELEASE', 'PROCESSING_FOR_APP_STORE', 'PROCESSING_FOR_DISTRIBUTION', 'ACCEPTED']);
const APPROVED = new Set(['PENDING_DEVELOPER_RELEASE', 'PENDING_APPLE_RELEASE', 'PROCESSING_FOR_APP_STORE', 'PROCESSING_FOR_DISTRIBUTION']);
const STORE_DAYS = 2;
const versionOrder = (a, b) => { const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };
/** Does this store version hold the fix? A later version does; the same version only from the named build on. No build known: no. */
const carries = (v, ship) => { const d = versionOrder(v.version, ship.version); return d > 0 || (d === 0 && (!ship.build || (v.build != null && versionOrder(v.build, ship.build) >= 0))); };

/** Where one shipped version stands. `store` = { readAt, versions: [{ platform, version, build, state }] } for the app. */
function shipStage(ship, store, now) {
  if (!ship.version) return { stage: ship.tested ? 'tested' : 'applied', say: '' };
  const own = ship.tested ? 'tested' : 'applied', name = `Version ${ship.version}${ship.build ? ` (${ship.build})` : ''}`;
  const all = store?.versions || [], platforms = ship.platform ? [ship.platform] : [...new Set(all.map((v) => v.platform))].filter((p) => !['ANDROID', 'WINDOWS', 'GITHUB'].includes(p));
  let worst = null;
  for (const p of platforms) {
    const mine = all.filter((v) => v.platform === p && /^\d+(\.\d+)*$/.test(v.version || '') && carries(v, ship)), is = (set) => mine.find((v) => set.has(v.state));
    const fresh = store?.readAt && now - Date.parse(store.readAt) < STORE_DAYS * DAY, held = is(WITH_STORE), no = mine.find((v) => /REJECTED|INVALID|UNRESOLVED/.test(v.state) && v.state !== 'DEVELOPER_REJECTED');
    const r = is(LIVE) ? { stage: 'released', say: `${name} is out.` }
      : held && fresh ? { stage: 'submitted', say: APPROVED.has(held.state) ? `${name} is approved and waits to be released.` : `${name} is with the store.` }
      : no ? { stage: own, say: `The store turned down version ${no.version}, so this is open again.`, rejected: true }
      : { stage: own, say: held ? `${name}: the store wasn't read lately.` : `${name} isn't with the store.` };
    if (!worst || at(r.stage) < at(worst.stage)) worst = r;
  }
  return worst || { stage: own, say: `${name} isn't with the store.` };
}

/** The stage of a finding in one app. Several versions carry it (iPhone and Android, say): the one furthest behind decides. */
export function stageOf(f, app, stores = {}, now = Date.now()) {
  if (f.state === 'fixed') return { stage: 'released', say: '' };
  const ships = (f.ships || []).filter((x) => x.app === app.id);
  // Entries for other apps only: this app doesn't have the fix yet.
  if (!ships.length) return { stage: f.ships?.length ? 'open' : f.state === 'tested' ? 'tested' : f.state === 'applied' || f.state === 'in the next release' ? 'applied' : 'open', say: '' };
  const store = [app.name, ...(app.aliases || [])].map((n) => stores[n.toLowerCase()]).find(Boolean);
  return ships.map((x) => shipStage(x, store, now)).reduce((a, b) => (at(b.stage) < at(a.stage) ? b : a));
}

/** What is left, finding by finding: no fix in the app yet, and fixed but that build's tests haven't passed. A finding in
 *  several apps stands where the one furthest behind stands. One that is with the store, tested or out is in neither. */
export function left({ audit, stores = {}, known = [], now = Date.now() }) {
  const gone = new Set(known.filter((k) => k.archived).map((k) => k.name.toLowerCase())), rows = { unfixed: [], untested: [], notes: 0 };
  for (const f of audit?.findings || []) {
    const apps = audit.apps.filter((a) => f.apps.includes(a.id) && !gone.has(a.name.toLowerCase()));
    if (!apps.length || f.state === 'accepted' || f.state === 'fixed') continue;
    const at1 = apps.map((a) => stageOf(f, a, stores, now)).reduce((a, b) => (at(b.stage) < at(a.stage) ? b : a));
    // An observation that waits for nothing isn't work.
    if (at1.stage === 'open' && f.severity === 'info' && !f.waits) { rows.notes++; continue; }
    const row = { id: f.id, apps: apps.map((a) => a.name), text: f.short || f.title, severity: f.severity, waits: at1.rejected ? at1.say : f.waits || (at1.stage === 'applied' ? "That build's full test run" : STATES[f.state]), state: f.state };
    if (at1.stage === 'open' || at1.rejected) rows.unfixed.push(row); else if (at1.stage === 'applied') rows.untested.push(row);
  }
  const order = (x, y) => SEVERITIES.indexOf(x.severity) - SEVERITIES.indexOf(y.severity) || x.apps[0].localeCompare(y.apps[0]);
  rows.unfixed.sort(order); rows.untested.sort(order);
  return rows;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** One app's checks, from GitHub where it can say and from the audit where it can't. The oldest repo decides. */
function checksOf(app, github) {
  const live = app.repos.map((r) => github?.repos?.[r]), out = {};
  for (const k of Object.keys(CHECKS)) {
    const audited = app.checks[k] || { r: 'none', at: null, note: '' };
    if (k !== 'libs' && k !== 'code' && k !== 'secrets') { out[k] = audited; continue; }
    const known = live.map((r) => r?.[k]);
    if (k === 'secrets') {
      const leaks = known.reduce((n, x) => n + (x?.r === 'found' ? x.n : 0), 0);
      // GitHub's alarm can turn this red at once. That it's quiet doesn't replace the search through the history.
      out[k] = leaks ? { r: 'found', at: known.find((x) => x?.r === 'found').at, note: `GitHub reports ${plural(leaks, 'leaked key')}` }
        : audited.r === 'none' && known.length && known.every((x) => x?.r === 'ok') ? { r: 'ok', at: known.map((x) => x.at).sort()[0], note: "GitHub's leak alarm is on and quiet" } : audited;
      continue;
    }
    if (audited.r === 'na' || !app.repos.length) { out[k] = audited.r === 'na' ? audited : { r: 'none', at: null, note: 'No GitHub repository known' }; continue; }
    const gap = known.findIndex((x) => !x || x.r === 'none');
    if (gap >= 0) { out[k] = { r: 'none', at: known[gap]?.at || null, note: known[gap]?.note || 'Not read from GitHub yet' }; continue; }
    const at = known.map((x) => x.at).sort()[0], open = known.reduce((n, x) => n + (x.n || 0), 0), failed = known.find((x) => x.failed);
    out[k] = failed ? { r: 'found', at, note: 'The last scan failed' } : open ? { r: 'found', at, note: plural(open, 'open alert') } : { r: 'ok', at, note: k === 'code' && known.every((x) => x.tool) ? `${[...new Set(known.map((x) => x.tool))].join(' and ')}, no open alerts` : 'No open alerts' };
  }
  return out;
}

/** What GitHub has open, as findings. Words from outside (package and rule names) stay short; the page escapes them. */
function alertsOf(app, github, covered) {
  const out = [];
  for (const r of app.repos) for (const a of github?.repos?.[r]?.alerts || []) {
    const id = `github:${r}:${a.kind}:${a.number}`;
    if (a.kind === 'secret') out.push({ id, severity: 'critical', state: 'waits on you', title: `GitHub found a leaked key in ${r}: ${a.name}.`, note: 'Change that key first, then take it out of the code.', found: a.at });
    else if (a.kind === 'library') {
      if (covered.has(a.name)) continue;
      // A fix exists: that is what makes an alert urgent. A tool used only while building can't be reached in the app.
      const severity = a.build ? (SEVERITIES.indexOf(a.severity) < 2 ? 'medium' : 'low') : !a.fixed && SEVERITIES.indexOf(a.severity) < 2 ? 'medium' : a.severity;
      out.push({ id, severity, state: 'new', title: `The library ${a.name} has a known hole, rated ${a.severity}${a.build ? ", in a tool used only to build the app" : ""}.`, note: a.fixed ? `Version ${a.fixed} fixes it.` : 'There is no fixed version yet.', found: a.at });
    } else out.push({ id, severity: a.severity, state: 'new', title: `The code scan reports: ${a.name}.`, note: '', found: a.at });
  }
  return out;
}

/** The whole page. `known` = Hopps' own apps [{ name, repo, icon, archived }], so a new app shows up unaudited. */
export function board({ audit = null, github = null, known = [], stores = {}, now = Date.now() } = {}) {
  const apps = (audit?.apps || []).map((a) => ({ ...a }));
  const same = (a, k) => [a.name, ...a.aliases].some((n) => n.toLowerCase() === k.name.toLowerCase()) || (k.repo && a.repos.some((r) => r.toLowerCase() === k.repo.toLowerCase()));
  for (const k of known) {
    const hit = apps.find((a) => same(a, k));
    if (hit) { hit.icon ||= k.icon || null; hit.link ||= k.name; if (hit.name.toLowerCase() === k.name.toLowerCase()) hit.archived = Boolean(k.archived); continue; }
    apps.push({ id: `app:${k.name}`, name: k.name, aliases: [], group: 'app', repos: isRepo(k.repo) ? [k.repo] : [], worst: null, checks: {}, icon: k.icon || null, link: k.name, archived: Boolean(k.archived) });
  }
  const rank = (f) => SEVERITIES.indexOf(f.severity);
  const rows = apps.map((a) => {
    const audited = (audit?.findings || []).filter((f) => f.apps.includes(a.id)).map((f) => { const s = stageOf(f, a, stores, now); return { ...f, stage: s.stage, say: s.say }; });
    const mine = audited.filter((f) => f.state !== 'accepted' && f.stage !== 'released'), sent = mine.filter((f) => f.stage === 'submitted');
    const covered = new Set(audited.filter((f) => f.stage !== 'released').flatMap((f) => f.packages)), held = new Set(sent.flatMap((f) => f.packages));
    const slim = ({ apps: _, packages: __, ships: ___, check: ____, short: _____, ...f }) => f, worstFirst = (x, y) => rank(x) - rank(y);
    const open = [...mine.filter((f) => f.stage !== 'submitted').map(slim), ...alertsOf(a, github, covered).map((f) => ({ ...f, stage: 'open', say: '' }))].sort(worstFirst);
    const waiting = sent.map(slim).sort(worstFirst);
    // What a check found stops counting once everything behind it is with the store.
    const alerts = a.repos.flatMap((r) => github?.repos?.[r]?.alerts || []).filter((x) => x.kind === 'library');
    const settled = (k) => (k === 'libs' ? alerts.length > 0 && alerts.every((x) => held.has(x.name)) : ((l) => l.length > 0 && !l.some((f) => f.stage !== 'submitted' && f.stage !== 'released') && l.some((f) => f.stage === 'submitted'))(audited.filter((f) => f.check === k && f.state !== 'accepted')));
    const checks = Object.fromEntries(Object.entries(checksOf(a, github)).map(([k, x]) => {
      const c = x.r === 'found' && settled(k) ? { ...x, r: 'waiting', note: 'Fixed, waiting for review' } : x, ran = c.r === 'ok' || c.r === 'found' || c.r === 'waiting';
      return [k, { ...c, stale: ran && (!c.at || now - Date.parse(c.at) > CHECKS[k].days * DAY || Date.parse(c.at) - now > DAY) }];
    }));
    const live = open.filter((f) => !f.before), results = Object.values(checks);
    const status = live.some((f) => rank(f) < 2) ? 'red' : live.some((f) => f.severity === 'medium') || results.some((c) => c.r === 'found') ? 'yellow'
      : results.some((c) => c.r === 'none' || c.stale) ? 'unknown' : waiting.some((f) => rank(f) < 3) || results.some((c) => c.r === 'waiting') ? 'waiting' : 'green';
    const top = live.find((f) => f.id === a.worst?.id && rank(f) === rank(live[0])) || live.find((f) => rank(f) < 3) || null;
    const done = audited.filter((f) => f.stage === 'released');
    const fixed = done.sort((x, y) => String(y.fixedAt || '').localeCompare(String(x.fixedAt || ''))).slice(0, 5).map((f) => ({ title: f.title, at: f.fixedAt, proof: f.proof || f.say }));
    const stages = Object.fromEntries(STAGES.map((k) => [k, k === 'released' ? done.length : [...open, ...waiting].filter((f) => f.stage === k).length]));
    return { id: a.id, name: a.name, group: a.group, icon: a.icon || null, link: a.link || null, archived: Boolean(a.archived), status, checks,
      worst: top ? { text: top.id === a.worst?.id ? a.worst.text : top.title, state: top.state, note: top.note, stage: top.stage, say: top.say } : null, open, waiting, fixed, stages };
  }).sort((x, y) => ORDER[x.status] - ORDER[y.status] || (x.open.length ? rank(x.open[0]) : 9) - (y.open.length ? rank(y.open[0]) : 9) || x.name.localeCompare(y.name));
  return { apps: rows, counts: Object.fromEntries(Object.keys(ORDER).map((s) => [s, rows.filter((a) => a.group === 'app' && !a.archived && a.status === s).length])),
    stages: Object.fromEntries(STAGES.map((k) => [k, rows.filter((a) => !a.archived).reduce((n, a) => n + a.stages[k], 0)])),
    audit: audit ? { last: audit.last, next: audit.next, updatedAt: audit.updatedAt } : null, githubAt: github?.at || null };
}

const snap = (key) => { try { return JSON.parse(get("SELECT json FROM snapshots WHERE source = 'security' AND app = '_board' AND key = ?", key)?.json || 'null'); } catch { return null; } };
/** What Hopps knows of each app's versions in the stores, by lower-case app name. The App Review monitor reads a state
 *  every 15 minutes and the App Store collector the build numbers, so the newer state wins and the build stays. */
export function storesNow() {
  const out = {}, mine = (app) => (out[String(app).toLowerCase()] ||= { readAt: null, versions: [] });
  for (const r of all("SELECT app, json, updated FROM snapshots WHERE source = 'asc' AND key = 'versions'")) {
    let j; try { j = JSON.parse(r.json); } catch { continue; }
    const m = mine(r.app); m.readAt = r.updated;
    for (const [platform, l] of Object.entries(j.platforms || {})) for (const v of l) m.versions.push({ platform, version: v.version, build: v.buildNumber, state: v.state, at: r.updated });
  }
  for (const c of all("SELECT app, store, platform, version, state, outcome, updated FROM review_cycles WHERE version IS NOT NULL AND state <> 'SUPERSEDED' ORDER BY updated")) {
    const m = mine(c.app);
    if (c.store === 'appstore') { const v = m.versions.find((x) => x.platform === c.platform && x.version === c.version); if (v && String(c.updated) > String(v.at)) v.state = c.state; continue; }
    const platform = c.store === 'play' ? 'ANDROID' : 'WINDOWS', state = c.outcome === 'pending' ? 'IN_REVIEW' : c.outcome === 'rejected' ? 'REJECTED' : c.outcome === 'approved' ? (/live|published/i.test(c.state) ? 'READY_FOR_SALE' : 'PENDING_APPLE_RELEASE') : 'DEVELOPER_REJECTED';
    m.versions = m.versions.filter((x) => !(x.platform === platform && x.version === c.version)); m.versions.push({ platform, version: c.version, build: null, state });
    m.readAt ||= get("SELECT last_ok t FROM runs WHERE source = 'review'")?.t || null;
  }
  return out;
}

/** The page from what this node has stored. */
export function current(known = [], now = Date.now()) {
  let audit = null;
  try { const s = snap('audit'); audit = s ? parseAudit(s.file) : null; } catch { /* a file that no longer reads counts as none */ }
  const github = snap('github'), repos = new Map((github?.remotes || []).map((r) => [r.app, r.repo]));
  const stores = storesNow();
  // A release on GitHub: the collector looked its tag up.
  for (const a of audit?.apps || []) for (const r of a.repos) for (const v of snap('releases')?.[r] || []) { const m = (stores[a.name.toLowerCase()] ||= { readAt: null, versions: [] }); m.versions.push({ platform: 'GITHUB', version: v, build: null, state: 'READY_FOR_SALE' }); }
  return { ...board({ audit, github, stores, known: known.map((k) => ({ ...k, repo: repos.get(k.name) || null })), now }), left: left({ audit, stores, known, now }), auditReadAt: snap('audit')?.readAt || null, problem: github?.problem || null };
}
