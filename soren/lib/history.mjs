// Run history, so other tools (Hopps) can show the current QA state of every app.
//   ~/.soren/running/<project>-<pid>.json   while a run is in progress (removed when it ends;
//                                            a reader should treat a dead pid as abandoned)
//   ~/.soren/runs/<project>/<iso>.json      one file per finished run (newest 200 kept)
//   ~/.soren/latest/<project>.json          the most recent finished run
// SOREN_CONFIG_DIR moves all of it (the self-tests use that). Failure output is masked and
// trimmed to its tail; no environment or credential is ever written.
import { mkdirSync, writeFileSync, unlinkSync, readdirSync, renameSync, existsSync, readFileSync, utimesSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { CONFIG_DIR } from './config.mjs';

const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const KEEP = 200;
const sh = (cmd, args, cwd) => { try { return execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim(); } catch { return null; } };

// What was tested: the commit (the project root's repo, or the one repo directly inside it) and the
// toolchain, so a reader can tell whether the current code / a new OS or Xcode has been QA'd yet.
export function testedOn(root) {
  let commit = null;
  if (root) {
    const repos = [root, ...(() => { try { return readdirSync(root).map((d) => join(root, d)); } catch { return []; } })()].filter((d) => existsSync(join(d, '.git')));
    if (repos[0]) commit = sh('git', ['rev-parse', 'HEAD'], repos[0]);
  }
  const xcode = sh('xcodebuild', ['-version']);
  return { commit, os: sh('sw_vers', ['-productVersion']), osBuild: sh('sw_vers', ['-buildVersion']), xcode: xcode ? xcode.split('\n').map((l) => l.replace(/^(Xcode|Build version) /, '')).join(' ') : null };
}

function writeAtomic(path, obj) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2));
  renameSync(tmp, path);
}

export function startRun(project, names, kind) {
  const handle = { project: project.name, slug: slug(project.name), kind, suites: names, startedAt: new Date().toISOString(), pid: process.pid, host: hostname() };
  try {
    const dir = join(CONFIG_DIR, 'running');
    mkdirSync(dir, { recursive: true });
    handle.runningPath = join(dir, `${handle.slug}-${process.pid}.json`);
    writeAtomic(handle.runningPath, { project: handle.project, kind, suites: names, startedAt: handle.startedAt, pid: process.pid, host: handle.host, beat: true });
    // A reader on another machine can't see this process. A marker that is touched every minute says the run is alive.
    setInterval(() => { try { const t = new Date(); utimesSync(handle.runningPath, t, t); } catch { /* gone */ } }, 60_000).unref();
    // Ctrl-C or a crash mustn't leave the project looking busy forever.
    const clear = () => { try { unlinkSync(handle.runningPath); } catch { /* gone */ } };
    process.once('exit', clear);
    for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => { clear(); process.exit(130); });
  } catch { /* history is best-effort; never fail a QA run over it */ }
  return handle;
}

/// A Mac's hostname changes with the network it is on ("Alexs-MacBook-Pro.local" at one desk,
/// "alexs.macbook.pro.lan" at another). Compared verbatim, a dead run's marker written under the
/// other name looks like a run on a different machine and is waited on for hours.
export const hostKey = (h) => String(h || '').toLowerCase().replace(/\.(local|lan|home|localdomain)\.?$/, '').replace(/[^a-z0-9]/g, '');
export const sameHost = (a, b) => hostKey(a) === hostKey(b);
/// Backstop for a marker whose owner cannot be checked at all (another machine, an unparseable host).
export const MARKER_MAX_AGE_MS = 24 * 60 * 60_000;

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/// Runs of the SAME project take turns. Two runs of one project share its simulator, emulator, build
/// folders and QA state, and clobber each other (one run reinstalling the app under another's
/// running e2e gate fails it on every device). Call right after
/// `startRun`: the marker is already written, so this waits while an OLDER live run of the same
/// project exists (earliest startedAt, then lowest pid, goes first — no start race). Set
/// SOREN_NO_WAIT=1 to refuse instead of waiting.
export async function waitTurn(handle, { log = console.log } = {}) {
  if (!handle?.runningPath) return;
  const dir = join(CONFIG_DIR, 'running');
  const older = () => {
    let files = [];
    try { files = readdirSync(dir).filter((f) => f.startsWith(`${handle.slug}-`) && f.endsWith('.json')); } catch { return null; }
    for (const f of files) {
      const path = join(dir, f);
      if (path === handle.runningPath) continue;
      let r; try { r = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      if (sameHost(r.host, hostname()) && !alive(r.pid)) continue;   // abandoned marker
      if (Date.now() - Date.parse(r.startedAt) > MARKER_MAX_AGE_MS) continue;   // no run lasts this long
      const ahead = r.startedAt < handle.startedAt || (r.startedAt === handle.startedAt && r.pid < process.pid);
      if (ahead) return r;
    }
    return null;
  };
  let first = older();
  if (!first) return;
  if (process.env.SOREN_NO_WAIT === '1') throw new Error(`${handle.project} is already being tested (pid ${first.pid}, since ${first.startedAt}) — refusing (SOREN_NO_WAIT=1)`);
  log(`${handle.project} is already being tested by pid ${first.pid} (${(first.suites || []).join(', ')}, since ${first.startedAt}) — waiting for it to finish so the runs don't share devices`);
  let last = Date.now();
  while ((first = older())) {
    await new Promise((r) => setTimeout(r, 10_000));
    if (Date.now() - last > 5 * 60_000) { last = Date.now(); log(`still waiting for pid ${first.pid}…`); }
  }
  log('the earlier run finished — starting');
}

export function finishRun(handle, project, results, { mask = (s) => s } = {}) {
  try {
    const endedAt = new Date().toISOString();
    const record = {
      project: handle.project, kind: handle.kind, ok: results.every((r) => r.ok),
      startedAt: handle.startedAt, endedAt, host: handle.host, ...testedOn(project.root),
      suites: results.map((r) => {
        const def = project.suites?.[r.name] || {};
        return {
          name: r.name, type: def.type || null, description: def.description || null, destination: def.destination || null,
          ok: Boolean(r.ok), skipped: Boolean(r.skipped), ms: r.ms || 0, summary: r.summary || '',
          ...(r.coverage ? { coverage: r.coverage } : {}),
          ...(r.ok || r.skipped || !r.output ? {} : { tail: mask(String(r.output)).slice(-2000) }),
        };
      }),
    };
    const dir = join(CONFIG_DIR, 'runs', handle.slug);
    mkdirSync(dir, { recursive: true });
    writeAtomic(join(dir, `${endedAt.replace(/[:.]/g, '-')}.json`), record);
    mkdirSync(join(CONFIG_DIR, 'latest'), { recursive: true });
    writeAtomic(join(CONFIG_DIR, 'latest', `${handle.slug}.json`), record);
    const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
    for (const f of files.slice(0, Math.max(0, files.length - KEEP))) unlinkSync(join(dir, f));
  } catch { /* best-effort */ } finally {
    if (handle.runningPath) try { unlinkSync(handle.runningPath); } catch { /* gone */ }
  }
}
