// Soren QA status. Soren (_shared/soren) records every run under ~/.soren:
//   running/<project>-<pid>.json  a run in progress     latest/<project>.json  the last finished run
//   runs/<project>/<iso>.json     history (newest 200)
// This turns them into one snapshot ('soren', '_qa', 'status') that the dashboard reads and the
// mesh replicates. Only the node that runs Soren (the Mac) has these files; elsewhere it skips.
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { putSnapshot, get, kvGet } from '../db.mjs';
import { movedOn, olderPasses } from '../same-code.mjs';
import { check, pick } from '../build-check.mjs';
import { storesNow } from '../posture.mjs';
import { sorenConfigDir, isGuestSuite } from '../qa.mjs';


// "Best single suite per target" understates an app whose suites cover different code (iOS unit + macOS unit + UI
// tests) AND overstates what there is to cover: the same shared source file is compiled into several targets
// (an app's iOS, tvOS, extension and Watch targets), so summing targets counts it once per target. Soren keeps
// each suite's covered/executable line numbers (~/.soren/lines/<project>/<suite>.json); here every Xcode target
// that has them is replaced by ONE entry counted per unique source file: its executable lines once, its covered
// lines the union over every suite and target. A file that changed between two suites' runs (different content
// hash) is not combined — the newer suite's lines win. Non-Xcode targets (Go, Gradle, Rust) are left as measured.
const expand = (r) => { const out = []; if (!r) return out; for (const part of r.split(',')) { const [a, b] = part.split('-').map(Number); for (let n = a; n <= (b ?? a); n++) out.push(n); } return out; };
export async function unionLines(slug, bySuite, tgt) {
  const dir = join(DIR, 'lines', slug);
  const perSuite = [];
  for (const f of await readdir(dir).catch(() => [])) {
    if (!f.endsWith('.json')) continue;
    const j = await readJson(join(dir, f)).catch(() => null);
    if (j?.targets) perSuite.push(j);
  }
  if (!perSuite.length) return;
  perSuite.sort((a, b) => (b.endedAt || '').localeCompare(a.endedAt || ''));   // newest first
  const files = new Map();                                      // path → { h, e:Set, c:Set }
  const covered = new Set();                                    // target names replaced
  for (const j of perSuite) for (const [name, t] of Object.entries(j.targets)) {
    if (!tgt[name]) continue;                                   // excluded or no longer measured
    covered.add(name);
    for (const [path, f] of Object.entries(t.files)) {
      const cur = files.get(path);
      if (!cur) files.set(path, { h: f.h, e: new Set(expand(f.e)), c: new Set(expand(f.c)) });
      else if (cur.h === f.h) { for (const n of expand(f.e)) cur.e.add(n); for (const n of expand(f.c)) cur.c.add(n); }
    }
  }
  if (!covered.size) return;
  let exe = 0, cov = 0;
  for (const f of files.values()) { exe += f.e.size; for (const n of f.c) if (f.e.has(n)) cov++; }
  for (const name of covered) delete tgt[name];
  tgt['Apple code (unique files, all suites)'] = { name: 'Apple code (unique files, all suites)', covered: cov, executable: exe, combined: perSuite.length };
}

export const meta = { name: 'soren', label: 'Soren QA', everyMinutes: 2 };
const DIR = process.env.SOREN_CONFIG_DIR || join(homedir(), '.soren');
const SOREN = fileURLToPath(new URL('../../../soren/soren.mjs', import.meta.url));
const APPS_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

export async function needs() {
  // Only the node that runs Soren has ~/.soren; a NAS leader leaves the Mac's snapshot alone.
  return existsSync(DIR) || existsSync(SOREN) ? null : 'Soren is not on this node (it runs on the Mac)';
}

const readJson = async (p) => JSON.parse(await readFile(p, 'utf8'));

// A red suite either had failing tests, or never got to run its tests (a crash, a wedged
// simulator, a refused mount): "0 failed", "0 tests" or a bare exit code are the latter, and
// are shown amber ("didn't run") instead of red.
export function suiteState(s) {
  if (s.skipped) return 'skip';
  if (s.ok) return 'pass';
  const sum = String(s.summary || '');
  const failed = /(\d+) failed/.exec(sum);
  if (failed && Number(failed[1]) > 0) return 'fail';
  if (/TEST FAILED|BUILD FAILED|assert/i.test(sum)) return 'fail';
  return 'error';
}
const runState = (r) => { const st = (r.suites || []).map(suiteState); return st.includes('fail') ? 'fail' : st.includes('error') ? 'error' : 'pass'; };
const testCount = (sum) => { const m = /(\d+) (?:passed|tests)/.exec(String(sum || '')); return m ? Number(m[1]) : 0; };
const platformsOf = (name) => {
  const n = name.toLowerCase();
  return [/ios|iphone|ipad/.test(n) && 'iOS', /mac/.test(n) && 'macOS', /tv/.test(n) && 'tvOS', /watch/.test(n) && 'watchOS', /android/.test(n) && 'Android',
    /desktop|windows|linux|vm-/.test(n) && 'Desktop', /web/.test(n) && 'Web', /e2e/.test(n) && 'End-to-end'].filter(Boolean);
};
// A Mac's hostname changes with the network it is on, so the full name can't tell whether a marker is this machine's own.
const hostKey = (h) => String(h || '').toLowerCase().replace(/\.(local|lan|home|localdomain)\.?$/, '').replace(/[^a-z0-9]/g, '');
/** Is the run behind a marker still going? Here its process says. Elsewhere (a VM) the marker is touched every minute while
 *  the run lives; one from an older Soren, which doesn't do that, is believed for two hours. */
