// Soren runners — pluggable SUITE TYPES.
//
// A runner is a `function run(suite, ctx) -> Result`, optionally carrying a
// `.ready(suite, ctx) -> Readiness` property (used by `soren doctor`).
//   suite : the per-suite config object from soren.config.mjs (has `.name`, `.type`)
//   ctx   : { root, env, project, log(msg), quiet }
//   Result: { name, ok, ms, summary, output, skipped? }
//   Readiness (doctor): { ok, detail }  — a cheap "could this suite even run here?"
//
// Add a new type by writing a runner and registering it in RUNNERS at the bottom.
// Nothing else in Soren needs to change.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, rmSync } from 'node:fs';
import { join, isAbsolute, dirname, basename, relative, resolve } from 'node:path';
import { cpus, homedir, loadavg } from 'node:os';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { CONFIG_DIR, loadRegistry } from './config.mjs';
import * as qaVm from './vm.mjs';
import { createNasRunner } from './nas.mjs';
import { runHank } from './hank.mjs';
import { withHankLease } from './hanklease.mjs';
import { remoteOptions, remoteCapture, clusterConfigured } from './remote.mjs';
import { treeState } from './checkpoint.mjs';

// ---- shared helpers --------------------------------------------------------

const abs = (root, p) => (!p ? root : isAbsolute(p) ? p : join(root, p));

// Path-safe token for a project/suite name: "My-App" → "my-app", "My App" → "my-app".
const slug = (s) => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';

// Derived-data dir for an xcodebuild suite. MUST be namespaced by PROJECT as well
// as suite: suite names are only unique within a project, and many projects
// declare a suite called `ios`. Sharing one /tmp/soren-dd-ios made each project's
// run evict the previous project's build products ("note: Removed stale file …"),
// turning every cross-project run into a near-full rebuild. A suite may override the
// location entirely with `derivedDataPath` (relative paths resolve against ctx.root).
//
// The same project run from another checkout (an agent's git worktree) gets its own folder:
// two xcodebuilds sharing one derived-data dir lock its build database and fail each other's
// builds. The checkout under ~/Documents keeps the plain name, so its warm cache survives.
function checkoutTag(ctx) {
  const root = resolve(ctx.root || '.');
  if (root.startsWith(join(homedir(), 'Documents') + '/')) return '';
  return `-wt-${createHash('sha1').update(root).digest('hex').slice(0, 8)}`;
}
// The default build folders are predictable names in /tmp (the QA VM needs the same path on both
// machines, so they can't live under $HOME). On a shared machine someone else could create one
// first and plant build products, so it must be a real directory, ours, and writable only by us.
function ensurePrivateDir(dir) {
  if (process.platform === 'win32') return;
  try { mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid() || (st.mode & 0o022)) {
    throw new Error(`refusing to build in ${dir}: it must be a directory you own that others can't write to. Remove it and run again.`);
  }
}
function derivedDataPath(suite, ctx) {
  if (suite.derivedDataPath) return resolve(abs(ctx.root, suite.derivedDataPath));
  // Suites that name the same `buildGroup` share one folder, so the app is compiled once for all of them.
  return join('/tmp', `soren-dd-${slug(ctx.project)}-${slug(suite.buildGroup || suite.name)}${checkoutTag(ctx)}`);
}

// Host builds this run has already made for the QA guest, by build settings: a later suite of the same `buildGroup`
// tests the products as they are, with no second xcodebuild. Only while the sources haven't changed since the build.
const groupBuilds = new Map();
// Which tests run, and how, is the guest's business: a shared build must hold every test target, whichever suite builds first.
const SELECTION_FLAG = /^-(only-testing|skip-testing)(:|$)/;
const RUN_FLAG = /^-(parallel-testing-enabled|parallel-testing-worker-count|maximum-concurrent-test-simulator-destinations|collect-test-diagnostics|test-timeouts-enabled|default-test-execution-time-allowance|maximum-test-execution-time-allowance|test-iterations)$/;
export function buildOnlyArgs(extraArgs = []) {
  const out = [];
  for (let i = 0; i < extraArgs.length; i++) {
    if (SELECTION_FLAG.test(extraArgs[i])) { if (!extraArgs[i].includes(':')) i++; } else if (RUN_FLAG.test(extraArgs[i])) i++;
    else if (!/^-(retry-tests-on-failure|run-tests-until-failure)$/.test(extraArgs[i])) out.push(extraArgs[i]);
  }
  return out;
}
/// The rest of `buildOnlyArgs`: what the test run needs once the build exists.
export function runOnlyArgs(extraArgs = []) {
  const build = buildOnlyArgs(extraArgs), out = [];
  for (const a of extraArgs) { if (build[0] === a) build.shift(); else out.push(a); }
  const plan = extraArgs.indexOf('-testPlan');
  return out.concat(plan >= 0 ? extraArgs.slice(plan, plan + 2) : []);
}
/// 'platform=watchOS Simulator,id=…' → 'generic/platform=watchOS Simulator': compile for a simulator without starting one.
export const genericSimulator = (destination) => { const m = /^platform=(\w+ Simulator)\b/.exec(destination || ''); return m ? `generic/platform=${m[1]}` : null; };

// A simulator's first start keeps a small machine busy for minutes (indexing, asset downloads): on a 3-core GitHub runner
// the load passes 300, a build beside it takes three times as long, and tests time out. Wait until it is quiet: runs that
// waited 12 minutes passed, the same tests after 6 minutes (load 336 to 618) did not.
async function settle(ctx, { maxMs = 20 * 60_000, perCore = 4 } = {}) {
  const t0 = Date.now(), limit = cpus().length * perCore;
  while (loadavg()[0] > limit && Date.now() - t0 < maxMs) await sleep(10_000);
  if (loadavg()[0] > limit) {
    const top = spawnSync('ps', ['-Aro', '%cpu,etime,comm'], { encoding: 'utf8' }).stdout?.split('\n').slice(0, 25).map((l) => l.replace(/\/\S*\/(?=\S*\/\S*$)/, '…/').slice(0, 160)).join('\n');
    ctx.log?.(`still busy; what is running:\n${top}`);
  }
  ctx.log?.(`load ${loadavg()[0].toFixed(1)} after waiting ${Math.round((Date.now() - t0) / 1000)}s for the simulator to settle`);
}

export function groupBuildKey(suite, ctx, { projPath, destination, dd }) {
  if (!suite.buildGroup) return null;
  return JSON.stringify([resolve(ctx.root || '.'), suite.buildGroup, projPath, suite.scheme, suite.cwd || '', destination, dd,
    suite.signing || null, suite.coverage !== false, buildOnlyArgs(suite.extraArgs), suite.env || null, ctx.env?.DEVELOPER_DIR || '']);
}
export function reusableBuild(key, state, { builds = groupBuilds } = {}) {
  const b = key && state ? builds.get(key) : null;
  return b && b.state === state && existsSync(b.xctestrun) ? b : null;
}

// Replace any secret VALUE with a fixed mask so credentials can never leak into
// streamed logs, captured output, or JUnit CDATA. ctx.mask is a list of raw
// secret strings (values of the env vars a suite declared under `secrets`).
function maskText(s, mask) {
  if (!mask || !mask.length || !s) return s;
  let out = s;
  for (const v of mask) {
    if (!v || v.length < 4) continue;   // don't mask trivially-short values
    out = out.split(v).join('••••••');
  }
  return out;
}

// Masks a stream. A secret can arrive split across chunks, so nothing is released until the line
// it is on is complete, and never so close to the end that a multi-line secret could still be
// arriving. `push` returns what is safe to show now; `flush` the rest.
function streamMasker(mask) {
  const secrets = (mask || []).filter((v) => v && v.length >= 4);
  if (!secrets.length) return { push: (s) => s, flush: () => '' };
  const longest = Math.max(...secrets.map((v) => v.length));
  const multiline = secrets.some((v) => v.includes('\n'));
  let held = '';
  return {
    push(chunk) {
      held = maskText(held + chunk, secrets);
      let cut = held.lastIndexOf('\n', multiline ? held.length - longest : held.length) + 1;
      if (!cut && held.length > 65536 + longest) cut = held.length - longest;   // a huge line
      const safe = held.slice(0, cut);
      held = held.slice(cut);
      return safe;
    },
    flush() { const rest = maskText(held, secrets); held = ''; return rest; },
  };
}

// Capture a child process fully (stdout+stderr merged), streaming to the log as
// it goes unless quiet. Resolves { code, out }. Never rejects. All output is run
// through maskText so declared secret values never surface.
function capture(cmd, args, opts = {}, ctx = {}) {
  return new Promise((res) => {
    let child;
    try {
      child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    } catch (e) {
      res({ code: 127, out: `spawn ${cmd} failed: ${e.message}\n` });
      return;
    }
    let out = '';
    const emit = (s) => {
      if (!s) return;
      out += s;
      if (!ctx.quiet && ctx.log) for (const line of s.split('\n')) if (line) ctx.log(line);
    };
    const maskers = [child.stdout, child.stderr].map((stream) => {
      const m = streamMasker(ctx.mask);
      stream.setEncoding('utf8');
      stream.on('data', (d) => emit(m.push(d)));
      return m;
    });
    child.on('error', (e) => { out += `\n${cmd} error: ${e.message}\n`; });
    child.on('close', (code) => { for (const m of maskers) emit(m.flush()); res({ code: code ?? 1, out }); });
  });
}

