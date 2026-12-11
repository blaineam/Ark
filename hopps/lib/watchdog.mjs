// Hang watchdog. On 2026-12-10 the daemon stopped answering (port open, connections reset, no log
// lines, the event loop wedged) and stayed that way for hours because launchd only restarts a
// process that EXITS. The main thread bumps a heartbeat; a worker thread, which keeps running when the
// main one is stuck, notices a stale beat, records where the main thread is stuck
// (~/.hopps/hang-<time>.txt: macOS `sample` for the native stack, plus the JS stack by inspector),
// then kills the process so launchd starts a fresh one.
import { Worker, isMainThread, workerData } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOME_DIR } from './config.mjs';

const BEAT_MS = 5_000;
const CHECK_MS = 15_000;
export const STALE_MS = 3 * 60_000; // far past any legitimate pause (sync sqlite waits at most 5 s)

export function startWatchdog({ staleMs = STALE_MS, exit = true } = {}) {
  const shared = new SharedArrayBuffer(8);
  const beat = new BigInt64Array(shared);
  Atomics.store(beat, 0, BigInt(Date.now()));
  const t = setInterval(() => Atomics.store(beat, 0, BigInt(Date.now())), BEAT_MS);
  t.unref();
  const w = new Worker(fileURLToPath(import.meta.url), { execArgv: [], workerData: { shared, staleMs, exit, dir: HOME_DIR, pid: process.pid } });
  w.unref();
  return w;
}

if (!isMainThread && workerData?.shared) {
  const { shared, staleMs, exit, dir, pid } = workerData;
  const beat = new BigInt64Array(shared);
  const say = (m) => { try { process.stderr.write(`${new Date().toISOString()} [watchdog] ${m}\n`); } catch {} };
  const check = async () => {
    const age = Date.now() - Number(Atomics.load(beat, 0));
    if (age < staleMs) return;
    clearInterval(timer);
    const file = join(dir, `hang-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
    say(`main thread silent for ${Math.round(age / 1000)}s — recording ${file} and restarting`);
    let out = `main thread silent for ${Math.round(age / 1000)}s (pid ${pid})\n\n`;
    out += await new Promise((res) => execFile('/usr/bin/sample', [String(pid), '3'], { timeout: 20_000, maxBuffer: 8 << 20 }, (e, so) => res(so || `sample failed: ${e?.message}\n`)));
    try {
      const inspector = await import('node:inspector');
      const s = new inspector.Session();
      s.connectToMainThread();
      out += await new Promise((res) => {
        const timer = setTimeout(() => res('\n--- JS stack: debugger never paused (blocked in native code; see sample above)\n'), 5_000);
        s.on('Debugger.paused', (m) => { clearTimeout(timer); res('\n--- JS stack\n' + m.params.callFrames.map((f) => `${f.functionName || '(anon)'} ${f.url}:${f.location.lineNumber + 1}`).join('\n') + '\n'); });
        s.post('Debugger.enable', () => s.post('Debugger.pause'));
      });
    } catch (e) { out += `\n--- JS stack unavailable: ${e.message}\n`; }
    try { writeFileSync(file, out); } catch (e) { say(`could not write report: ${e.message}`); }
    if (exit) process.kill(pid, 'SIGKILL');
  };
  const timer = setInterval(() => check().catch((e) => say(e.message)), CHECK_MS);
}
