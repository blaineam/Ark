// Capacity slots from Hank's scheduler around the heavy suites (simulators, emulators), so every
// Soren run, agent and Hank flow on this Mac shares ONE admission limit (`hank status` shows it).
// Soren's own per-device locks stay: they keep two suites off the same device; this caps how many
// devices run at once. If Hank isn't built, SOREN_NO_HANK=1 is set, or no slot frees up in time,
// the suite runs without a slot (the lease is a limiter, never a reason to fail a suite).

import { spawn } from 'node:child_process';
import { hankBin } from './hank.mjs';

// `hank lease <class> -- sh -c 'echo LEASED; exec cat'` holds the slot while its stdin stays open:
// closing it (or Soren dying) ends cat, then sh, then hank, which frees the slot.
export const HOLDER = ['sh', '-c', 'echo HANK_LEASED; exec cat'];

export function leaseArgs(klass, waitSecs) {
  return ['lease', klass, '--wait', String(Math.max(1, Math.floor(waitSecs))), '--', ...HOLDER];
}

export function acquireLease(klass, { waitSecs = 3600, log, env = process.env, bin = hankBin({}, env) } = {}) {
  if (env.SOREN_NO_HANK || !bin) return Promise.resolve(null);
  return new Promise((resolve) => {
    const child = spawn(bin, leaseArgs(klass, waitSecs), { stdio: ['pipe', 'pipe', 'pipe'], env });
    let got = false, settled = false, err = '';
    const settle = (v) => { if (!settled) { settled = true; clearTimeout(note); resolve(v); } };
    const note = setTimeout(() => log?.(`waiting for a hank \`${klass}\` slot`), 3000);
    child.stdout.on('data', (d) => {
      if (!got && String(d).includes('HANK_LEASED')) {
        got = true;
        settle({
          klass,
          release: () => new Promise((done) => {
            const kill = setTimeout(() => child.kill('SIGKILL'), 5000);
            child.once('close', () => { clearTimeout(kill); done(); });
            child.stdin.end();
          }),
        });
      }
    });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', () => settle(null));
    child.on('close', () => { if (!got) { log?.(`no hank \`${klass}\` slot (${err.trim() || 'unavailable'}); running without one`); settle(null); } });
  });
}

export async function withHankLease(klass, opts, fn) {
  const lease = await acquireLease(klass, opts);
  if (lease) opts.log?.(`hank \`${klass}\` slot held`);
  try { return await fn(); } finally { if (lease) await lease.release(); }
}