// Homebrew's `rust` formula shadows rustup on PATH — cargo then can't find the
// cross targets rustup installed. Prepending ~/.cargo/bin fixes it everywhere
// (this is a known, repeatedly-hit gotcha across the user's repos).
// Runs on Windows too: the list separator is `;`, the variable is usually spelled `Path` (a copy of
// process.env keeps that spelling and is case-sensitive), and the binary is rustc.exe. RUSTC is only
// pinned when rustup's rustc is really there (containers can keep rustup under CARGO_HOME elsewhere).
function cargoEnv(base, platform = process.platform) {
  const win = platform === 'win32';
  const cargoBin = join(homedir(), '.cargo', 'bin');
  const env = { ...base };
  const keys = win ? Object.keys(env).filter((k) => k.toUpperCase() === 'PATH') : ['PATH'].filter((k) => k in env);
  const current = keys.map((k) => env[k]).find(Boolean) || process.env.PATH || '';
  for (const k of keys) delete env[k];
  env.PATH = `${cargoBin}${win ? ';' : ':'}${current}`;
  const rustc = join(cargoBin, win ? 'rustc.exe' : 'rustc');
  if (!env.RUSTC && existsSync(rustc)) env.RUSTC = rustc;
  return env;
}

// iCloud leaves conflict copies behind — "<name> 2.rs", "Cargo 2.toml", but ALSO
// "foo 2.rlib" in cargo's target/ and "Outer$Inner 3.dex" in gradle's
// build/ — that get swept into source/dependency globs and break cargo's linker
// and gradle's dex-merge. The pattern is always "<name> <N>.<ext>": a space, one
// or more digits, a dot, then the extension. Sweep EVERY such file (not just
// " 2.*") aside to "<name>.soren-dup" (reversible — never a delete) so the build
// sees a clean tree. Returns the list moved.
//
// We intentionally do NOT skip target/ or build/: the .rlib / .dex conflict
// copies live exactly there. Only .git and node_modules (huge, never conflicted
// into a build) are skipped. `.soren-dup` files never re-match (their extension
// is `soren-dup`, not " <N>.<ext>"), so the sweep is idempotent.
//
// We also never descend into ASSET BUNDLES (.xcassets, .icon, and the *set
// folders inside them). "<name> <N>.<ext>" is a LEGITIMATE, referenced filename
// there — an app icon can really contain `MyApp.icon/Assets/glyph 2.svg`,
// named by icon.json — and sweeping it aside makes actool fail the build with
// "The layer … references an image … that does not exist", which looks nothing
// like the sweep that caused it. Asset bundles never contain the .rlib/.dex
// build junk this sweep exists for, so skipping them costs nothing.
//
// And we never touch a file TRACKED BY GIT. An iCloud conflict copy is by
// definition untracked; a tracked "<name> <N>.<ext>" is a real file someone
// committed (say, "Target 8.5x11 1.jpeg"…"3.jpeg") and sweeping it shows up
// as a deletion in `git status`.
// Each git repo the walk enters (the one containing `dir`, plus any nested
// repo/submodule) is listed once with `git ls-files -z`; outside a repo the
// sweep behaves as before.
const CONFLICT_RE = / \d+\.[^.\/]+$/;
// Generated build output: a path with a gradle "build" or cargo "target" directory above the file.
const inGeneratedOutput = (p) => /\/(build|target)\//.test(p);
// A conflict copy inside generated output is deleted, not kept: the build regenerates everything under
// build/ and target/, so there is nothing to put back. (Moving it out of the project instead does not work
// on an iCloud checkout: renaming a file out of a File Provider-managed folder fails, and the copies stayed.)
function discardGenerated(p) { rmSync(p, { force: true }); }
const ASSET_BUNDLE_RE = /\.(xcassets|icon|iconset|appiconset|imageset|colorset|symbolset|dataset|textureset|mipmapset|cubetextureset|complicationset|solidimagestack|solidimagestacklayer|brandassets|stickerpack|spriteatlas)$/i;
function gitTrackedFiles(d, into) {
  const r = spawnSync('git', ['-C', d, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || !r.stdout) return;
  for (const rel of r.stdout.split('\0')) if (rel) into.add(join(d, rel));
}
function sweepConflictCopies(dir, log) {
  const moved = [];
  const tracked = new Set();
  gitTrackedFiles(dir, tracked);
  const walk = (d, depth) => {
    if (depth > 12) return;
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    if (depth > 0 && entries.some(e => e.name === '.git')) gitTrackedFiles(d, tracked);
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      if (e.isDirectory() && ASSET_BUNDLE_RE.test(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (CONFLICT_RE.test(e.name) && !tracked.has(p)) {
        try {
          // Generated output (gradle build/, cargo target/) gets the copy deleted, not renamed beside it:
          // left beside the original as "<name>.soren-dup" it is still picked up by the build
          // (AGP's resource parser fails "file name validation" on ic_launcher_background 2.xml.soren-dup,
          // and gradle's report tasks read every file in test-results/).
          if (inGeneratedOutput(p)) discardGenerated(p);
          else renameSync(p, p + '.soren-dup');
          moved.push(p);
        } catch { /* best-effort */ }
      }
      else if (e.name.endsWith('.soren-dup') && inGeneratedOutput(p)) {
        // A copy an older sweep left inside generated output: move it out too.
        try { discardGenerated(p); moved.push(p); } catch { /* best-effort */ }
      }
    }
  };
  walk(dir, 0);
  if (moved.length && log) {
    log(`swept ${moved.length} iCloud conflict-copy file(s) aside (renamed → *.soren-dup):`);
    for (const m of moved.slice(0, 20)) log(`  ${m}`);
    if (moved.length > 20) log(`  … and ${moved.length - 20} more`);
  }
  return moved;
}

// Is any iOS Simulator available? (doctor + xcodebuild readiness)
function simAvailable() {
  const r = spawnSync('xcrun', ['simctl', 'list', 'devices', 'available'], { encoding: 'utf8' });
  if (r.status !== 0) return { ok: false, detail: r.stderr?.trim() || 'simctl failed' };
  const lines = (r.stdout || '').split('\n').filter((l) => /\(([0-9A-F-]{36})\)/.test(l) && !/unavailable/i.test(l));
  return { ok: lines.length > 0, detail: `${lines.length} simulator device(s) available` };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- Android SDK / JDK resolution ------------------------------------------
// ANDROID_HOME is frequently UNSET in the shell even though the SDK is installed
// via Homebrew, and macOS ships a `/usr/bin/java` *stub* that reports "Unable to
// locate a Java Runtime" — so we can't trust bare `adb`/`emulator`/`java` on
// PATH. Resolve concrete paths from the SDK root + a pinned JDK.
const DEFAULT_ANDROID_HOME = '/opt/homebrew/share/android-commandlinetools';
const DEFAULT_JAVA_HOME = '/opt/homebrew/opt/openjdk@17';

const androidHomeOf = (suite = {}) =>
  suite.androidHome || process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT ||
  (existsSync(DEFAULT_ANDROID_HOME) ? DEFAULT_ANDROID_HOME : '');

const javaHomeOf = (suite = {}) => {
  if (suite.javaHome && existsSync(suite.javaHome)) return suite.javaHome;
  if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) return process.env.JAVA_HOME;
  if (existsSync(DEFAULT_JAVA_HOME)) return DEFAULT_JAVA_HOME;
  return '';
};

const sdkBin = (home, sub, name) => {
  const p = home ? join(home, sub, name) : '';
  return p && existsSync(p) ? p : name; // fall back to PATH lookup
};
const adbPath = (home) => sdkBin(home, 'platform-tools', 'adb');
const emulatorPath = (home) => sdkBin(home, 'emulator', 'emulator');
const javaBin = (jhome) => (jhome && existsSync(join(jhome, 'bin', 'java')) ? join(jhome, 'bin', 'java') : 'java');

// Build the env an Android/gradle run needs: pinned JAVA_HOME, ANDROID_HOME +
// ANDROID_SDK_ROOT, and platform-tools/emulator/JDK-bin prepended to PATH.
function androidEnv(base, suite = {}) {
  const home = androidHomeOf(suite);
  const jhome = javaHomeOf(suite);
  const env = { ...base };
  if (jhome) env.JAVA_HOME = jhome;
  if (home) { env.ANDROID_HOME = home; env.ANDROID_SDK_ROOT = home; }
  const extra = [
    home && join(home, 'platform-tools'),
    home && join(home, 'emulator'),
    jhome && join(jhome, 'bin'),
  ].filter(Boolean);
  env.PATH = `${extra.join(':')}:${env.PATH || process.env.PATH || ''}`;
  return env;
}

// First running Android emulator, if any (adb devices → `emulator-5554  device`).
function runningEmulator(home) {
  const r = spawnSync(adbPath(home), ['devices'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const m = (r.stdout || '').split('\n').find((l) => /^emulator-\d+\s+device\b/.test(l));
  return m ? m.split(/\s+/)[0] : null;
}

// The AVD to use when a suite names none: SOREN_ANDROID_AVD, else the first installed one.
const pickAvd = (suite, installed) => suite.avd || process.env.SOREN_ANDROID_AVD || installed[0] || '';

// List installed AVDs (`emulator -list-avds`).
function listAvds(home) {
  const r = spawnSync(emulatorPath(home), ['-list-avds'], { encoding: 'utf8', env: androidEnv(process.env) });
  if (r.status !== 0) return [];
  return (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

// Ensure an emulator is booted & ready. Reuses a running one; otherwise boots
// the requested AVD and polls `sys.boot_completed` until 1. Never hangs: bounded
// by `timeoutMs`. Returns { ok, serial?, detail }.
async function ensureEmulator(suite, ctx) {
  const home = androidHomeOf(suite);
  const adb = adbPath(home);
  const emu = emulatorPath(home);
  const timeoutMs = suite.bootTimeoutMs || 180000;

  const already = runningEmulator(home);
  if (already) { ctx.log?.(`emulator ${already} already running — reusing`); return { ok: true, serial: already, detail: 'reused' }; }

  if (emu === 'emulator' && !existsSync(emu)) return { ok: false, detail: 'emulator binary not found (set ANDROID_HOME or suite.androidHome)' };
  const avds = listAvds(home);
  const avd = pickAvd(suite, avds);
  if (!avd) return { ok: false, detail: 'no AVD (set suite.avd or SOREN_ANDROID_AVD, or create one with avdmanager)' };
  if (avds.length && !avds.includes(avd)) return { ok: false, detail: `AVD "${avd}" not found (have: ${avds.join(', ') || 'none'})` };

  ctx.log?.(`booting emulator AVD "${avd}" (headless, no snapshot)…`);
  const env = androidEnv(process.env, suite);
  let child;
  try {
    child = spawn(emu, ['-avd', avd, '-no-snapshot', '-no-boot-anim', '-no-audio'], { detached: true, stdio: 'ignore', env });
    child.unref();
  } catch (e) { return { ok: false, detail: `failed to spawn emulator: ${e.message}` }; }

  // Wait for the device node to appear (bounded), then poll for full boot.
  spawnSync(adb, ['wait-for-device'], { encoding: 'utf8', timeout: timeoutMs, env });
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const bc = spawnSync(adb, ['shell', 'getprop', 'sys.boot_completed'], { encoding: 'utf8', env, timeout: 15000 });
    if ((bc.stdout || '').trim() === '1') {
      const serial = runningEmulator(home) || 'emulator-5554';
      ctx.log?.(`emulator ${serial} boot_completed=1`);
      return { ok: true, serial, detail: 'booted' };
    }
    await sleep(3000);
  }
  // Never leave a half-booted emulator behind: it holds the AVD's locks while adb can't
  // see it, so every later boot of that AVD (the next suite, an e2e fleet) fails too.
  try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
  return { ok: false, detail: `emulator boot timed out after ${Math.round(timeoutMs / 1000)}s (emulator stopped)` };
}

// ---- UTM VM resolution ------------------------------------------------------
const DEFAULT_UTMCTL = '/Applications/UTM.app/Contents/MacOS/utmctl';
const utmctlOf = (suite = {}) =>
  suite.utmctl || (existsSync(DEFAULT_UTMCTL) ? DEFAULT_UTMCTL : 'utmctl');

// Parse `utmctl list` → [{ uuid, status, name }]. Empty on failure.
function utmList(utmctl) {
  const r = spawnSync(utmctl, ['list'], { encoding: 'utf8' });
  if (r.status !== 0) return null;
  const rows = [];
  for (const line of (r.stdout || '').split('\n')) {
    const m = /^([0-9A-Fa-f-]{36})\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ uuid: m[1], status: m[2], name: m[3] });
  }
  return rows;
}
// Find a VM by UUID or name (UUID wins; name match is case-insensitive).
function findVm(rows, vm) {
  if (!rows) return null;
  const byId = rows.find((r) => r.uuid.toLowerCase() === String(vm).toLowerCase());
  if (byId) return byId;
  return rows.find((r) => r.name.toLowerCase() === String(vm).toLowerCase()) || null;
}
const utmStatus = (utmctl, vm) => {
  const r = spawnSync(utmctl, ['status', vm], { encoding: 'utf8' });
  return r.status === 0 ? (r.stdout || '').trim() : null;
};

// ---- runners ---------------------------------------------------------------

// cmd / web — raw shell escape hatch. { cmd, args?, cwd?, env?, expect? }
async function runCmd(suite, ctx) {
  const t0 = Date.now();
  if (!suite.cmd) return { name: suite.name, ok: false, ms: 0, summary: 'no `cmd` set', output: '' };
  const cwd = abs(ctx.root, suite.cwd);
  // A cargo command (fmt, clippy, build) gets the same toolchain as the `cargo` suite type.
  const base = { ...ctx.env, ...(suite.env || {}) };
  const env = suite.cmd === 'cargo' ? cargoEnv(base) : base;
  // `swift test`/`swift build` put .build next to the package — inside iCloud Drive for these repos,
  // where fileproviderd stamps xattrs on build products between steps and codesign fails with
  // "resource fork, Finder information, or similar detritus not allowed". Build outside it.
  let args = suite.args || [];
  if (/(^|\/)swift$/.test(suite.cmd) && ['test', 'build', 'run'].includes(args[0]) && !args.includes('--scratch-path')) {
    const slug = (x) => String(x).toLowerCase().replace(/[^a-z0-9]+/g, '-');
    const scratch = join('/tmp', `soren-spm-${slug(ctx.project)}-${slug(suite.name)}${checkoutTag(ctx)}`);
    ensurePrivateDir(scratch);
    args = [args[0], '--scratch-path', scratch, ...args.slice(1)];
  }
  const local = () => capture(suite.cmd, args, { cwd, env }, ctx);
  const { code, out, remoteNode } = remoteOptions(suite, ctx) ? await remoteCapture(suite.cmd, args, { cwd }, ctx, suite, local) : await local();
  const ms = Date.now() - t0;
  const ok = code === 0;
  // A cmd suite is often a test runner in disguise (`swift test`, `python3 -m unittest`, a bare
  // `./gradlew :mod:test`) — show its counts when the output (or Gradle's JUnit XML) has them.
  // Display only: pass/fail stays on the exit code.
  const counts = outputTestCounts(out)
    || (basename(suite.cmd) === 'gradlew' ? gradleXmlCounts(cwd, (suite.args || []).filter((a) => !a.startsWith('-')), ok ? 0 : t0) : null);
  const summary = (counts ? `${counts.total} tests, ${counts.failed} failed` : (ok ? 'ok' : `exit ${code}`)) + (remoteNode ? ` (on ${remoteNode})` : '');
  // A cmd suite that could not run here for a reason that is not a failure (a test-only app
  // variant not installed, a one-time System Settings consent not given) exits 0 and prints
  // `soren-skip: <reason>`. It is reported SKIP, never PASS: a gate that silently "passes"
  // without running anything is worse than no gate.
  const skipReason = ok ? [...String(out).matchAll(/^.*?soren-skip: (.+?)\s*$/gm)].pop()?.[1] : null;
  if (skipReason) return { name: suite.name, ok: false, skipped: true, ms, summary: `skipped — ${skipReason}`, output: out };
  const coverage = outputCoverage(out);
  return { name: suite.name, ok, ms, summary: coverage ? `${summary} · ${coverage.percent}% lines` : summary, output: out, ...(coverage ? { coverage } : {}) };
}

// Line coverage a cmd/gradle suite reports itself: one or more `soren-coverage: {json}` lines, each
// {covered, executable, targets?:[{name, covered, executable}]} (percent is recomputed). A suite whose
// script or Gradle task measures coverage (llvm-cov, JaCoCo, …) prints them; several are summed, the
// last line per target name winning. Null when there are none.
function outputCoverage(out) {
  const byTarget = new Map();
  for (const m of String(out).matchAll(/^.*?soren-coverage: (\{.*\})\s*$/gm)) {
    let j; try { j = JSON.parse(m[1]); } catch { continue; }
    const targets = Array.isArray(j.targets) && j.targets.length ? j.targets : [{ name: j.name || 'total', covered: j.covered, executable: j.executable }];
    for (const t of targets) {
      if (Number.isFinite(t.covered) && Number(t.executable) > 0) byTarget.set(t.name, { name: t.name, covered: Number(t.covered), executable: Number(t.executable) });
    }
  }
  if (!byTarget.size) return null;
  const targets = [...byTarget.values()];
  const covered = targets.reduce((a, t) => a + t.covered, 0), executable = targets.reduce((a, t) => a + t.executable, 0);
  return { percent: Math.round((covered / executable) * 1000) / 10, covered, executable, targets };
}

// Test counts from a test runner's own summary lines, or null when none is recognised:
//   • Swift Testing / XCTest (`swift test`, xcodebuild) — see xcodeTestCounts
//   • Python unittest: `Ran N tests in …` + `FAILED (failures=F, errors=E)`
//   • pytest: `== N passed, F failed, E errors in …s ==`
//   • cargo: `test result: ok. N passed; F failed` (summed)
function outputTestCounts(out) {
  const xc = xcodeTestCounts(out);
  if (xc) return xc;
  const ran = [...out.matchAll(/^Ran (\d+) tests? in [\d.]+s/gm)].pop();
  if (ran) {
    const bad = /^FAILED \(([^)]*)\)/m.exec(out)?.[1] || '';
    const n = (k) => Number(new RegExp(`${k}=(\\d+)`).exec(bad)?.[1] || 0);
    return { total: Number(ran[1]), failed: n('failures') + n('errors') };
  }
  const py = [...out.matchAll(/=+ (.*\b(?:passed|failed|error)\b.*) in [\d.]+s/g)].pop();
  if (py) {
    const n = (k) => Number(new RegExp(`(\\d+) ${k}`).exec(py[1])?.[1] || 0);
    const failed = n('failed') + n('errors?');
    return { total: n('passed') + failed, failed };
  }
  let total = 0, failed = 0, seen = false;
  for (const m of out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) {
    total += Number(m[1]) + Number(m[2]); failed += Number(m[2]); seen = true;
  }
  return seen ? { total, failed } : null;
}

// Test counts from the JUnit XML Gradle's Test tasks write to <module>/build/test-results/<task>/.
// Gradle prints no count when tests pass, and none at all when the task is UP-TO-DATE/FROM-CACHE —
// but the XML is the task's output, so it's exactly what the (re-used) results were. `tasks` are
// Gradle task paths: ':shared:test' reads shared/build/test-results/test; a bare 'testDebugUnitTest'
// reads every module that has that result dir. A failed build may have stopped before a Test task
// ran, leaving last run's XML behind — pass `since` (ms epoch) to count only files written since.
// Returns null when no result XML is found.
function gradleXmlCounts(cwd, tasks, since = 0) {
  const dirs = [];
  for (const t of tasks) {
    const parts = t.split(':').filter(Boolean);
    const task = parts.pop();
    if (!task || !/test/i.test(task)) continue;
    if (parts.length || t.startsWith(':')) { dirs.push(join(cwd, ...parts, 'build', 'test-results', task)); continue; }
    dirs.push(join(cwd, 'build', 'test-results', task));
    let mods = [];
    try { mods = readdirSync(cwd, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.')); } catch {}
    for (const m of mods) dirs.push(join(cwd, m.name, 'build', 'test-results', task));
  }
  let total = 0, failed = 0, seen = false;
  for (const d of new Set(dirs)) {
    let files = [];
    try { files = readdirSync(d).filter((f) => f.endsWith('.xml')); } catch { continue; }
    for (const f of files) {
      const p = join(d, f);
      try { if (since && statSync(p).mtimeMs < since) continue; } catch { continue; }
      const head = /<testsuite\b[^>]*>/.exec(readFileSync(p, 'utf8'))?.[0];
      if (!head) continue;
      const a = (k) => Number(new RegExp(`\\b${k}="(\\d+)"`).exec(head)?.[1] || 0);
      total += a('tests'); failed += a('failures') + a('errors'); seen = true;
    }
  }
  return seen ? { total, failed } : null;
}

// cargo — cargo test with the Homebrew-rustup PATH fix + conflict-copy sweep.
//   { cwd, package?, args?, env? }  → cargo test [-p package] [args…]
async function runCargo(suite, ctx) {
  const t0 = Date.now();
  const cwd = abs(ctx.root, suite.cwd || 'core');
  if (!existsSync(cwd)) return { name: suite.name, ok: false, ms: 0, summary: `no dir: ${cwd}`, output: '' };
  sweepConflictCopies(cwd, ctx.quiet ? null : ctx.log);
  const args = ['test'];
  if (suite.package) args.push('-p', suite.package);
  if (suite.args) args.push(...suite.args);
  const env = cargoEnv({ ...ctx.env, ...(suite.env || {}) });
  const local = () => capture('cargo', args, { cwd, env }, ctx);
  const { code, out, remoteNode } = remoteOptions(suite, ctx) ? await remoteCapture('cargo', args, { cwd }, ctx, suite, local) : await local();
  const ms = Date.now() - t0;
  const ok = code === 0;
  // Sum "test result: ok. N passed; M failed" lines for a tidy summary.
  let passed = 0, failed = 0, seen = false;
  for (const m of out.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed/g)) {
    passed += Number(m[1]); failed += Number(m[2]); seen = true;
  }
  const summary = (seen ? `${passed} passed, ${failed} failed` : (ok ? 'ok' : `exit ${code}`)) + (remoteNode ? ` (on ${remoteNode})` : '');
  return { name: suite.name, ok, ms, summary, output: out };
}
runCargo.ready = (suite, ctx) => {
  const cwd = abs(ctx.root, suite.cwd || 'core');
  if (!existsSync(cwd)) return { ok: false, detail: `missing ${suite.cwd || 'core'}` };
  if (remoteOptions(suite, ctx) && clusterConfigured()) return { ok: true, detail: 'remote (Hank cluster), local cargo as fallback' };
  const cargo = spawnSync('cargo', ['--version'], { encoding: 'utf8', env: cargoEnv(process.env) });
  return { ok: cargo.status === 0, detail: cargo.status === 0 ? cargo.stdout.trim() : 'cargo not found' };
};

// xcodebuild-test — boot a destination + `xcodebuild test`, parse the result.
//   { project|workspace, scheme, destination?, platform?('ios'|'macos'), xcodegen?, extraArgs?, cwd? }
// With neither project nor workspace, xcodebuild picks up whatever is in its working dir — set `cwd`
// to a Swift package dir to test the package's own scheme (an app project's copy of a local
// package's scheme has no test action).
async function runXcodebuild(suite, ctx) {
  // Per-suite env wins over the process env — lets a project pin DEVELOPER_DIR to the release
  // toolchain when xcode-select points at a beta.
  const env = { ...ctx.env, ...(suite.env || {}) };
  const t0 = Date.now();
  const isMac = suite.platform === 'macos';
  // Locate the project/workspace; optionally regenerate it with XcodeGen first
  // (some repos gitignore the generated .xcodeproj — Blip-style).
  // RESOLVE to an absolute path. `ctx.root` may be relative (e.g. "MyApp"), and this path is handed
  // to xcodebuild as an argument while xcodebuild's own cwd is that same root — so a relative
  // "MyApp/apple/X.xcodeproj" resolved against cwd "MyApp" became "MyApp/MyApp/apple/X.xcodeproj"
  // and every Apple suite failed with "does not exist" while the project was plainly there.
  let projFlag = null, projPath = null;
  if (suite.workspace) { projFlag = '-workspace'; projPath = resolve(abs(ctx.root, suite.workspace)); }
  else if (suite.project) { projFlag = '-project'; projPath = resolve(abs(ctx.root, suite.project)); }
  // Decided up front, because a suite that reuses its group's build must not regenerate the project under it.
  const destination = suite.destination || (isMac ? 'platform=macOS' : 'platform=iOS Simulator,name=iPhone 17 Pro');
  // An iPhone/iPad simulator suite runs in the QA guest (Hank's Tart VM), not on this Mac, when ~/.soren/vm.json says
  // `"simulators": true` (or SOREN_VM_SIM=1). A suite's own `vm: false` keeps it local. Host work is compile-only.
  const simVm = !isMac && suite.vm !== false && qaVm.simVmEnabled() && !!qaVm.parseSimDestination(destination);
  // A macOS suite without its own `vm` setting runs its tests in the guest too when vm.json says `"macos": true`, so no app UI opens on this Mac.
  const macVm = isMac && suite.vm === undefined && qaVm.macVmEnabled();
  // `vm: true | {…}` (macOS xcodebuild-test only): build on this Mac, run the tests in the QA guest (lib/vm.mjs).
  // SOREN_VM=0 (a throwaway CI machine): there is no guest, the machine itself is the clean one.
  const useVm = env.SOREN_VM !== '0' && (((!!suite.vm || macVm) && isMac) || simVm) && suite.action !== 'build';
  const buildDestination = simVm ? `generic/platform=${qaVm.parseSimDestination(destination).platform} Simulator` : destination;
  const groupKey = useVm ? groupBuildKey(suite, ctx, { projPath, destination: buildDestination, dd: derivedDataPath(suite, ctx) }) : null;
  const reuse = reusableBuild(groupKey, groupKey && treeState(ctx.root));
  if (projPath && suite.xcodegen && !reuse) {
    // ALWAYS regenerate, not just when the project is missing. An xcodegen project lists the
    // files that existed when it was generated, so a stale one silently compiles yesterday's
    // source list: after a commit adds Engine.swift, a project generated before it reports
    // "cannot find type 'Engine' in scope". The same staleness can also hide a NEW test file and pass vacuously.
    // Generation is cheap and idempotent; a stale project is not.
    ctx.log?.(`regenerating ${basename(projPath)} with xcodegen (source list must match the tree)`);
    const gen = await capture('xcodegen', ['generate'], { cwd: dirname(projPath), env }, ctx);
    if (gen.code !== 0 && !existsSync(projPath)) {
      return { name: suite.name, ok: false, ms: 0, summary: `xcodegen generate failed (exit ${gen.code})`, output: gen.out };
    }
  }
  if (projPath && !existsSync(projPath)) {
    return { name: suite.name, ok: false, ms: 0, skipped: true, summary: `no project at ${projPath}`, output: '' };
  }
  if (spawnSync('xcodebuild', ['-version'], { encoding: 'utf8', env }).status !== 0) {
    return { name: suite.name, ok: false, ms: 0, skipped: true, summary: 'xcodebuild unavailable (needs macOS + Xcode)', output: '' };
  }
  if (!suite.derivedDataPath) ensurePrivateDir(derivedDataPath(suite, ctx));
  // Clear iCloud conflict copies under the project dir before building.
  if (projPath && !reuse) sweepConflictCopies(dirname(projPath), ctx.quiet ? null : ctx.log);
  // With guest mode on, a simulator the guest can't host yet (watch, tv, vision) must not quietly run on this Mac instead.
  if (!isMac && !simVm && suite.vm !== false && qaVm.simVmEnabled() && / Simulator\b/.test(destination) && (suite.action || 'test') === 'test') {
    return { name: suite.name, ok: false, skipped: true, ms: 0, summary: `not run: ${destination.replace(/,.*/, '')} suites can't run in the QA guest yet and QA never uses simulators on this Mac`, output: '' };
  }

  // For a simulator run, best-effort pre-boot the named device so the test host
  // launches without a cold-boot timeout. macOS destinations need no boot.
  // `shutdownSimulator: true` shuts the device down again after the suite — but only when this run
  // booted it (simctl boot exits 0 only for a device that was not already up), so a simulator someone
  // else is using is never pulled out from under them. Pair it with a DEDICATED device (a destination
  // by id= for a simulator only this suite uses): the shared default devices get driven by several
  // agents' UI suites at once, and one suite's rotation or app launches then fail another's UI tests.
  // SOREN_BUILD_FIRST=1 (small CI machines): compile with no simulator running, then start it, let it settle, and test.
  const buildFirst = !isMac && !useVm && suite.action !== 'build' && env.SOREN_BUILD_FIRST === '1' && !!genericSimulator(destination);
  let bootedHere = null;
  const bootSimulator = () => {
    const name = /(?:name|id)=([^,]+)/.exec(destination)?.[1];   // simctl boot takes a name OR a UDID
    if (name) {
      ctx.log?.(`booting simulator: ${name}`);
      const boot = spawnSync('xcrun', ['simctl', 'boot', name], { encoding: 'utf8', env }); // no-op if already booted / unknown
      if (boot.status === 0) bootedHere = name;
    }
    return name;
  };
  if (!isMac && !simVm && !buildFirst) bootSimulator();
  const shutdownIfBootedHere = () => {
    if (!suite.shutdownSimulator || !bootedHere) return;
    ctx.log?.(`shutting down simulator this suite booted: ${bootedHere}`);
    spawnSync('xcrun', ['simctl', 'shutdown', bootedHere], { encoding: 'utf8', env });
  };

  // Signing: default to an unsigned build (fast, no provisioning). A suite that exercises
  // entitlement-gated surface — the data-protection keychain, App Groups, push — must opt into a
  // real signed build via `signing: { team: '<TEAMID>' }`, or the entitlements silently no-op
  // (keychain reads return "locked", identity never persists, engine never builds) and every test
  // that needs an identity fails for a reason that has nothing to do with the code under test.
  //
  // Do NOT force `-allowProvisioningUpdates` here. These suites build for the SIMULATOR (or
  // `platform=macOS` build-only), which signs from the .entitlements file plus the development cert
  // and needs no provisioning PROFILE. With the flag, xcodebuild instead makes a headless round-trip
  // to the Apple Developer portal authenticated by the INTERACTIVE signed-in Apple ID session; when
  // that session needs a 2FA refresh it cannot do so headlessly, and Xcode invalidates and DROPS the
  // account — the "running QA signs me out of Xcode / No Accounts" bug. Only opt into provisioning
  // updates when an App Store Connect API key is present, so the interactive session is never spent.
  const ascKey = process.env.ASC_API_KEY_PATH && process.env.ASC_API_KEY_ID
    && process.env.ASC_API_ISSUER_ID;
  // A machine with no signing identity (a GitHub runner, the QA guest) sets SOREN_ADHOC_SIGN=1: a simulator doesn't check
  // provisioning, it only needs the entitlements embedded, which ad-hoc signing (identity "-") does.
  const adhoc = suite.signing?.team && !isMac && env.SOREN_ADHOC_SIGN === '1';
  const signArgs = adhoc ? ['CODE_SIGN_IDENTITY=-', 'CODE_SIGNING_REQUIRED=NO', 'CODE_SIGNING_ALLOWED=YES'] : suite.signing?.team
    ? [`DEVELOPMENT_TEAM=${suite.signing.team}`, 'CODE_SIGN_STYLE=Automatic',
       ...(ascKey
         ? ['-allowProvisioningUpdates',
            '-authenticationKeyPath', process.env.ASC_API_KEY_PATH,
            '-authenticationKeyID', process.env.ASC_API_KEY_ID,
            '-authenticationKeyIssuerID', process.env.ASC_API_ISSUER_ID]
         : [])]
    : ['CODE_SIGNING_ALLOWED=NO'];
  // `action: 'build'` compiles the scheme without running a test action — the right gate for a
  // scheme that has no XCTest target (e.g. a native app whose logic is covered by the core suite).
  // A missing test action otherwise fails as "scheme not configured for the test action".
  const action = suite.action === 'build' ? 'build' : 'test';
  // Test runs collect code coverage (line coverage per target, read back from the .xcresult
  // below) unless a suite opts out with coverage: false.
  const wantCoverage = action === 'test' && suite.coverage !== false;
  const resultBundle = wantCoverage ? join(derivedDataPath(suite, ctx), `soren-${Date.now()}.xcresult`) : null;
  // After the last test, xcodebuild may run `simctl diagnose` on the simulator (log archive,
  // launchd / RunningBoard / render-server state, every device's crash reports) to attach to the
  // result bundle — on PASSING runs too. On a loaded Mac that gather never finishes and xcodebuild
  // waits out its full 600 s timeout ("Failure collecting diagnostics from simulator: Timed out
  // after 600.0 seconds"), then reports ** TEST SUCCEEDED ** anyway: a 5-minute suite took 15.
  // Nothing here reads those diagnostics, so skip them; a suite debugging a flaky failure can set
  // `collectTestDiagnostics: 'on-failure'` to get Xcode's default back.
  const diagArgs = action === 'test' && !(suite.extraArgs || []).includes('-collect-test-diagnostics')
    ? ['-collect-test-diagnostics', suite.collectTestDiagnostics || 'never'] : [];
  const args = [action, projFlag, projPath, '-scheme', suite.scheme, '-destination', (simVm && action === 'build') ? buildDestination : destination,
    ...signArgs, '-derivedDataPath', derivedDataPath(suite, ctx), ...diagArgs,
    ...(wantCoverage ? ['-enableCodeCoverage', 'YES', '-resultBundlePath', resultBundle] : [])]
    .filter(Boolean);
  // xcodebuild runs test classes on cloned simulators in parallel by default: a few "Clone N of <device>"
  // simulators per run, each a full set of launchd_sim processes, which with several suites and other
  // lanes in flight put a dozen-plus simulators in memory and starved the Mac. One simulator, one test
  // process at a time unless a suite asks for parallelism itself (suite.extraArgs, suite.parallelTesting).
  if (action === 'test' && !suite.parallelTesting && !(suite.extraArgs || []).includes('-parallel-testing-enabled')) {
    args.push('-parallel-testing-enabled', 'NO', '-maximum-concurrent-test-simulator-destinations', '1');
  }
  if (suite.extraArgs) args.push(...suite.extraArgs);
  ctx.log?.(`derivedDataPath: ${args[args.indexOf('-derivedDataPath') + 1]}`);
  let vmUnreachable = false, waitMs = 0;
  const direct = () => capture('xcodebuild', args, { cwd: abs(ctx.root, suite.cwd), env }, ctx);
  const inTwoSteps = async () => {
    const dd = derivedDataPath(suite, ctx);
    // CI jobs that share one compile: SOREN_BUILD_ONLY=1 stops after the build, and SOREN_PREBUILT=1 tests the products that
    // another job of the same `buildGroup` left in this derived data folder.
    const given = env.SOREN_PREBUILT === '1' && !!qaVm.findXctestrun(dd, suite.scheme);
    if (env.SOREN_PREBUILT === '1') ctx.log?.(given ? 'using the build an earlier job made' : 'no earlier build here, building');
    const built = given ? { code: 0, out: '' } : await capture('xcodebuild', qaVm.hostBuildArgs({ projFlag, projPath, scheme: suite.scheme, destination: genericSimulator(destination), signArgs, dd, coverage: wantCoverage, extraArgs: buildOnlyArgs(suite.extraArgs) }), { cwd: abs(ctx.root, suite.cwd), env }, ctx);
    const xctestrun = qaVm.findXctestrun(dd, suite.scheme);
    if (built.code !== 0 || !xctestrun) return { code: built.code || 1, out: built.out + (xctestrun ? '' : '\nno .xctestrun produced by build-for-testing\n') };
    if (env.SOREN_BUILD_ONLY === '1') return { code: 0, out: built.out + '\n** TEST SUCCEEDED **\n' };
    const dev = bootSimulator();
    if (dev) spawnSync('xcrun', ['simctl', 'bootstatus', dev], { encoding: 'utf8', env, timeout: 600_000 });
    await settle(ctx);
    const own = suite.extraArgs || [];
    // `warmup`: tests run once beforehand to wake a simulator service whose very first call can hang on a machine this
    // small (StoreKit testing's daemon). Their result is thrown away; the suite then runs every test, these included.
    for (const id of suite.warmup || []) {
      const w = await capture('xcodebuild', ['test-without-building', '-xctestrun', xctestrun, '-destination', destination, `-only-testing:${id}`, '-parallel-testing-enabled', 'NO',
        '-collect-test-diagnostics', 'never', '-test-timeouts-enabled', 'YES', '-default-test-execution-time-allowance', '60'], { cwd: abs(ctx.root, suite.cwd), env }, { ...ctx, quiet: true });
      ctx.log?.(`warm-up ${id}: ${w.code === 0 ? 'answered' : 'did not answer, its service was restarted'}`);
    }
    const t = await capture('xcodebuild', ['test-without-building', '-xctestrun', xctestrun, '-destination', destination, ...diagArgs,
      ...(wantCoverage ? ['-enableCodeCoverage', 'YES', '-resultBundlePath', resultBundle] : []),
      ...(own.includes('-parallel-testing-enabled') || suite.parallelTesting ? [] : ['-parallel-testing-enabled', 'NO', '-maximum-concurrent-test-simulator-destinations', '1']),
      // A test that hangs is named and fails after ten minutes, instead of using up the whole job in silence.
      ...(own.includes('-test-timeouts-enabled') ? [] : ['-test-timeouts-enabled', 'YES', '-default-test-execution-time-allowance', '600']),
      ...runOnlyArgs(own)], { cwd: abs(ctx.root, suite.cwd), env }, ctx);
    const text = t.out.replace(/\*\* TEST EXECUTE (SUCCEEDED|FAILED) \*\*/g, '** TEST $1 **');
    const r = qaVm.failIfNoTests(t.code, text, xcodeTestCounts(text));
    return { code: r.code, out: built.out + r.out };
  };
  let { code, out } = useVm ? { code: 0, out: '' } : buildFirst ? await inTwoSteps() : await direct();
  if (useVm) {
    const dd = derivedDataPath(suite, ctx);
    const vmCfg = qaVm.resolveVmConfig(suite.vm, process.env);
    const buildArgs = qaVm.hostBuildArgs({ projFlag, projPath, scheme: suite.scheme, destination: buildDestination, signArgs, dd, coverage: wantCoverage, extraArgs: suite.buildGroup ? buildOnlyArgs(suite.extraArgs) : suite.extraArgs });
    ctx.log?.(reuse ? `VM mode: using the build "${suite.buildGroup}" that ${reuse.suite} made earlier in this run` : 'VM mode: building for testing on this Mac, tests run in the QA VM');
    const tBuild = Date.now();
    const built = reuse ? { code: 0, out: '' } : await capture('xcodebuild', buildArgs, { cwd: abs(ctx.root, suite.cwd), env }, ctx);
    if (!reuse) ctx.log?.(`VM timing: host build-for-testing took ${Math.round((Date.now() - tBuild) / 1000)}s`);
    const xctestrun = reuse ? reuse.xctestrun : qaVm.findXctestrun(dd, suite.scheme);
    if (groupKey && !reuse && built.code === 0 && xctestrun) groupBuilds.set(groupKey, { suite: suite.name, xctestrun, state: treeState(ctx.root) });
    if (built.code !== 0 || !xctestrun) {
      code = built.code || 1; out = built.out + (xctestrun ? '' : '\nno .xctestrun produced by build-for-testing\n');
    } else {
      const g = await qaVm.runInGuest({ cfg: vmCfg, dd, sourceDir: resolve(ctx.root || "."), xctestrun, selection: qaVm.guestSelectionArgs(suite.extraArgs),
        diagMode: suite.collectTestDiagnostics || 'never', destination: simVm ? destination : undefined, coverage: wantCoverage, resultBundle, label: `${ctx.project}/${suite.name}`, ctx });
      code = g.code; vmUnreachable = !!g.unreachable; waitMs = g.waitMs || 0;
      // test-without-building ends with `** TEST EXECUTE SUCCEEDED **` (not `** TEST SUCCEEDED **`); normalise so the
      // result logic below reads one marker.
      out = built.out + maskText(g.out, ctx.mask).replace(/\*\* TEST EXECUTE (SUCCEEDED|FAILED) \*\*/g, '** TEST $1 **');
      // A green run that executed nothing (a stale or wrong -only-testing filter) must not read as a pass.
      if (!g.unreachable) ({ code, out } = qaVm.failIfNoTests(code, out, xcodeTestCounts(out)));
    }
  }
  // A simulator that an earlier run left wedged (a SpringBoard dialog up, FrontBoard "Busy") refuses
  // to launch the test runner — "Application failed preflight checks" — before a single test runs.
  // That says nothing about the code under test: reboot the device once and run again.
  // The same goes for a runner killed while it bootstraps on a just-booted device ("Early unexpected
  // exit, operation never finished bootstrapping … crashed with signal term while preparing to run
  // tests" — seen on a freshly created simulator's first boot).
  const runnerRefused = /failed preflight checks|Failed to install or launch the test runner|operation never finished bootstrapping/.test(out);
  if (!isMac && !useVm && !buildFirst && action === 'test' && code !== 0 && runnerRefused) {
    const dev = /(?:name|id)=([^,]+)/.exec(destination)?.[1];
    if (dev) {
      ctx.log?.(`test runner refused to launch on ${dev} — rebooting the simulator and retrying once`);
      spawnSync('xcrun', ['simctl', 'shutdown', dev], { encoding: 'utf8', env });
      spawnSync('xcrun', ['simctl', 'boot', dev], { encoding: 'utf8', env });
      spawnSync('xcrun', ['simctl', 'bootstatus', dev], { encoding: 'utf8', env, timeout: 300000 });
      // The refused attempt already created the result bundle, and xcodebuild will not overwrite
      // one: the retry would die at once with exit 64, "Existing file at -resultBundlePath" —
      // turning a recoverable wedged simulator into a usage error.
      if (resultBundle) rmSync(resultBundle, { recursive: true, force: true });
      ({ code, out } = await capture('xcodebuild', args, { cwd: abs(ctx.root, suite.cwd), env }, ctx));
    }
  }
  const ms = Date.now() - t0 - waitMs;   // the time spent waiting for another suite's turn is reported on its own
  shutdownIfBootedHere();
  if (vmUnreachable) return { name: suite.name, ok: false, ms, summary: 'QA VM unreachable (not a test failure)', output: out, vmUnreachable: true, ...(waitMs ? { waitMs } : {}) };
  if (action === 'build') {
    const built = code === 0 && /\*\* BUILD SUCCEEDED \*\*/.test(out);
    return { name: suite.name, ok: built, ms, summary: built ? 'BUILD SUCCEEDED' : `build failed (exit ${code})`, output: out };
  }
  const succeeded = /\*\* TEST SUCCEEDED \*\*/.test(out);
  const failedMark = /\*\* TEST FAILED \*\*/.test(out);
  const ok = code === 0 && succeeded && !failedMark;
  const counts = xcodeTestCounts(out);
  // xcodeTestCounts reads the LAST `Executed N tests` line, which is only the final test bundle's:
  // a red UI bundle followed by a green unit bundle reads "378 tests, 0 failed" under a FAILED
  // suite. xcodebuild's closing `Failing tests:` block names every
  // failure, so a red run reports those names and never claims fewer failures than it lists.
  const failing = [...new Set(((/Failing tests:\n((?:[ \t]+\S.*\n?)+)/.exec(out) || [])[1] || '').split('\n').map((l) => l.trim()).filter(Boolean))];
  const failNote = !ok && failing.length ? ` · FAILING: ${failing.slice(0, 3).join(', ')}${failing.length > 3 ? ` +${failing.length - 3} more` : ''}` : '';
  const summary = (counts ? `${counts.total} tests, ${Math.max(counts.failed, failing.length)} failed` : (ok ? 'TEST SUCCEEDED' : (failedMark ? 'TEST FAILED' : `exit ${code}`))) + failNote;
  // `prefs.coverageExclude` in ~/.soren/config.json leaves targets out of every suite's figure: a
  // shared or vendored library the apps link is not the app's own code, and drags the figure down
  // under floors set on app-only numbers.
  const globalExclude = [].concat((await loadRegistry()).prefs?.coverageExclude || []);
  const coverage = resultBundle ? xcodeCoverage(resultBundle, env, [...globalExclude, ...[].concat(suite.coverageExclude || [])],
    { linesOut: join(CONFIG_DIR, 'lines', slug(ctx.project), `${slug(suite.name)}.json`) }) : null;
  // SOREN_KEEP_RESULTS=1 keeps the .xcresult (its path is logged) for per-file coverage digging:
  // `xcrun xccov view --report <bundle>`, or `xcrun xcresulttool merge` across suites.
  // A FAILED run always keeps its bundle: it is the only record of which assertion failed and why
  // (a failure often cannot be diagnosed once the bundle is deleted).
  if (resultBundle && (process.env.SOREN_KEEP_RESULTS || !ok)) ctx.log?.(`kept result bundle: ${resultBundle}`);
  else if (resultBundle) try { rmSync(resultBundle, { recursive: true, force: true }); } catch { /* best effort */ }
  // `coverageFloor` (percent): a green run whose line coverage fell below it fails, so coverage
  // can't silently drop. A run with no coverage figure (build problem) is not judged by it.
  const floor = Number(suite.coverageFloor);
  const belowFloor = ok && floor > 0 && coverage && coverage.percent < floor;
  const finalSummary = coverage ? `${summary} · ${coverage.percent}% lines` : summary;
  return { name: suite.name, ok: ok && !belowFloor, ms,
    ...(waitMs ? { waitMs } : {}),
    summary: belowFloor ? `${finalSummary} · BELOW FLOOR ${floor}%` : finalSummary, output: out, ...(coverage ? { coverage } : {}) };
}

// Line coverage from an .xcresult: the app's own targets only (test bundles, test hosts' helpers
// and third-party package products are left out), as covered/executable lines plus a per-target
// breakdown. Null when xccov can't read a report (no tests ran, coverage disabled).
// `exclude` (a suite's `coverageExclude`): target names (strings or regexes) measured by another suite —
// a shared Swift package the app links, say, whose own `swift test` suite reports its coverage.
// Per-line coverage of one suite, kept beside its headline figure so Hopps can UNION suites: the iOS unit suite
// and the macOS unit suite cover overlapping code, and "best single suite per target" understates the app.
// { targets: { <name>: { files: { <path>: { h: <sha1 of the file>, e: "1-5,9", c: "1-3" } } } } }; `h` lets the
// reader refuse to combine two suites' lines when the file changed between their runs.
function ranges(nums) {
  const out = []; let a = null, b = null;
  for (const n of nums) {
    if (a === null) { a = b = n; } else if (n === b + 1) { b = n; } else { out.push(a === b ? `${a}` : `${a}-${b}`); a = b = n; }
  }
  if (a !== null) out.push(a === b ? `${a}` : `${a}-${b}`);
  return out.join(',');
}
function writeLineCoverage(bundle, env, report, keptTargets, vendored, out) {
  const r = spawnSync('xcrun', ['xccov', 'view', '--archive', '--json', bundle], { encoding: 'utf8', env, maxBuffer: 1 << 30 });
  const lines = JSON.parse(r.stdout);
  const kept = new Set(keptTargets.map((t) => t.name));
  const result = { endedAt: new Date().toISOString(), targets: {} };
  for (const t of report.targets || []) {
    if (!kept.has(t.name)) continue;
    const name = t.name.replace(/\.(app|framework|appex|dylib)$/, '');
    const files = (result.targets[name] ||= { files: {} }).files;
    for (const f of t.files || []) {
      if (vendored.test(f.path || '') || !lines[f.path]) continue;
      const ex = [], cv = [];
      for (const l of lines[f.path]) if (l.isExecutable) { ex.push(l.line); if (l.executionCount > 0) cv.push(l.line); }
      if (!ex.length) continue;
      let h = ''; try { h = createHash('sha1').update(readFileSync(f.path)).digest('hex').slice(0, 12); } catch { /* file gone */ }
      files[f.path] = { h, e: ranges(ex), c: ranges(cv) };
    }
  }
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result));
}

export function xcodeCoverage(bundle, env = process.env, exclude = [], { linesOut } = {}) {
  if (!existsSync(bundle)) return null;
  const r = spawnSync('xcrun', ['xccov', 'view', '--report', '--json', bundle], { encoding: 'utf8', env, maxBuffer: 1 << 28 });
  let j; try { j = JSON.parse(r.stdout); } catch { return null; }
  const skip = [].concat(exclude || []).map((e) => (e instanceof RegExp ? e : new RegExp(`^${String(e).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\.(framework|dylib))?$`)));
  // Vendored third-party code (a Vendored/ThirdParty/Pods dir, a checked-out package) is not the app's own code:
  // subtract its files from whatever target compiled them in, so it never counts for or against the app.
  const VENDORED = /\/(Vendored?|ThirdParty|third[_-]party|Pods|Carthage|SourcePackages|\.build\/checkouts)\//i;
  const targets = (j.targets || []).map((t) => {
    const files = (t.files || []).filter((f) => VENDORED.test(f.path || ''));
    if (!files.length) return t;
    return { ...t, executableLines: t.executableLines - files.reduce((a, f) => a + f.executableLines, 0), coveredLines: t.coveredLines - files.reduce((a, f) => a + f.coveredLines, 0) };
  }).filter((t) => t.executableLines > 0 && !/Tests?(\.xctest)?$|UITests|\.xctest$|^(Swift|Cxx)|Tests?Support/i.test(t.name)
    && !skip.some((re) => re.test(t.name)));
  const covered = targets.reduce((a, t) => a + t.coveredLines, 0), executable = targets.reduce((a, t) => a + t.executableLines, 0);
  if (!executable) return null;
  if (linesOut) { try { writeLineCoverage(bundle, env, j, targets, VENDORED, linesOut); } catch { /* the headline figure never depends on this */ } }
  return { percent: Math.round((covered / executable) * 1000) / 10, covered, executable,
    targets: targets.map((t) => ({ name: t.name.replace(/\.(app|framework|appex|dylib)$/, ''), covered: t.coveredLines, executable: t.executableLines })) };
}

// Executed / failed counts from xcodebuild test output, or null when neither framework printed a
// summary. XCTest prints `Executed N tests, with [K tests skipped and ]M failures` (the last such line is the overall
// total); Swift Testing prints its own `Test run with N tests in K suites passed|failed after … [with
// M issues]` line — XCTest then reports `Executed 0 tests`, so the two are summed. The Swift Testing
// line's leading glyph varies (✔/✘/━ or a private-use SF Symbol), so it isn't matched. Known issues
// don't fail a run, so they aren't counted as failures — whether alone (`with 2 known issues`) or
// folded into the total (`with 4 issues (including 1 known issue)`).
// Display only: pass/fail stays on ** TEST SUCCEEDED ** / ** TEST FAILED **.
function xcodeTestCounts(out) {
  const lines = out.split('\n').reverse();
  // `with N tests skipped and M failures` when anything was skipped (XCTSkip) — without that
  // alternative a mixed bundle reported only its Swift Testing count ("1 tests, 0 failed" for a
  // 1583-test XCTest run with a real failure).
  const xc = /Executed (\d+) tests?, with (?:\d+ tests? skipped and )?(\d+) failures?/.exec(lines.find((l) => /Executed \d+ test/.test(l)) || '');
  const stLine = lines.find((l) => /Test run with \d+ tests?\b.* (?:passed|failed) after/.test(l)) || '';
  const st = /Test run with (\d+) tests?/.exec(stLine);
  if (!xc && !st) return null;
  const issues = Number(/with (\d+) issues?/.exec(stLine)?.[1] || 0);
  const known = Number(/including (\d+) known issues?/.exec(stLine)?.[1] || 0);
  const total = Number(xc?.[1] || 0) + Number(st?.[1] || 0);
  const failed = Number(xc?.[2] || 0) + Math.max(0, issues - known);
  return { total, failed };
}
runXcodebuild.ready = (suite) => {
  if (spawnSync('xcodebuild', ['-version'], { encoding: 'utf8' }).status !== 0) return { ok: false, detail: 'xcodebuild unavailable' };
  if (suite.platform === 'macos') return { ok: true, detail: suite.vm ? 'macOS destination, tests in the QA VM' : 'macOS destination' };
  return simAvailable();
};

// gradle — Android unit tests + optional connected (instrumented) tests.
//   { cwd('android'), unit('testDebugUnitTest'), connected?('connectedDebugAndroidTest'),
//     javaHome?, androidHome?, avd?($SOREN_ANDROID_AVD, else the first installed), gradlew?('./gradlew'),
//     bootEmulator?(true), stopEmulator?(false), bootTimeoutMs?(180000) }
// Always exports a pinned JAVA_HOME + ANDROID_HOME + PATH. Sweeps iCloud conflict
// copies (incl. build/ .dex) before building. For `connected`: reuses a running
// emulator, else boots `avd` and waits for full boot; skips (never hangs) if it
// can't. Leaves the emulator running by default (fast reruns).
// Connected (emulator) runs take a Hank `emu` slot; plain unit runs don't need one.
function runGradle(suite, ctx) {
  return suite.connected && suite.bootEmulator !== false ? withHankLease('emu', { log: ctx.log }, () => runGradleInner(suite, ctx)) : runGradleInner(suite, ctx);
}
async function runGradleInner(suite, ctx) {
  const t0 = Date.now();
  const cwd = abs(ctx.root, suite.cwd || 'android');
  const gradlew = suite.gradlew || './gradlew';
  if (!existsSync(join(cwd, basename(gradlew)))) {
    return { name: suite.name, ok: false, ms: 0, skipped: true, summary: `no ${gradlew} in ${cwd}`, output: '' };
  }
  // #1 build-reliability fix: clear iCloud conflict copies (break dex-merge).
  sweepConflictCopies(cwd, ctx.quiet ? null : ctx.log);

  const env = androidEnv({ ...ctx.env, ...(suite.env || {}) }, suite);
  const home = androidHomeOf(suite);
  ctx.log?.(`JAVA_HOME=${env.JAVA_HOME || '(unset)'}  ANDROID_HOME=${env.ANDROID_HOME || '(unset)'}`);

  const tasks = [].concat(suite.unit || 'testDebugUnitTest');   // a task or a list (e.g. + ':shared:test' for a JVM module)
  let connectedNote = '';
  if (suite.connected) {
    if (suite.bootEmulator === false) {
      const emu = runningEmulator(home);
      if (emu) { tasks.push(suite.connected); ctx.log?.(`emulator ${emu} up — including ${suite.connected}`); }
      else { connectedNote = ' (connected skipped — no emulator, bootEmulator=false)'; ctx.log?.('no emulator & bootEmulator=false — skipping connected'); }
    } else {
      const boot = await ensureEmulator(suite, ctx);
      if (boot.ok) { tasks.push(suite.connected); ctx.log?.(`emulator ${boot.serial} ready (${boot.detail}) — including ${suite.connected}`); }
      else { connectedNote = ` (connected skipped — ${boot.detail})`; ctx.log?.(`could not boot emulator — skipping connected: ${boot.detail}`); }
    }
  }

  let { code, out } = await capture(gradlew, tasks, { cwd, env }, ctx);
  // ddmlib gives a busy emulator a few seconds to answer `getprop`; when the host is loaded
  // (a simulator suite just ran, an e2e fleet is winding down) it times out, declares the only
  // device "not compatible", and the connected task fails having run ZERO tests. That is a
  // host-load artefact, not a test result — wait for the device to answer, then retry once.
  if (code !== 0 && /No compatible devices connected|TimeoutException getting properties/.test(out)) {
    const serial = runningEmulator(home);
    ctx.log?.(`connected tests could not read device properties (host busy) — settling, then retrying once`);
    for (let i = 0; i < 6; i++) {
      await new Promise((r) => setTimeout(r, 10_000));
      const probe = serial ? spawnSync(adbPath(home), ['-s', serial, 'shell', 'getprop', 'sys.boot_completed'], { encoding: 'utf8', env, timeout: 5000 }) : null;
      if (probe && probe.status === 0 && /1/.test(probe.stdout || '')) break;
    }
    const again = await capture(gradlew, tasks, { cwd, env }, ctx);
    code = again.code; out = out + '\n--- retry ---\n' + again.out;
  }
  const ms = Date.now() - t0;

  // Optionally shut the emulator down (default: leave it up for faster reruns).
  if (suite.stopEmulator) {
    const serial = runningEmulator(home);
    if (serial) { ctx.log?.(`stopping emulator ${serial} (stopEmulator=true)`); spawnSync(adbPath(home), ['-s', serial, 'emu', 'kill'], { encoding: 'utf8', env }); }
  }

  const ok = code === 0 && /BUILD SUCCESSFUL/.test(out);
  // Count tests from gradle's own lines: JVM unit prints "N tests completed[, M
  // failed]"; the instrumented runner prints "Finished N tests on <AVD>". Sum
  // both; fall back to BUILD SUCCESSFUL/FAILED when neither is present (e.g. all
  // tasks UP-TO-DATE/FROM-CACHE so no count is emitted).
  let total = 0, failed = 0, seen = false;
  for (const m of out.matchAll(/(\d+) tests? completed(?:, (\d+) failed)?/g)) {
    total += Number(m[1]); failed += Number(m[2] || 0); seen = true;
  }
  for (const m of out.matchAll(/Finished (\d+) tests? on /g)) {
    total += Number(m[1]); seen = true;
  }
  for (const m of out.matchAll(/(\d+) tests? failed/g)) failed += Number(m[1]);
  // Prefer the unit tasks' JUnit XML (counts even when the tasks were UP-TO-DATE); keep the
  // instrumented runner's "Finished N tests" count from the log on top.
  const xml = gradleXmlCounts(cwd, [].concat(suite.unit || 'testDebugUnitTest'), ok ? 0 : t0);
  if (xml) {
    // The log's "N tests failed" lines cover unit AND connected failures; the XML only unit ones.
    total = xml.total; failed = Math.max(xml.failed, failed); seen = true;
    for (const m of out.matchAll(/Finished (\d+) tests? on /g)) total += Number(m[1]);
  }
  let summary;
  if (seen) summary = `${total} tests, ${failed} failed`;
  else summary = /BUILD SUCCESSFUL/.test(out) ? 'BUILD SUCCESSFUL' : (/BUILD FAILED/.test(out) ? 'BUILD FAILED' : `exit ${code}`);
  const coverage = outputCoverage(out);
  if (coverage) summary += ` · ${coverage.percent}% lines`;
  return { name: suite.name, ok, ms, summary: summary + connectedNote, output: out, ...(coverage ? { coverage } : {}) };
}
runGradle.ready = (suite, ctx) => {
  const cwd = abs(ctx.root, suite.cwd || 'android');
  const gw = join(cwd, basename(suite.gradlew || './gradlew'));
  if (!existsSync(gw)) return { ok: false, detail: `missing ${suite.gradlew || './gradlew'}` };
  const jhome = javaHomeOf(suite);
  const home = androidHomeOf(suite);
  const java = spawnSync(javaBin(jhome), ['-version'], { encoding: 'utf8' });
  const jv = (java.stderr || java.stdout || '').split('\n')[0];
  const okJava = java.status === 0 && /version/i.test(jv);
  const avds = home ? listAvds(home) : [];
  const emu = runningEmulator(home);
  const parts = [okJava ? jv.replace(/"/g, '') : 'java 17 not found'];
  if (home) parts.push(`SDK ${home.replace(/^.*\//, '')}`);
  if (suite.connected) {
    if (emu) parts.push(`emulator ${emu} up`);
    else if (avds.includes(pickAvd(suite, avds))) parts.push(`AVD ${pickAvd(suite, avds)} ready to boot`);
    else parts.push('no emulator/AVD (connected will skip)');
  }
  const ok = okJava && !!home && existsSync(adbPath(home));
  return { ok, detail: parts.join(' · ') };
};

// utm — launch a UTM VM (and optionally run an in-guest smoke command over ssh).
//   { vm:'<uuid-or-name>', utmctl?, guest?:{ host, user?, port?(22), cmd, timeoutMs? },
//     bootTimeoutMs?(120000) }
// Robust: if utmctl or the VM is missing, SKIP with a clear message (never hang).
// Reuses an already-started VM. With no `guest`, success = "VM launched" (honestly
// labelled — no in-guest test wired yet).
async function runUtm(suite, ctx) {
  const t0 = Date.now();
  const utmctl = utmctlOf(suite);
  const vm = suite.vm;
  if (!vm) return { name: suite.name, ok: false, ms: 0, summary: 'no `vm` set in suite config', output: '' };
  if (utmctl === 'utmctl' && !existsSync('/Applications/UTM.app')) {
    return { name: suite.name, ok: false, ms: 0, skipped: true, summary: 'UTM not installed (utmctl not found)', output: '' };
  }
  const rows = utmList(utmctl);
  if (!rows) return { name: suite.name, ok: false, ms: 0, skipped: true, summary: 'utmctl list failed', output: '' };
  const found = findVm(rows, vm);
  if (!found) {
    return { name: suite.name, ok: false, ms: 0, skipped: true, summary: `VM "${vm}" not in utmctl list`, output: `available:\n${rows.map((r) => `  ${r.uuid}  ${r.status}  ${r.name}`).join('\n')}` };
  }
  const target = found.uuid; // always drive by UUID (name may be ambiguous)
  let out = `VM ${found.name} (${target})\n`;

  let status = utmStatus(utmctl, target);
  if (status === 'started') {
    ctx.log?.(`VM ${found.name} already started — reusing`);
    out += 'already started\n';
  } else {
    ctx.log?.(`starting VM ${found.name} (${target})…`);
    const s = spawnSync(utmctl, ['start', target], { encoding: 'utf8' });
    out += (s.stdout || '') + (s.stderr || '');
    if (s.status !== 0) {
      return { name: suite.name, ok: false, ms: Date.now() - t0, summary: `utmctl start failed (exit ${s.status})`, output: out };
    }
    const deadline = Date.now() + (suite.bootTimeoutMs || 120000);
    status = utmStatus(utmctl, target);
    while (status !== 'started' && Date.now() < deadline) {
      await sleep(2000);
      status = utmStatus(utmctl, target);
    }
    if (status !== 'started') {
      return { name: suite.name, ok: false, ms: Date.now() - t0, summary: `VM did not reach "started" (last: ${status || 'unknown'})`, output: out };
    }
    ctx.log?.(`VM ${found.name} status=started`);
    out += 'status=started\n';
  }

  // Optional in-guest smoke command over ssh.
  if (suite.guest && suite.guest.cmd) {
    const g = suite.guest;
    const dest = `${g.user ? `${g.user}@` : ''}${g.host}`;
    const args = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `ConnectTimeout=${Math.round((g.timeoutMs || 60000) / 1000)}`];
    if (g.port) args.push('-p', String(g.port));
    args.push(dest, g.cmd);
    ctx.log?.(`running in-guest smoke: ssh ${dest} "${g.cmd}"`);
    const { code, out: gout } = await capture('ssh', args, { env: ctx.env }, ctx);
    out += `\n--- in-guest ssh (exit ${code}) ---\n${gout}`;
    const ok = code === 0;
    if (!suite.keepRunning) await utmStop(utmctl, target, ctx);
    return { name: suite.name, ok, ms: Date.now() - t0, summary: ok ? 'VM started · in-guest smoke passed' : `VM started · in-guest smoke FAILED (exit ${code})`, output: out };
  }

  // A launch-only VM has proven what it can prove once it reaches "started"; left running it
  // just burns cores under whatever runs next (two idle VMs can starve an e2e fleet).
  // Stop it unless asked to keep it.
  const stopped = suite.keepRunning ? 'kept running' : await utmStop(utmctl, target, ctx);
  return { name: suite.name, ok: true, ms: Date.now() - t0, summary: `launched (${stopped}), no in-guest test configured yet`, output: out };
}
async function utmStop(utmctl, target, ctx) {
  const s = spawnSync(utmctl, ['stop', target], { encoding: 'utf8', timeout: 30000 });
  if (s.status !== 0 && !/Timed out waiting for RPC/.test((s.stderr || '') + (s.stdout || ''))) {
    ctx.log?.(`utmctl stop ${target} exit ${s.status} — VM left as is`);
    return 'stop failed';
  }
  const deadline = Date.now() + 90000;
  let status = utmStatus(utmctl, target);
  while (status !== 'stopped' && Date.now() < deadline) { await sleep(3000); status = utmStatus(utmctl, target); }
  if (status !== 'stopped') {
    // A guest that ignores the power-off event (it can sit busy for many minutes)
    // gets its process killed — it is a launch-only acceptance VM, not a pet.
    ctx.log?.(`VM ${target} still "${status}" 90 s after power-off — killing the VM process`);
    spawnSync(utmctl, ['stop', '--kill', target], { encoding: 'utf8', timeout: 30000 });
    const hard = Date.now() + 30000;
    while (status !== 'stopped' && Date.now() < hard) { await sleep(3000); status = utmStatus(utmctl, target); }
  }
  ctx.log?.(`VM ${target} ${status === 'stopped' ? 'stopped' : `still "${status}" after stop + kill`}`);
  return status === 'stopped' ? 'then stopped' : `stop requested, last "${status}"`;
}
runUtm.ready = (suite) => {
  const utmctl = utmctlOf(suite);
  if (utmctl === 'utmctl' && !existsSync('/Applications/UTM.app')) return { ok: false, detail: 'UTM not installed (utmctl not found)' };
  const rows = utmList(utmctl);
  if (!rows) return { ok: false, detail: 'utmctl list failed' };
  const found = findVm(rows, suite.vm);
  if (!found) return { ok: false, detail: `VM "${suite.vm}" not found (have: ${rows.map((r) => r.name).join(', ') || 'none'})` };
  const guest = suite.guest && suite.guest.cmd ? ` · guest smoke via ssh ${suite.guest.host}` : ' · launch-only (no in-guest test yet)';
  return { ok: true, detail: `${found.name} [${found.status}]${guest}` };
};

// node-check — `node --check` a set of files (glob-lite: dir → *.js|*.mjs).
//   { files: ['ui/app.js', 'ui/'] }
async function runNodeCheck(suite, ctx) {
  const t0 = Date.now();
  const targets = [];
  for (const f of (suite.files || [])) {
    const p = abs(ctx.root, f);
    if (!existsSync(p)) { targets.push({ p, missing: true }); continue; }
    let isDir = false;
    try { isDir = readdirSync(p) && true; } catch { isDir = false; }
    if (isDir) {
      for (const e of readdirSync(p)) if (/\.(mjs|js)$/.test(e)) targets.push({ p: join(p, e) });
    } else targets.push({ p });
  }
  let out = '', ok = true, n = 0, bad = 0;
  for (const t of targets) {
    n++;
    if (t.missing) { out += `MISSING ${t.p}\n`; ok = false; bad++; continue; }
    const r = spawnSync('node', ['--check', t.p], { encoding: 'utf8' });
    if (r.status === 0) out += `ok      ${t.p}\n`;
    else { out += `SYNTAX  ${t.p}\n${r.stderr}\n`; ok = false; bad++; }
  }
  out = maskText(out, ctx.mask);
  if (!ctx.quiet) for (const line of out.split('\n')) if (line) ctx.log?.(line);
  return { name: suite.name, ok, ms: Date.now() - t0, summary: `${n} file(s), ${bad} bad`, output: out };
}
runNodeCheck.ready = () => ({ ok: true, detail: 'node --check' });

// Registry: type → runner. Adding a type is a one-line change here.
export const RUNNERS = {
  cmd: runCmd,
  web: runCmd,               // generic web suite = raw command, for now
  cargo: runCargo,
  'xcodebuild-test': runXcodebuild,
  gradle: runGradle,
  utm: runUtm,
  'node-check': runNodeCheck,
  'nas-desktop': createNasRunner({ streamMasker, outputTestCounts, outputCoverage }),
  hank: runHank,
};

export function getRunner(type) {
  const r = RUNNERS[type];
  if (!r) throw new Error(`unknown suite type "${type}". Known: ${Object.keys(RUNNERS).join(', ')}`);
  return r;
}

export {
  simAvailable, runningEmulator, cargoEnv, maskText,
  androidHomeOf, javaHomeOf, javaBin, adbPath, emulatorPath, listAvds, androidEnv,
  utmctlOf, utmList, xcodeTestCounts, outputTestCounts, outputCoverage, gradleXmlCounts,
  sweepConflictCopies, streamMasker, ensurePrivateDir,
};
