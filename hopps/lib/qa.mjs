// When to run Soren QA: not on a clock — only when it can tell you something new.
//   • a release is getting ready: Hopps planned a release, or shipped fixes are waiting for one,
//     and the app's latest QA run didn't test the code on its default branch;
//   • the toolchain changed: a new macOS, Xcode or simulator runtime landed on the Mac, so every
//     active app gets one run against it.
// Runs on the worker (the Mac, which has Soren and the simulators). The reasons are written to a
// snapshot ('soren', '_qa', 'needs') so every node's dashboard can show them.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { all, get, kvGet, kvSet, putSnapshot } from './db.mjs';
import { apps as loadApps } from './config.mjs';
import { log } from './brand.mjs';

const run = promisify(execFile);
export const SOREN = fileURLToPath(new URL('../../soren/soren.mjs', import.meta.url));
const APPS_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
// Fleet, device, VM and screenshot suites need hardware or a person; QA runs everything else.
const SKIP_NAME = /e2e|vm-|fleet|fskit|screenshot|shots/i;
const SKIP_TAG = /fleet|e2e|device|manual/;
// A release's QA runs once its default branch has stopped changing for this long.
const QA_SETTLE_MS = 2 * 3600_000;

const sh = async (cmd, args, opts = {}) => (await run(cmd, args, { maxBuffer: 16 * 1024 * 1024, timeout: 60_000, ...opts })).stdout.trim();

export async function toolchain() {
  const [os, osBuild, xcode, runtimes] = await Promise.all([
    sh('sw_vers', ['-productVersion']).catch(() => null),
    sh('sw_vers', ['-buildVersion']).catch(() => null),
    sh('xcodebuild', ['-version']).then((s) => s.split('\n').map((l) => l.replace(/^(Xcode|Build version) /, '')).join(' ')).catch(() => null),
    sh('xcrun', ['simctl', 'list', 'runtimes', '-j'], { timeout: 180_000 }).then((s) => JSON.parse(s).runtimes.filter((r) => r.isAvailable).map((r) => `${r.platform || r.name} ${r.version} (${r.buildversion})`).sort()).catch(() => []),
  ]);
  return { os, osBuild, xcode, runtimes };
}
const tcKey = (t) => JSON.stringify([t.osBuild, t.xcode, t.runtimes]);
// A real change: a different macOS or Xcode build, or a simulator runtime that wasn't there before.
// A lookup that failed (null, or an empty runtime list from simctl timing out under load) is
// "unknown", never a change — and removing a runtime isn't something new to test against.
function tcChanged(prevKey, t) {
  let p; try { p = JSON.parse(prevKey); } catch { return false; }
  const [osBuild, xcode, runtimes] = p;
  if (t.osBuild && osBuild && t.osBuild !== osBuild) return true;
  if (t.xcode && xcode && t.xcode !== xcode) return true;
  if (t.runtimes?.length && runtimes?.length && t.runtimes.some((r) => !runtimes.includes(r))) return true;
  return false;
}

export function sorenConfigDir(a) {
  // An app kept in a subfolder of its repo (MyApp/app) has its config at the repo's root.
  return [a.dir, a.repoDir, a.dir && dirname(a.dir), join(APPS_ROOT, a.name)].filter(Boolean).find((d) => existsSync(join(d, 'soren.config.mjs'))) || null;
}

async function repoHead(a) {
  const dir = a.repoDir || a.dir;
  if (!dir) return null;
  const repo = await sh('git', ['rev-parse', '--show-toplevel'], { cwd: dir }).catch(() => null);
  if (!repo) return null;
  const ref = (await sh('git', ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], { cwd: repo }).catch(() => 'refs/remotes/origin/main'));
  return sh('git', ['rev-parse', ref], { cwd: repo }).catch(() => null);
}

