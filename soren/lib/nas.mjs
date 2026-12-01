// `nas-desktop` suite type: run a project's checks in the signed-in desktop of a throwaway VM on the
// NAS, through nas-vm/nas-vm.sh. Prepare on this Mac → boot a fresh VM → copy files in → run → delete
// the VM. See docs/config.md.
//
// The NAS runs one VM at a time and other people and agents use it by hand, so every command here
// carries an owner token (SOREN_VM_OWNER). nas-vm.sh refuses to touch a VM that has another owner:
// this suite waits for a busy VM and can only ever delete the one it booted.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_DIR } from './config.mjs';

const NAS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'nas-vm');
const SCRIPT = join(NAS_DIR, 'nas-vm.sh');

// nas-vm.sh `status` exit codes (also what `up` returns when someone else's VM is up).
const BUSY = 75;
const NOT_BUILT = 3;
const NO_HOST = 2; // `status` with no Docker host configured
const NO_HOST_HELP = 'no Docker host for the NAS VMs: set `dockerHost` on the suite or SOREN_VM_DOCKER_HOST';

const MIN = 60_000;
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'unnamed';
const list = (v) => (v == null ? [] : [].concat(v));
const abs = (root, p) => (!p ? root : isAbsolute(p) ? p : join(root, p));

export function guestOs(desktop, nasDir = NAS_DIR) {
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(desktop || '')) return null;
  if (existsSync(join(nasDir, 'desktops', desktop))) return 'windows';
  if (existsSync(join(nasDir, 'desktops', `${desktop}.yaml`))) return 'linux';
  return null;
}

// Why a suite's config can't run, or null. Checked before anything is built or booted.
export function configError(suite, root) {
  if (!guestOs(suite.desktop)) return `unknown \`desktop\` "${suite.desktop || ''}" (see nas-vm/desktops/)`;
  const steps = list(suite.run);
  if (!steps.length) return 'no `run` set in suite config';
  if ([...steps, ...list(suite.setup)].some((s) => typeof s !== 'string' || !s.trim())) return '`run` and `setup` take command strings';
  if (guestOs(suite.desktop) === 'windows' && [...steps, ...list(suite.setup)].some((s) => /[\r\n]/.test(s))) {
    return 'a Windows command must be one line (use a list for several steps)';
  }
  for (const p of list(suite.put)) {
    if (!p?.from || !p?.to) return 'each `put` needs `from` and `to`';
    const win = guestOs(suite.desktop) === 'windows';
    // The destination is quoted into a guest shell command, so keep it to plain path characters.
    const okTo = win ? /^[A-Za-z]:\/[A-Za-z0-9 ._\/-]+[^\/]$/ : /^\/[A-Za-z0-9 ._\/-]+[^\/]$/;
    if (!okTo.test(p.to)) return `bad \`put\` destination "${p.to}" (want a full file path like ${win ? 'C:/Users/qa/app.exe' : '/tmp/app.tar.gz'})`;
  }
  return null;
}

export const missingPuts = (suite, root) => list(suite.put)
  .map((p) => abs(root, p.from))
  .filter((p) => { try { return !statSync(p).isFile(); } catch { return true; } });

