// When to drive Xcode Organizer (lib/organizer-sweep.mjs does the driving) so its crash cache stays fresh:
//   • every night after `crashes.sweep.hour` (local, default 4), once per day, when the Mac is idle
//   • right away for one app when Apple's App Crashes analytics report shows new crashes for it
//   • on demand from the Crashes page or `hopps organizer-sweep`
// A sweep that found nothing refreshed is still a run; three failures in a row raise an alert. After
// anything refreshed, the asc-organizer collector imports the new points immediately.
import { kvGet, kvSet, get, all, putSnapshot, runStart, runOk, runFail, daysAgo } from './db.mjs';
import { log } from './brand.mjs';

export const SOURCE = 'organizer-sweep';
const PENDING = 'organizer-sweep-pending';
const RETRY_MS = 15 * 60_000;

export const canSweep = () => process.platform === 'darwin';
const today = () => new Date().toISOString().slice(0, 10);

export function pending() { try { return JSON.parse(kvGet(PENDING) || '[]'); } catch { return []; } }
export function queueTargets(targets, reason = 'requested') {
  const cur = pending();
  for (const t of targets) if (!cur.some((x) => x.bundleId === t.bundleId && x.platform === t.platform)) cur.push({ bundleId: t.bundleId, platform: t.platform, app: t.app || null, reason, at: new Date().toISOString() });
  kvSet(PENDING, JSON.stringify(cur));
  return cur.length;
}

// Apple's App Crashes report (daily, opt-in users, counts only): a day with crashes Hopps hasn't seen yet
// for an app queues a targeted sweep so the stacks land before the nightly run.
export async function queueCrashSweeps(apps, cfg = {}) {
  if (!canSweep()) return 0;
  const { targetsFor } = await import('./organizer-sweep.mjs');
  const targets = targetsFor(apps, cfg);
  let queued = 0;
  for (const r of all(`SELECT app, max(date) date, sum(value) n FROM facts WHERE source = 'asc-analytics' AND metric = 'crashes' AND dim = '' AND value > 0 AND date >= ? GROUP BY app`, daysAgo(10))) {
    const latest = get(`SELECT date, value FROM facts WHERE source = 'asc-analytics' AND app = ? AND metric = 'crashes' AND dim = '' AND value > 0 ORDER BY date DESC LIMIT 1`, r.app);
    const mark = `${latest.date}:${latest.value}`;
    if (kvGet(`sweep-crash-seen:${r.app}`) === mark) continue;
    kvSet(`sweep-crash-seen:${r.app}`, mark);
    const a = apps.find((x) => x.name === r.app);
    const mine = targets.filter((t) => a?.bundleId && t.bundleId.toLowerCase() === a.bundleId.toLowerCase()).map((t) => ({ ...t, app: r.app }));
    if (!mine.length) continue;
    queued += mine.length;
    queueTargets(mine, `${latest.value} crash${latest.value === 1 ? '' : 'es'} on ${latest.date}`);
    log(SOURCE, `${r.app}: Apple reports ${latest.value} crash${latest.value === 1 ? '' : 'es'} on ${latest.date} — queued an Organizer refresh`);
  }
  return queued;
}

export function status() {
  let snapshot = null;
  try { snapshot = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'crashes' AND app = '_meta' AND key = 'sweep'`)?.json || 'null'); } catch { /* none */ }
  return { run: get('SELECT status, last_start, last_ok, last_error, detail FROM runs WHERE source = ?', SOURCE) || null, snapshot, pending: pending(), lastDay: kvGet('organizer-sweep-day'), supported: canSweep() };
}

let running = null;
export const isRunning = () => Boolean(running);

// One sweep. `only` limits it to targets; `force` ignores the idle check. Returns the sweep result.
export async function runSweep(cfg, apps, { only = null, force = false, reason = 'scheduled' } = {}) {
  if (running) return running;
  running = (async () => {
    const { sweep } = await import('./organizer-sweep.mjs');
    runStart(SOURCE);
    const t0 = Date.now();
    try {
      const res = await sweep({ cfg, apps, log: (m) => log(SOURCE, m), only, force });
      const refreshed = (res.targets || []).filter((t) => t.refreshed).length;
      const failed = (res.targets || []).filter((t) => t.error && !/not in Organizer/i.test(t.error)).length;
      const detail = res.ran
        ? `${reason}: ${refreshed}/${(res.targets || []).length} refreshed${failed ? `, ${failed} failed` : ''} (${Math.round((Date.now() - t0) / 1000)}s)`
        : `${reason}: deferred — ${res.reason}`;
      putSnapshot('crashes', '_meta', 'sweep', { at: new Date().toISOString(), reason, ran: res.ran, deferred: res.ran ? null : res.reason, targets: res.targets || [], durationMs: Date.now() - t0 });
      if (res.ran) {
        if (!only) kvSet('organizer-sweep-day', today());
        else kvSet(PENDING, JSON.stringify(pending().filter((p) => !only.some((o) => o.bundleId === p.bundleId && o.platform === p.platform))));
        if (refreshed) {
          runOk(SOURCE, detail); kvSet('organizer-sweep-fails', '0');
          const { runCollector } = await import('./scheduler.mjs');
          await runCollector('asc-organizer').catch((e) => log(SOURCE, `import after sweep: ${e.message}`));
        } else if (failed || !(res.targets || []).length) {
          runFail(SOURCE, detail); await noteFailure(detail);
        } else runOk(SOURCE, detail);
      } else {
        // Deferred: not a failure; try again in a while.
        kvSet('organizer-sweep-retry-at', String(Date.now() + RETRY_MS));
        runOk(SOURCE, detail);
      }
      log(SOURCE, detail);
      return res;
    } catch (e) {
      runFail(SOURCE, e.message);
      kvSet('organizer-sweep-retry-at', String(Date.now() + RETRY_MS));
      await noteFailure(e.message);
      log(SOURCE, `FAILED ${e.message}`);
      return { ran: false, reason: e.message, targets: [] };
    }
  })().finally(() => { running = null; });
  return running;
}

async function noteFailure(detail) {
  const n = Number(kvGet('organizer-sweep-fails') || 0) + 1;
  kvSet('organizer-sweep-fails', String(n));
  if (n !== 3) return;
  const { notify } = await import('./notify.mjs');
  notify({ type: 'crash', title: 'Organizer crash sweep keeps failing', body: `${detail}. App Store crash stacks are going stale — see the Crashes page.`.slice(0, 200), url: '/#/crashes?store=appstore', key: `sweep-fail:${today()}` });
}

// Every minute on a worker Mac: a pending targeted sweep first, then the nightly full one.
export async function tick(cfg, apps) {
  if (!canSweep() || running) return;
  if (cfg.crashes?.sweep?.enabled === false) return;
  if (Date.now() < Number(kvGet('organizer-sweep-retry-at') || 0)) return;
  const queued = pending();
  if (queued.length) return runSweep(cfg, apps, { only: queued.map((p) => ({ bundleId: p.bundleId, platform: p.platform })), reason: `new crashes (${[...new Set(queued.map((p) => p.app).filter(Boolean))].join(', ') || 'targeted'})` });
  const hour = cfg.crashes?.sweep?.hour ?? 4;
  if (new Date().getHours() < hour || kvGet('organizer-sweep-day') === today()) return;
  return runSweep(cfg, apps, { reason: 'nightly' });
}
