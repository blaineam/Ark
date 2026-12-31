// The Security page: is each app safe right now, and when was that last really checked?
//
// Two sources, kept apart. GitHub says what its own scanners have open (lib/collectors/security.mjs reads
// it with your `gh` sign-in). A code audit says what a person or an agent found by reading: that is a JSON
// file YOU keep somewhere private (security.audit in the config; format in the README). Neither is in this repo,
// and with neither set up every app reads "unknown".
//
// The rule that matters: a check that never ran, can't run or is too old is unknown, never fine. Age is worked
// out when the page is read, so a page whose data stopped arriving goes grey by itself.
import { get } from './db.mjs';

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
  'fix written': 'Fix written, not released yet', 'in the next release': 'Goes out with the next release', 'waits on you': 'Waits on you',
  accepted: 'Left as it is, your decision', fixed: 'Fixed',
};
const CLOSED = new Set(['fixed', 'accepted']);
const RESULTS = new Set(['ok', 'found', 'none', 'na']);
const REPO = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/;
const ORDER = { red: 0, yellow: 1, unknown: 2, green: 3 };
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
    packages: list(f?.packages, 20).map((x) => text(x, 120)),
  })).filter((f) => f.id && f.title && f.apps.length);
  return { apps, findings, last: time(d.audit?.last), next: time(d.audit?.next), updatedAt: time(d.updatedAt) };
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
export function board({ audit = null, github = null, known = [], now = Date.now() } = {}) {
  const apps = (audit?.apps || []).map((a) => ({ ...a }));
  const same = (a, k) => [a.name, ...a.aliases].some((n) => n.toLowerCase() === k.name.toLowerCase()) || (k.repo && a.repos.some((r) => r.toLowerCase() === k.repo.toLowerCase()));
  for (const k of known) {
    const hit = apps.find((a) => same(a, k));
    if (hit) { hit.icon ||= k.icon || null; hit.link ||= k.name; if (hit.name.toLowerCase() === k.name.toLowerCase()) hit.archived = Boolean(k.archived); continue; }
    apps.push({ id: `app:${k.name}`, name: k.name, aliases: [], group: 'app', repos: isRepo(k.repo) ? [k.repo] : [], worst: null, checks: {}, icon: k.icon || null, link: k.name, archived: Boolean(k.archived) });
  }
  const rank = (f) => SEVERITIES.indexOf(f.severity);
  const rows = apps.map((a) => {
    const audited = (audit?.findings || []).filter((f) => f.apps.includes(a.id));
    const covered = new Set(audited.filter((f) => !CLOSED.has(f.state) || f.state === 'accepted').flatMap((f) => f.packages));
    const open = [...audited.filter((f) => !CLOSED.has(f.state)), ...alertsOf(a, github, covered)].map(({ apps: _, packages: __, ...f }) => f).sort((x, y) => rank(x) - rank(y));
    const checks = Object.fromEntries(Object.entries(checksOf(a, github)).map(([k, c]) => {
      const ran = c.r === 'ok' || c.r === 'found';
      return [k, { ...c, stale: ran && (!c.at || now - Date.parse(c.at) > CHECKS[k].days * DAY || Date.parse(c.at) - now > DAY) }];
    }));
    const live = open.filter((f) => !f.before), results = Object.values(checks);
    const status = live.some((f) => rank(f) < 2) ? 'red' : live.some((f) => f.severity === 'medium') || results.some((c) => c.r === 'found') ? 'yellow'
      : results.some((c) => c.r === 'none' || c.stale) ? 'unknown' : 'green';
    const top = live.find((f) => f.id === a.worst?.id && rank(f) === rank(live[0])) || live.find((f) => rank(f) < 3) || null;
    const fixed = audited.filter((f) => f.state === 'fixed').sort((x, y) => String(y.fixedAt).localeCompare(String(x.fixedAt))).slice(0, 5).map((f) => ({ title: f.title, at: f.fixedAt, proof: f.proof }));
    return { id: a.id, name: a.name, group: a.group, icon: a.icon || null, link: a.link || null, archived: Boolean(a.archived), status, checks,
      worst: top ? { text: top.id === a.worst?.id ? a.worst.text : top.title, state: top.state, note: top.note } : null, open, fixed };
  }).sort((x, y) => ORDER[x.status] - ORDER[y.status] || (x.open.length ? rank(x.open[0]) : 9) - (y.open.length ? rank(y.open[0]) : 9) || x.name.localeCompare(y.name));
  return { apps: rows, counts: Object.fromEntries(Object.keys(ORDER).map((s) => [s, rows.filter((a) => a.group === 'app' && !a.archived && a.status === s).length])),
    audit: audit ? { last: audit.last, next: audit.next, updatedAt: audit.updatedAt } : null, githubAt: github?.at || null };
}

const snap = (key) => { try { return JSON.parse(get("SELECT json FROM snapshots WHERE source = 'security' AND app = '_board' AND key = ?", key)?.json || 'null'); } catch { return null; } };
/** The page from what this node has stored. */
export function current(known = [], now = Date.now()) {
  let audit = null;
  try { const s = snap('audit'); audit = s ? parseAudit(s.file) : null; } catch { /* a file that no longer reads counts as none */ }
  const github = snap('github'), repos = new Map((github?.remotes || []).map((r) => [r.app, r.repo]));
  return { ...board({ audit, github, known: known.map((k) => ({ ...k, repo: repos.get(k.name) || null })), now }), auditReadAt: snap('audit')?.readAt || null, problem: github?.problem || null };
}