// Which active apps need a QA run, and why. Nothing here is time-based.
export async function needs(cfg) {
  const jobs = await import('./jobs.mjs');
  const apps = (await loadApps(cfg)).filter((a) => !a.ignore && !a.archived && sorenConfigDir(a));
  const status = JSON.parse(get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'status'")?.json || '{"projects":[]}');
  const latestOf = (app) => status.projects.find((p) => p.app === app)?.latest || null;
  const tc = await toolchain();
  const prevTc = kvGet('qa-toolchain');
  const tcChangedAt = kvGet('qa-toolchain-at');
  const out = {};
  for (const a of apps) {
    const L = latestOf(a.name);
    const reasons = [];
    // A release is getting ready: planned in Hopps lately, or shipped fixes not yet in a release.
    // Same rule as the dashboard's "ready to release": only work newer than the newest App Store
    // version counts (a release shipped by hand or by rocket is still a release), and a release
    // that's already in review isn't "getting ready".
    const v = JSON.parse(get("SELECT json FROM snapshots WHERE source = 'asc' AND key = 'versions' AND app = ?", a.name)?.json || '{}').platforms || {};
    const lastVerMs = Math.max(0, ...Object.values(v).flat().filter((y) => !/PREPARE_FOR_SUBMISSION|DEVELOPER_REJECTED|REJECTED|INVALID_BINARY/.test(y.state || '')).map((y) => Date.parse(y.built || y.created) || 0));
    const lastVer = new Date(lastVerMs || 0).toISOString();
    const inflight = Object.values(v).flat().some((y) => /REVIEW|PENDING/.test(y.state));
    const since = lastVer > new Date(Date.now() - 3 * 864e5).toISOString() ? lastVer : new Date(Date.now() - 3 * 864e5).toISOString();
    const last = get(`SELECT kind, status FROM jobs WHERE app = ? AND kind IN ('release-plan','release') AND created > ? ORDER BY id DESC LIMIT 1`, a.name, since);
    const planned = !inflight && last && ((last.kind === 'release-plan' && last.status === 'done') || ['queued', 'running'].includes(last.status));
    let pendingFixes = 0;
    if (!inflight) {
      for (const f of all(`SELECT commit_sha FROM jobs WHERE app = ? AND kind = 'fix' AND status = 'shipped' AND commit_sha IS NOT NULL AND updated > ?`, a.name, lastVer)) {
        if (!(await jobs.inReleaseTag(cfg, a.name, f.commit_sha).catch(() => null))) pendingFixes++;
      }
    }
    if (planned || pendingFixes) {
      const head = await repoHead(a);
      if (head && L?.commit !== head) {
        const text = planned ? 'release planned — main has untested commits' : `${pendingFixes} shipped ${pendingFixes === 1 ? 'fix' : 'fixes'} waiting for a release — main not QA'd yet`;
        // Test what will ship, not every push while work is still landing: a full run per commit
        // during a busy afternoon keeps the Mac pegged. Wait until main has been
        // quiet for QA_SETTLE_MS; until then the board says so and nothing is queued.
        const at = Number(await sh('git', ['log', '-1', '--format=%ct', head], { cwd: a.repoDir || a.dir }).catch(() => '0')) * 1000;
        const settled = Date.now() - at >= QA_SETTLE_MS;
        reasons.push({ kind: 'release', head, text: settled ? text : `${text} — waits until main has been quiet for ${QA_SETTLE_MS / 3600_000} h`, waiting: !settled });
      }
    }
    // The toolchain changed since this app's last run (only judged once Hopps has seen a change,
    // so runs recorded before Soren noted its toolchain don't all light up at once).
    if (tcChangedAt && L && (!L.endedAt || L.endedAt < tcChangedAt)) {
      const what = [];
      if (L.xcode ? L.xcode !== tc.xcode : true) what.push(`Xcode ${tc.xcode?.split(' ')[0] || ''}`.trim());
      if (L.osBuild ? L.osBuild !== tc.osBuild : true) what.push(`macOS ${tc.os}`);
      reasons.push({ kind: 'toolchain', text: `not yet run on ${what.length ? what.join(' / ') : 'the new simulator runtimes'}` });
    }
    if (reasons.length) out[a.name] = reasons;
  }
  return { tc, tcKey: tcKey(tc), prevTc, out };
}

// Called on the worker every ~30 minutes: note toolchain changes, publish the reasons, queue runs.
export async function schedule(cfg) {
  // `"qa": { "paused": true }` in ~/.hopps/config.json holds every automatic QA run, e.g. while a release or
  // other work on main is in flight (a 3-hour run can start in a quiet window and then queue the hand runs
  // behind it). Queued/running jobs finish; no new ones are queued until the flag is cleared.
  if (cfg?.qa?.paused) { log('qa', 'paused (qa.paused in config) — not queueing runs'); return; }
  const jobs = await import('./jobs.mjs');
  const tc = await toolchain();
  const key = tcKey(tc);
  const prev = kvGet('qa-toolchain');
  if (prev && tcChanged(prev, tc)) { kvSet('qa-toolchain-at', new Date().toISOString()); log('qa', `toolchain changed → ${tc.xcode} · macOS ${tc.os} — queueing QA for every app`); }
  // Remember the newest complete reading only (a partial one would make the next good one look new).
  if (tc.osBuild && tc.xcode && tc.runtimes.length && prev !== key) kvSet('qa-toolchain', key);
  const n = await needs(cfg);
  putSnapshot('soren', '_qa', 'needs', { toolchain: tc, toolchainChangedAt: kvGet('qa-toolchain-at'), apps: n.out });
  const busyApps = new Set((JSON.parse(get("SELECT json FROM snapshots WHERE source = 'soren' AND app = '_qa' AND key = 'status'")?.json || '{"projects":[]}').projects || []).filter((p) => p.running).map((p) => p.app));
  for (const [app, all] of Object.entries(n.out)) {
    const reasons = all.filter((r) => !r.waiting);
    if (!reasons.length) continue;
    // Once per (commit, toolchain) — a failed run is shown, not retried in a loop.
    const mark = JSON.stringify([reasons.find((r) => r.head)?.head || null, kvGet('qa-toolchain-at') || '']);
    if (kvGet(`qa-queued:${app}`) === mark) continue;
    if (get(`SELECT 1 FROM jobs WHERE app = ? AND kind = 'qa' AND status IN ('queued','running')`, app)) continue;
    // Soren is already testing this app (a release gate, an agent, a hand run): don't pile on.
    if (busyApps.has(app)) continue;
    kvSet(`qa-queued:${app}`, mark);
    jobs.enqueue('qa', { app, title: `QA ${app}: ${reasons.map((r) => r.text).join('; ')}` });
  }
}

// Suites that run on this Mac alone: no fleet/e2e/device/VM/screenshot ones.
// A fleet/e2e/VM/device suite: it needs a Hank guest or hardware, so Hopps never starts it itself.
export const isGuestSuite = (name, s) => SKIP_NAME.test(name) || (s?.tags || []).some((t) => SKIP_TAG.test(t));
export const localSuites = (conf) => Object.entries(conf?.suites || {}).filter(([n, s]) => !SKIP_NAME.test(n) && !(s.tags || []).some((t) => SKIP_TAG.test(t))).map(([n]) => n);

// The job: every suite that runs on this Mac alone (no fleet/device/VM/screenshot suites).
export async function runQa(cfg, job, { setStatus, append }) {
  const a = (await loadApps(cfg)).find((x) => x.name === job.app);
  const dir = a && sorenConfigDir(a);
  if (!dir) throw new Error(`${job.app} has no soren.config.mjs`);
  const conf = (await import(`${join(dir, 'soren.config.mjs')}?t=${Date.now()}`)).default;
  const suites = localSuites(conf);
  if (!suites.length) { setStatus({ status: 'done', summary: 'no local suites to run' }); return; }
  append(`soren run ${dir} ${suites.join(' ')}\n`);
  // caffeinate -d -i -m -u: keep the display awake and the machine from idling for the whole run. The macOS UI
  // suites and the rendering tests need an awake display; overnight runs failed in ways that passed alone by day.
  const r = await run('/usr/bin/caffeinate', ['-d', '-i', '-m', '-u', process.execPath, SOREN, 'run', dir, ...suites, '--quiet'], { cwd: dirname(dir), maxBuffer: 256 * 1024 * 1024, timeout: 10 * 3600_000 })
    .then((x) => ({ ok: true, out: x.stdout }), (e) => ({ ok: false, out: `${e.stdout || ''}\n${e.stderr || e.message}` }));
  const table = r.out.replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter((l) => /^\s+\S+\s+(PASS|FAIL|SKIP)\b/.test(l));
  append(table.join('\n').slice(-8000));
  const failed = table.filter((l) => /\sFAIL\s/.test(l)).length;
  setStatus({ status: r.ok ? 'done' : 'failed', summary: `${suites.length - failed}/${suites.length} suites passed`, ...(r.ok ? {} : { error: table.filter((l) => /\sFAIL\s/.test(l)).join('\n').slice(0, 4000) || r.out.slice(-2000) }) });
  // Refresh the board right away instead of waiting for the next collector pass.
  (await import('./scheduler.mjs')).runCollector('soren').catch(() => {});
}