export function createNasRunner({ streamMasker, outputTestCounts, outputCoverage, script = SCRIPT, pollMs = 20_000 }) {
  async function run(suite, ctx) {
    const t0 = Date.now();
    let out = '';
    const note = (m) => { out += `${m}\n`; ctx.log?.(m); };
    const done = (ok, summary, extra = {}) => ({ name: suite.name, ok, ms: Date.now() - t0, summary, output: out, ...extra });

    const bad = configError(suite, ctx.root);
    if (bad) return done(false, bad);

    const cwd = abs(ctx.root, suite.cwd);
    const children = new Set();
    // Each child leads its own process group, so a timeout also ends the docker/ssh under it.
    const killGroup = (child) => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ } };

    const exec = (cmd, args, { env, timeoutMs, dir, quiet = false } = {}) => new Promise((res) => {
      let text = '', timedOut = false, settled = false;
      let child;
      try { child = spawn(cmd, args, { cwd: dir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
      catch (e) { res({ code: 127, text: `spawn ${cmd} failed: ${e.message}\n`, timedOut }); return; }
      children.add(child);
      const timer = setTimeout(() => { timedOut = true; killGroup(child); }, timeoutMs);
      const emit = (s) => {
        if (!s) return;
        text += s;
        if (!quiet && !ctx.quiet) for (const line of s.split('\n')) if (line.trim()) ctx.log?.(line.replace(/\r$/, ''));
      };
      // A secret can arrive split across chunks, so each stream is masked with a holding buffer.
      const maskers = [child.stdout, child.stderr].map((stream) => {
        const m = streamMasker(ctx.mask);
        stream.setEncoding('utf8');
        stream.on('data', (d) => emit(m.push(d)));
        return m;
      });
      child.on('error', (e) => { text += `\n${cmd} error: ${e.message}\n`; });
      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        children.delete(child);
        for (const m of maskers) emit(m.flush());
        out += text;
        res({ code: timedOut ? 124 : (code ?? 1), text, timedOut });
      };
      child.on('close', finish);
    });

    // ---- prepare on this Mac, before holding the one VM --------------------------------------
    const hostEnv = { ...ctx.env, ...(suite.env || {}) };
    for (const line of list(suite.prepare)) {
      note(`prepare: ${line}`);
      const r = await exec('/bin/sh', ['-ec', line], { env: hostEnv, dir: cwd, timeoutMs: suite.prepareTimeoutMs || 60 * MIN });
      if (r.code !== 0) return done(false, r.timedOut ? 'prepare timed out' : `prepare failed (exit ${r.code})`);
      const why = /^.*?soren-skip: (.+?)\s*$/m.exec(r.text)?.[1];
      if (why) return done(false, `skipped — ${why}`, { skipped: true });
    }
    const missing = missingPuts(suite, ctx.root);
    if (missing.length) return done(false, `nothing to copy: ${missing[0]} is not a file`);

    // ---- one VM, ours only -------------------------------------------------------------------
    const os = guestOs(suite.desktop);
    const owner = `soren-${process.pid}-${randomBytes(4).toString('hex')}`;
    const stepTimeout = suite.timeoutMs || 60 * MIN;
    const vmEnv = {
      ...ctx.env,
      SOREN_VM_OWNER: owner,
      SOREN_VM_SESSION_TIMEOUT: String(Math.ceil(stepTimeout / 1000)),
      ...(suite.dockerHost ? { SOREN_VM_DOCKER_HOST: suite.dockerHost } : {}),
    };
    const vm = (args, timeoutMs, opts = {}) => exec(script, args, { env: vmEnv, timeoutMs, ...opts });
    const infra = (summary) => done(false, `${summary} (not a test failure)`, { vmUnreachable: true });

    let booting = false; // true while a VM with our owner token may exist
    const cleanupNow = () => {
      if (!booting) return;
      for (const child of children) killGroup(child);
      spawnSync(script, ['down'], { env: vmEnv, timeout: 90_000, stdio: 'ignore' });
      booting = false;
    };
    // Ctrl-C and crashes must not leave the NAS's one VM running. A signal ends Node without an
    // 'exit' event, so signals need their own handlers (as in vm.mjs).
    const onSignal = (code) => () => { cleanupNow(); for (const child of children) killGroup(child); process.exit(code); };
    const signals = [['SIGINT', onSignal(130)], ['SIGTERM', onSignal(143)], ['SIGHUP', onSignal(129)]];
    for (const [sig, handler] of signals) process.on(sig, handler);
    process.on('exit', cleanupNow);
    const down = async () => {
      for (let i = 0; i < 3 && booting; i++) {
        const r = await vm(['down'], 2 * MIN, { quiet: true });
        // 75: the VM that is up now is someone else's, so ours is already gone.
        if (r.code === 0 || r.code === BUSY) booting = false;
        else await new Promise((ok) => setTimeout(ok, pollMs));
      }
      const left = booting;
      if (left) note(`could not delete the VM — it may still be up on the NAS (${SCRIPT} down)`);
      return !left;
    };

    const body = async () => {
      const lockDeadline = Date.now() + (suite.lockTimeoutMs ?? 60 * MIN);
      let boots = 0, waiting = false;
      for (;;) {
        let r = await vm(['status', suite.desktop], 2 * MIN, { quiet: true });
        if (r.code === NO_HOST) return infra(NO_HOST_HELP);
        if (r.code === NOT_BUILT) return infra(`no ${suite.desktop} base disk on the NAS — run nas-vm.sh image, then nas-vm.sh build ${suite.desktop}`);
        if (r.code === 0) {
          booting = true;
          note(`booting a fresh ${suite.desktop} VM on the NAS`);
          r = await vm(['up', suite.desktop], suite.bootTimeoutMs || 12 * MIN);
          if (r.code === 0) break;
          if (r.code !== BUSY) {
            if (!(await down()) || ++boots >= 2) return infra('NAS VM did not boot');
            note('the VM did not boot — trying once more');
            continue;
          }
          booting = false; // lost the race for the VM: it isn't ours
        } else if (r.code !== BUSY) {
          return infra('NAS unreachable');
        }
        if (Date.now() >= lockDeadline) return infra(`NAS VM still in use (if nobody is using it: ${SCRIPT} down)`);
        if (!waiting) { note('another VM is up on the NAS — waiting for it'); waiting = true; }
        await new Promise((ok) => setTimeout(ok, pollMs));
      }

      // A failed step is the project's failure only if the guest is still there to have run it.
      const failed = async (what, r) => {
        const alive = await vm(['ssh', 'exit 0'], MIN, { quiet: true });
        if (alive.code !== 0) return infra(`NAS VM stopped answering during ${what}`);
        return done(false, r.code === 124 ? `${what} timed out` : `${what} failed (exit ${r.code})`);
      };

      for (const p of list(suite.put)) {
        const parent = p.to.slice(0, p.to.lastIndexOf('/')) || '/';
        const mk = os === 'windows'
          ? (/^[A-Za-z]:$/.test(parent) ? null : `if not exist "${parent.replace(/\//g, '\\')}" mkdir "${parent.replace(/\//g, '\\')}"`)
          : `mkdir -p '${parent}'`;
        let r = mk ? await vm(['ssh', mk], 2 * MIN) : { code: 0 };
        if (r.code === 0) { note(`copy ${p.from} → ${p.to}`); r = await vm(['put', abs(ctx.root, p.from), p.to], suite.putTimeoutMs || 15 * MIN); }
        if (r.code !== 0) return failed('copying files in', r);
      }

      for (const line of list(suite.setup)) {
        note(`setup: ${line}`);
        const r = await vm(['ssh', line], stepTimeout);
        if (r.code !== 0) return failed('setup', r);
      }

      const steps = list(suite.run);
      let stepOut = '';
      for (const [i, line] of steps.entries()) {
        const what = steps.length > 1 ? `step ${i + 1}/${steps.length}` : 'run';
        note(`${what} (in the desktop session): ${line}`);
        let command = line;
        if (os === 'linux') {
          // `session` hands its words to systemd-run, so pipes and && would run outside the
          // session. Send the line as a script and run that.
          const tmp = mkdtempSync(join(tmpdir(), 'soren-nas-'));
          const file = join(tmp, 'step.sh');
          writeFileSync(file, `${line}\n`);
          const r = await vm(['put', file, '/tmp/soren-step.sh'], 2 * MIN);
          rmSync(tmp, { recursive: true, force: true });
          if (r.code !== 0) return failed(what, r);
          command = 'bash -e -o pipefail /tmp/soren-step.sh';
        }
        // The guest enforces the step timeout on Windows; the extra minute lets it report first.
        const r = await vm(['session', command], stepTimeout + MIN);
        stepOut += r.text;
        if (r.code !== 0) return failed(what, r);
      }

      const skipWhy = [...stepOut.matchAll(/^.*?soren-skip: (.+?)\s*$/gm)].pop()?.[1];
      if (skipWhy) return done(false, `skipped — ${skipWhy}`, { skipped: true });
      const counts = outputTestCounts(stepOut.replace(/\r/g, ''));
      const coverage = outputCoverage(stepOut.replace(/\r/g, ''));
      const summary = counts ? `${counts.total} tests, ${counts.failed} failed` : 'ok';
      return done(true, coverage ? `${summary} · ${coverage.percent}% lines` : summary, coverage ? { coverage } : {});
    };

    // The guest's screen, kept for a failure (or always, with screenshot: 'always').
    const screenshot = () => new Promise((res) => {
      const chunks = [];
      const child = spawn(script, ['shot'], { env: vmEnv, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
      children.add(child);
      const timer = setTimeout(() => killGroup(child), MIN);
      child.stdout.on('data', (d) => chunks.push(d));
      child.on('error', () => {});
      child.on('close', () => {
        clearTimeout(timer);
        children.delete(child);
        const png = Buffer.concat(chunks);
        if (png.subarray(1, 4).toString() !== 'PNG') return res(null);
        try {
          const dir = join(CONFIG_DIR, 'screens', slug(ctx.project));
          // Screenshots can't be masked: keep them to this user.
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          const path = join(dir, `${slug(suite.name)}-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
          writeFileSync(path, png, { mode: 0o600 });
          res(path);
        } catch { res(null); }
      });
    });

    let result;
    try {
      result = await body();
      const want = suite.screenshot ?? 'failure';
      if (booting && (want === 'always' || (want === 'failure' && !result.ok && !result.skipped))) {
        const path = await screenshot();
        if (path) note(`guest screenshot: ${path}`);
      }
    } finally {
      await down();
      process.removeListener('exit', cleanupNow);
      for (const [sig, handler] of signals) process.removeListener(sig, handler);
    }
    return { ...result, ms: Date.now() - t0, output: out };
  }

  run.ready = (suite, ctx) => {
    const bad = configError(suite, ctx.root);
    if (bad) return { ok: false, detail: bad };
    const env = { ...process.env, ...(suite.dockerHost ? { SOREN_VM_DOCKER_HOST: suite.dockerHost } : {}) };
    delete env.SOREN_VM_OWNER;
    const r = spawnSync(script, ['status', suite.desktop], { env, timeout: 90_000, stdio: 'ignore' });
    if (r.status === 0) return { ok: true, detail: `${suite.desktop} ready on the NAS` };
    if (r.status === BUSY) return { ok: true, detail: `${suite.desktop} built; a VM is up now (the suite will wait)` };
    if (r.status === NOT_BUILT) return { ok: false, detail: `no ${suite.desktop} base disk — nas-vm.sh build ${suite.desktop}` };
    return { ok: false, detail: r.status === NO_HOST ? NO_HOST_HELP : 'NAS unreachable' };
  };

  return run;
}