export function stillRunning(r, mtimeMs, now = Date.now(), here = hostname(), isAlive = alive) {
  if (hostKey(r.host) === hostKey(here)) return isAlive(r.pid);
  return r.beat ? now - mtimeMs < 5 * 60_000 : now - Date.parse(r.startedAt) < 2 * 3600_000;
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// The suites an app's soren.config.mjs defines, so a suite that has NEVER run (an e2e or VM suite that only runs in a
// Hank guest, a suite nobody ran yet) shows as "not run" instead of being invisible. Cached by file mtime: re-importing
// every two minutes would grow the module cache without end.
const confCache = new Map();
/** The name an app's soren.config.mjs gives its project; results are filed under it. */
export const sorenName = async (a) => ((await configuredSuites(a)) ? confCache.get(join(sorenConfigDir(a), 'soren.config.mjs'))?.name || a.name : null);
export async function configuredSuites(a) {
  const dir = a && sorenConfigDir(a);
  if (!dir) return null;
  const file = join(dir, 'soren.config.mjs');
  const m = (await stat(file).catch(() => null))?.mtimeMs;
  if (!m) return null;
  const hit = confCache.get(file);
  if (hit?.m === m) return hit.suites;
  const conf = (await import(`${file}?m=${m}`).catch(() => null))?.default;
  const suites = conf?.suites ? Object.entries(conf.suites).map(([name, s]) => ({ name, type: s?.type || null, description: s?.description || null, guest: isGuestSuite(name, s) })) : null;
  confCache.set(file, { m, suites, name: conf?.name || null, required: (Array.isArray(conf?.release?.requireGreen) ? conf.release.requireGreen : []).filter((x) => typeof x === 'string') });
  return suites;
}

/** The suites an app needs green for a release; empty when its config doesn't say. */
const requiredSuites = async (a) => ((await configuredSuites(a)) ? confCache.get(join(sorenConfigDir(a), 'soren.config.mjs'))?.required || [] : []);

export async function collect({ cfg, apps, stores = storesNow }) {
  const appOf = (project) => apps.find((a) => a.name.toLowerCase() === String(project).toLowerCase())?.name || project;
  const projects = {};
  let goingOn = {}; try { goingOn = JSON.parse(kvGet('github-runs') || '{}').apps || {}; } catch { /* nothing read yet */ }
  let store = {}; try { store = stores(); } catch { /* nothing read from the stores yet */ }
  const entry = (name) => (projects[appOf(name)] ||= { app: appOf(name), project: name, running: null, latest: null, history: [] });

  for (const f of await readdir(join(DIR, 'running')).catch(() => [])) {
    if (!f.endsWith('.json')) continue;
    const r = await readJson(join(DIR, 'running', f)).catch(() => null);
    // A marker nobody stands behind any more was abandoned (the run was killed hard, or its VM went away).
    if (!r || !stillRunning(r, (await stat(join(DIR, 'running', f)).catch(() => null))?.mtimeMs || 0)) continue;
    entry(r.project).running = { kind: r.kind, suites: r.suites, startedAt: r.startedAt, host: r.host };
  }
  for (const f of await readdir(join(DIR, 'latest')).catch(() => [])) {
    if (!f.endsWith('.json')) continue;
    const r = await readJson(join(DIR, 'latest', f)).catch(() => null);
    if (!r) continue;
    const e = entry(r.project);
    e.latest = r;
    const slug = f.replace(/\.json$/, '');
    // Runs usually cover a few suites each, so "current state" is each suite's most recent result
    // across all runs, not just whatever the last run happened to include.
    const files = (await readdir(join(DIR, 'runs', slug)).catch(() => [])).filter((x) => x.endsWith('.json')).sort();
    const bySuite = {}, streaks = {}, results = [], lastJobs = {};
    const runs = (await Promise.all(files.map(async (h) => [h, await readJson(join(DIR, 'runs', slug, h)).catch(() => null)]))).filter(([, run]) => run);
    // Counted by job, only the newest run of each workflow speaks for the app: a job that was renamed since would stay red for good.
    for (const [, run] of runs) if (run.workflow && run.suites?.some((x) => x.byJob)) lastJobs[run.workflow] = run.githubRun;
    for (const [h, run] of runs) {
      for (const s of run.suites || []) {
        const st = suiteState(s);
        results.push({ name: s.name, state: st, endedAt: s.endedAt || run.endedAt, commit: run.commit || null, host: run.githubRun ? 'GitHub' : run.kind === 'added' ? run.host : null, summary: String(s.summary || '').slice(0, 300), ...(st === 'fail' && s.tail ? { tail: s.tail } : {}) });
        if (s.byJob && lastJobs[run.workflow] !== run.githubRun) continue;
        if (st === 'pass' || st === 'skip') delete streaks[s.name]; else streaks[s.name] ||= run.endedAt;
        bySuite[s.name] = { ...s, endedAt: s.endedAt || run.endedAt, kind: run.kind, commit: run.commit || null, ...(run.githubRun ? { githubRun: run.githubRun } : {}) };
      }
      if (files.indexOf(h) >= files.length - 20) e.history.push({ ok: run.ok, endedAt: run.endedAt, startedAt: run.startedAt, kind: run.kind,
        suites: run.suites.map((s) => ({ name: s.name, ok: s.ok, skipped: s.skipped, ms: s.ms, summary: s.summary })) });
    }
    // A suite that hasn't run for a week while the rest of the app has is "stale": its old result
    // says nothing about today's code, so it doesn't decide the app's state.
    const newest = Object.values(bySuite).reduce((m, x) => (x.endedAt > m ? x.endedAt : m), '');
    e.suites = Object.values(bySuite).sort((x, y) => x.name.localeCompare(y.name)).map((x) => {
      const st = suiteState(x);
      const stale = Date.parse(newest) - Date.parse(x.endedAt) > 7 * 864e5;
      return { ...x, state: stale && st !== 'pass' ? 'stale' : st, stale };
    });
    // A pass on other code than the version tested last isn't a pass of that version.
    const own = apps.find((x) => x.name === e.app), made = await readJson(join(DIR, 'builds', f)).catch(() => null), required = made?.required?.length ? made.required : await requiredSuites(own).catch(() => []), code = await olderPasses(own?.repoDir || own?.dir, e.suites);
    e.testedCommit = code.commit;
    for (const x of e.suites) if (code.older.includes(x.name)) x.older = true;
    // Suites no release waits for (store pictures, one-off checks) are shown, and an old one doesn't hold the card back.
    const decides = (x) => !required.length || required.includes(x.name);
    e.older = e.suites.filter((x) => x.older && decides(x)).length;
    // A failure on code that has changed since is an older result, not today's: it doesn't alarm, and it isn't a pass.
    const live = (goingOn[e.app]?.runs || []).filter((r) => !r.endedAt);
    for (const x of e.suites.filter((y) => y.state === 'fail' || y.state === 'error')) {
      const m = await movedOn(own?.repoDir || own?.dir, x, live, code.commit);
      if (m.older) { x.was = x.state; x.state = 'old'; x.older = true; }
    }
    e.retest = live.length > 0;
    // The build that is with the store (or the newest one) decides the card: did its code pass what a release needs?
    if (made?.builds?.length && required.length) {
      const p = pick(made.builds, store[String(e.app).toLowerCase()]?.versions), on = { dir: own?.repoDir || own?.dir, results, required, counts: made.counts, tests: made.tests };
      const judge = async (b) => ({ version: b.version, build: b.build, commit: b.commit, ...(await check({ ...on, commit: b.commit })) });
      e.build = { ...(await judge(p.build)), at: p.at, unknown: p.unknown };
      if (p.next) { const n = await judge(p.next); e.build.next = { version: n.version, build: n.build, state: n.state, passed: n.checks.filter((c) => c.state === 'pass').length, of: n.checks.length, failed: n.checks.filter((c) => c.state === 'fail').map((c) => c.name) }; }
    }
    // Measured line coverage: the best figure each app target got from any suite's latest run.
    const tgt = {};
    // Packages the apps depend on (qa.foreignTargets) are not the app's own code: a suite that links one
    // reports it as a target of its own, and its low figure would pull down every app that uses it.
    const FOREIGN_TARGETS = new Set(cfg?.qa?.foreignTargets || []);
    for (const x of Object.values(bySuite)) for (const t of x.coverage?.targets || []) if (FOREIGN_TARGETS.has(t.name)) continue; else if (!tgt[t.name] || t.covered / t.executable > tgt[t.name].covered / tgt[t.name].executable) tgt[t.name] = t;
    await unionLines(slug, bySuite, tgt);
    const cov = Object.values(tgt), exe = cov.reduce((a, t) => a + t.executable, 0);
    e.coverage = exe ? { percent: Math.round((cov.reduce((a, t) => a + t.covered, 0) / exe) * 1000) / 10, executable: exe, targets: cov.sort((a, b) => b.executable - a.executable) } : null;
    // How long has each failing suite been failing? (the first failure in its current streak)
    for (const x of e.suites.filter((x) => !['pass', 'skip', 'stale'].includes(x.state))) x.since = streaks[x.name] || x.endedAt;
    e.ok = e.suites.every((x) => ['pass', 'skip', 'stale'].includes(x.state));
    e.state = e.suites.some((x) => x.state === 'fail') ? 'fail' : e.suites.some((x) => x.state === 'error') ? 'error' : e.suites.some((x) => x.state === 'old' && decides(x)) ? 'old' : 'pass';
    if (e.build) { e.state = e.build.state; e.ok = e.state === 'pass'; }
    e.runs = files.length;
    e.tests = e.suites.reduce((t, x) => t + testCount(x.summary), 0);
    e.platforms = [...new Set(e.suites.flatMap((x) => platformsOf(x.name)))];
    // Configured suites that have no result at all: shown as "not run", never counted as passing or failing.
    const defined = await configuredSuites(apps.find((x) => x.name === e.app)).catch(() => null);
    e.notRun = [];
    for (const d of defined || []) if (!bySuite[d.name]) {
      e.notRun.push(d.name);
      e.suites.push({ name: d.name, type: d.type, description: d.description, ok: false, skipped: true, state: 'notrun', guest: d.guest,
        summary: d.guest ? 'Never run. Fleet, e2e, VM and device suites run in a Hank guest or by hand (soren run), never from Hopps.' : 'Never run.' });
    }
    // One block per day: how the day ended (an agent's fail → fix → pass burst is a green day).
    const days = {};
    for (const h of e.history) days[h.endedAt.slice(0, 10)] = h;
    e.days = Object.entries(days).slice(-14).map(([date, h]) => ({ date, state: runState(h), suites: h.suites.map((x) => `${x.name}: ${x.summary}`).join(' · ') }));
  }
  // Apps with a Soren config but no recorded run still belong on the board.
  // (Soren looks in the app's folder and in <Apps>/<Name>/ — the latter for an app whose repo sits one level down.)
  const hasConfig = (a) => [a.dir, a.repoDir, join(APPS_ROOT, a.name)].filter(Boolean).some((d) => existsSync(join(d, 'soren.config.mjs')));
  for (const a of apps) if (!a.ignore && !projects[a.name] && hasConfig(a)) entry(a.name).configured = true;
  for (const e of Object.values(projects)) e.configured = true;
  // Archived apps keep their history but never count as failing.
  for (const e of Object.values(projects)) e.archived = Boolean(apps.find((x) => x.name === e.app)?.archived);
  // Only real apps: a Soren project whose name isn't one of the apps (a temporary config an agent
  // ran under another name, e.g. "MyApp (ad-hoc)") never reaches the board.
  for (const k of Object.keys(projects)) if (!apps.some((x) => x.name === k)) delete projects[k];
  const status = { projects: Object.values(projects).sort((a, b) => a.app.localeCompare(b.app)) };
  // Write only on change, so an idle Mac doesn't replicate the same snapshot every 2 minutes.
  const prev = get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'status'")?.json;
  if (prev !== JSON.stringify(status)) putSnapshot('soren', '_qa', 'status', status);
  alertNewFailures(prev, status);
  const running = status.projects.filter((p) => p.running).length;
  const failing = status.projects.filter((p) => p.latest && p.state === 'fail' && !p.archived).length;
  return `${status.projects.length} projects · ${running} running · ${failing} failing`;
}

// A QA alert when an app goes red (not while it stays red): keyed by the failing run, so a
// re-read of the same results never alerts again.
function alertNewFailures(prevJson, status) {
  let before = {};
  try { before = Object.fromEntries((JSON.parse(prevJson || '{}').projects || []).map((p) => [p.app, p.state])); } catch { /* first run */ }
  // The first reading that judges by builds looks at the same results in another way: that isn't news.
  if (!prevJson || !/"build":\{/.test(prevJson)) return;
  for (const p of status.projects) {
    if (p.archived || p.running || p.state !== 'fail' || before[p.app] === 'fail') continue;
    const failing = (p.build?.checks || p.suites || []).filter((x) => x.state === 'fail').map((x) => x.name);
    import('../notify.mjs').then((m) => m.notify({ type: 'qa', title: `${p.app}: QA failing`, body: failing.slice(0, 4).join(', ') || 'a suite failed', url: '/#/qa', key: `qa:${p.app}:${p.latest?.endedAt || ''}` })).catch(() => {});
  }
}
