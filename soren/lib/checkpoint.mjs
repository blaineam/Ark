// Resume an interrupted run. Each suite that passes is noted in ~/.soren/checkpoints/<project>.json as soon as it
// finishes, together with exactly what was tested. When a run was killed part-way (a crash, Ctrl-C, a full disk, another
// job taking the machine), the next run of the SAME code carries those passes over and runs only the rest.
//
// A pass is carried over only when all of this is identical: the checkout and its commit, every uncommitted change,
// this tools repo (Soren and any shared package beside it), the suite's own settings, and the OS and Xcode versions.
// Only passes are ever carried, never a failure or a skip, for at most a day, and never in `soren ci`.
// After a run that finished, green or red, everything runs again unless `--resume` asks for the red run's passes.
// `--fresh` (or SOREN_FRESH=1) ignores the notes.
//
// Files git ignores are not part of the comparison (they are build output); use --fresh after changing one by hand.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CONFIG_DIR, SHARED } from './config.mjs';

export const CHECKPOINT_MAX_AGE_MS = 24 * 60 * 60_000;
const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'project';
const git = (cwd, args) => execFileSync('git', ['-C', cwd, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: 1 << 30 });

function repoState(dir) {
  const top = git(dir, ['rev-parse', '--show-toplevel']).toString().trim();
  const h = createHash('sha256');
  h.update(git(top, ['rev-parse', 'HEAD']));
  h.update(git(top, ['diff', 'HEAD', '--binary', '--no-ext-diff']));
  for (const rel of git(top, ['ls-files', '-o', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean).sort()) {
    const p = join(top, rel);
    const st = lstatSync(p);
    h.update(`\0${rel}\0${st.mode}\0`);
    if (st.isSymbolicLink()) h.update(readlinkSync(p));
    else if (st.isFile()) h.update(st.size > 32e6 ? `${st.size}:${st.mtimeMs}` : readFileSync(p));
  }
  return `${top}@${h.digest('hex')}`;
}

/// One string for everything that decides a test's result in the sources, or null when it can't be told (no git repo).
export function treeState(root, { shared = SHARED } = {}) {
  try {
    const base = resolve(root || '.');
    // The repo that holds the project, or the repos directly inside it (a folder of repos).
    let dirs = [base];
    try { git(base, ['rev-parse', 'HEAD']); } catch {
      dirs = readdirSync(base).map((d) => join(base, d)).filter((d) => existsSync(join(d, '.git')));
    }
    if (!dirs.length) return null;
    const parts = dirs.map(repoState);
    try { parts.push(repoState(shared)); } catch { parts.push(`${shared}@none`); }
    return createHash('sha256').update([base, ...parts].join('\n')).digest('hex');
  } catch { return null; }
}

/// A suite's settings as text: a changed filter, destination or environment makes an old pass worthless.
export const suiteState = (def, toolchain = '') => createHash('sha256').update(JSON.stringify(def ?? null, (k, v) =>
  (v instanceof RegExp || typeof v === 'function' ? String(v) : v)) + '\0' + toolchain).digest('hex');

const fileFor = (project) => join(CONFIG_DIR, 'checkpoints', `${slug(project)}.json`);
function read(project) { try { return JSON.parse(readFileSync(fileFor(project), 'utf8')); } catch { return null; } }
function write(project, data) {
  const f = fileFor(project);
  mkdirSync(join(f, '..'), { recursive: true });
  const tmp = `${f}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, f);
}

/// The passes that can stand in for a new run: { <suite>: { suite, endedAt, result } }. Empty when there are none.
export function carriedPasses(project, state, { resume = false, fresh = false, now = Date.now() } = {}) {
  if (fresh || !state) return {};
  const cp = read(project);
  if (!cp || cp.state !== state) return {};
  if (cp.finished && !resume) return {};
  return Object.fromEntries(Object.entries(cp.suites || {}).filter(([, s]) => {
    const age = now - Date.parse(s.endedAt);
    return s.result?.ok === true && !s.result.skipped && age >= 0 && age < CHECKPOINT_MAX_AGE_MS;
  }));
}

/// Start (or continue) the notes for a run. Passes of other code are dropped.
export function openCheckpoint(project, state, keep = {}) {
  if (!state) return;
  try { write(project, { project, state, finished: false, suites: keep }); } catch { /* best effort: never fail a run over it */ }
}
export function notePass(project, state, name, suite, result, endedAt = new Date().toISOString()) {
  if (!state || !result?.ok || result.skipped) return;
  try {
    const cp = read(project);
    if (!cp || cp.state !== state) return;
    const { output, ...kept } = result;   // the log is not kept: it can be huge
    cp.suites[name] = { suite, endedAt, result: kept };
    write(project, cp);
  } catch { /* best effort */ }
}
/// The run reached its end. All green: nothing to resume. Otherwise the passes stay for `--resume`.
export function closeCheckpoint(project, allGreen) {
  try {
    if (allGreen) { rmSync(fileFor(project), { force: true }); return; }
    const cp = read(project);
    if (cp) write(project, { ...cp, finished: true });
  } catch { /* best effort */ }
}
