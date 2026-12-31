// Runs collectors on their cadence, one at a time, then re-scores insights.
import { COLLECTORS, byName } from './collectors/index.mjs';
import { get, exec, runStart, runOk, runFail, runSkip, kvGet, kvSet } from './db.mjs';
import { loadConfig, apps as loadApps } from './config.mjs';
import { evaluate } from './insights.mjs';
import * as jobs from './jobs.mjs';
import { log } from './brand.mjs';

let running = null;

// Collectors run one at a time, so one that never settles would stop all of them (a dead IMAP
// socket froze the board for two days). The slowest real pass takes about 40 minutes.
const COLLECTOR_LIMIT_MS = 2 * 3600_000;
export async function withLimit(promise, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`gave up after ${Math.round(ms / 60_000)} min`)), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

// Nightly copy of the whole database (VACUUM INTO = consistent snapshot while running).
// History Hopps collected is the only copy once a provider's retention window passes.
async function backup(cfg) {
  const { open } = await import('./db.mjs');
  const { mkdir, readdir, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { HOME_DIR } = await import('./config.mjs');
  const dir = cfg.backups?.dir?.replace(/^~(?=\/)/, process.env.HOME) || join(HOME_DIR, 'backups');
  const today = new Date().toISOString().slice(0, 10);
  const file = join(dir, `hopps-${today}.db`);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const existing = (await readdir(dir)).filter((f) => /^hopps-\d{4}-\d{2}-\d{2}\.db$/.test(f)).sort();
  if (existing.includes(`hopps-${today}.db`)) return;
  open().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  log('backup', `saved ${file}`);
  for (const f of existing.slice(0, Math.max(0, existing.length + 1 - (cfg.backups?.keep || 30)))) await rm(join(dir, f), { force: true });
}

export async function runCollector(name, { force = false } = {}) {
  const c = byName(name);
  if (!c) throw new Error(`unknown collector ${name}`);
  const cfg = await loadConfig();
  const apps = await loadApps(cfg);
  const ctx = { cfg, apps, log: (m) => log(name, m) };
  const missing = await c.needs(ctx);
  runStart(name);
  if (missing) { runSkip(name, missing); return { skipped: missing }; }
  try {
    const t0 = Date.now();
    const detail = await withLimit(c.collect(ctx), COLLECTOR_LIMIT_MS);
    runOk(name, `${detail} (${Math.round((Date.now() - t0) / 1000)}s)`);
    log(name, detail);
    // Triage needs Claude: only a worker queues it (a standby leader leaves new tickets for the Mac).
    if (name === 'mail' && (await import('./mesh.mjs')).capabilities().worker) jobs.autoTriage(cfg);
    // New crashes: link fixes already on the default branch, then triage the rest (worker only: git + Claude).
    if ((name === 'crashes' || name === 'asc-organizer') && (await import('./mesh.mjs')).capabilities().worker) await jobs.maintainCrashes(cfg).catch((e) => log('crashes', e.message));
    // Apple's crash counts came in: an app with crashes Hopps hasn't seen gets its Organizer cache refreshed now.
    if (name === 'asc' && (await import('./mesh.mjs')).capabilities().worker) await (await import('./sweep-schedule.mjs')).queueCrashSweeps(apps, cfg).catch((e) => log('organizer-sweep', e.message));
    return { ok: detail };
  } catch (e) {
    runFail(name, e.message);
    log(name, `FAILED ${e.message}`);
    return { error: e.message };
  }
}

export function isDue(c) {
  const r = get('SELECT status, last_start FROM runs WHERE source = ?', c.meta.name);
  if (!r?.last_start) return true;
  // A source waiting on setup re-checks every few minutes, so finishing
  // `hopps setup` takes effect right away instead of after its normal cadence.
  // A source that was cut short names its own time to come back for the rest.
  const again = Date.parse(c.retryAt?.() || '');
  if (again <= Date.now() && again > Date.parse(r.last_start)) return true;
  const every = (r.status === 'skipped' ? 3 : c.meta.everyMinutes) * 60_000;
  return Date.now() - Date.parse(r.last_start) >= every;
}

async function cycle() {
  if (running) return;
  running = (async () => {
    const cfg = await loadConfig();
    const mesh = await import('./mesh.mjs');
    // Every node keeps its own nightly backup; everything else is the leader's job.
    if (Date.now() - Number(kvGet('backup-check-at') || 0) > 60 * 60_000) {
      kvSet('backup-check-at', Date.now());
      try { await backup(cfg); } catch (e) { log('backup', `FAILED ${e.message}`); }
    }
    const leader = await mesh.isLeader(cfg);
    if (leader !== cycle.wasLeader) { if (cfg.mesh?.peers?.length) log('mesh', leader ? 'this node is now the leader — collecting' : 'another node is leading — standing by'); cycle.wasLeader = leader; }
    if (!leader) return;
    kvSet('mesh-last-cycle', new Date().toISOString());
    for (const c of COLLECTORS) if (isDue(c)) await runCollector(c.meta.name);
    const last = Number(kvGet('insights-at') || 0);
    if (Date.now() - last > 55 * 60_000) {
      const n = evaluate(await loadApps(cfg));
      kvSet('insights-at', Date.now());
      log('insights', `${n} active rule insights`);
    }
    // Monthly/quarterly PDFs (cheap check; work only when due).
    if (Date.now() - Number(kvGet('reports-check-at') || 0) > 60 * 60_000) {
      kvSet('reports-check-at', Date.now());
      try { const { scheduledReports } = await import('./report.mjs'); await scheduledReports((m) => log('reports', m)); } catch (e) { log('reports', `FAILED ${e.message}`); }
    }
    // First digest ~a day after install, once there's something to read. Workers only (needs Claude).
    if (!kvGet('digest-at')) kvSet('digest-at', Date.now() - 5.5 * 86400_000);
    const lastDigest = Number(kvGet('digest-at'));
    if (mesh.capabilities().worker && cfg.jobs.autoDigest !== false && Date.now() - lastDigest > 6.5 * 86400_000) {
      jobs.enqueue('digest', { title: 'Weekly portfolio digest' });
      kvSet('digest-at', Date.now());
    }
  })().finally(() => { running = null; });
  return running;
}

export async function start() {
  jobs.recover();
  try {
    const { autodetect } = await import('./autodetect.mjs');
    const { saveConfig } = await import('./config.mjs');
    const cfg = await loadConfig();
    if ((await autodetect(cfg, { log: (m) => log('autodetect', m) })).length) await saveConfig(cfg);
  } catch (e) { log('autodetect', e.message); }
  // A collector that was mid-run when the daemon stopped is due again right away.
  exec(`UPDATE runs SET status = 'interrupted', last_start = NULL WHERE status IN ('running', 'skipped')`);
  // Reviews Apple re-issued under a new id when the reviewer edited them (every node, since deletes don't replicate).
  const foldReviews = async () => { try { const n = (await import('./review-store.mjs')).mergeEditedDuplicates(); if (n) log('reviews', `merged ${n} edited review(s) into their originals`); } catch (e) { log('reviews', e.message); } };
  foldReviews(); setInterval(foldReviews, 10 * 60_000);
  const mesh = await import('./mesh.mjs');
  mesh.start();
  setTimeout(cycle, 15_000); // give the first heartbeat a chance before deciding who leads
  setInterval(cycle, 60_000);
  // Jobs (Claude, Xcode) only run on a worker node; others forward actions to one.
  if (mesh.capabilities().worker) setInterval(async () => jobs.tick(await loadConfig()), 5_000);
  // Drafted replies follow their fix: shipped → in App Review → live (needs Claude, so worker only).
  if (mesh.capabilities().worker) setInterval(async () => jobs.advanceReplies(await loadConfig()).catch((e) => log('jobs', `reply follow-up: ${e.message}`)), 10 * 60_000);
  // Crashes collected by any node (they replicate): link fixes and triage on the worker.
  if (mesh.capabilities().worker) {
    const crashCheck = async () => jobs.maintainCrashes(await loadConfig()).catch((e) => log('crashes', e.message));
    setTimeout(crashCheck, 90_000);
    setInterval(crashCheck, 10 * 60_000);
  }
  // Xcode Organizer's crash cache: swept nightly and after new crashes, on the Mac that has Xcode.
  if (mesh.capabilities().worker && process.platform === 'darwin') {
    const sweepTick = async () => { const cfg = await loadConfig(); return (await import('./sweep-schedule.mjs')).tick(cfg, await loadApps(cfg)).catch((e) => log('organizer-sweep', e.message)); };
    setTimeout(sweepTick, 3 * 60_000);
    setInterval(sweepTick, 60_000);
  }
  // The sales loop: once a day, read the running tests; once a week, save its private report.
  if (mesh.capabilities().worker) {
    const growthTick = async () => {
      const today = new Date().toISOString().slice(0, 10);
      if (kvGet('growth-day') === today) return;
      try {
        const g = await import('./growth.mjs'), cfg = await loadConfig(), apps = (await loadApps(cfg)).filter((a) => !a.ignore && a.name !== 'Archived');
        for (const line of g.tick(cfg, apps, { today })) log('growth', line);
        if (!kvGet('growth-report') || Date.now() - Date.parse(kvGet('growth-report')) > 6.5 * 86400_000) { log('growth', `report saved: ${await g.writeReport(cfg, apps, { today })}`); kvSet('growth-report', today); }
        kvSet('growth-day', today);
      } catch (e) { log('growth', e.message); }
    };
    setTimeout(growthTick, 5 * 60_000);
    setInterval(growthTick, 60 * 60_000);
  }
  // QA runs when a release is getting ready or the toolchain changes — never on a clock.
  if (mesh.capabilities().worker) {
    const qaCheck = async () => (await import('./qa.mjs')).schedule(await loadConfig()).catch((e) => log('qa', e.message));
    setTimeout(qaCheck, 2 * 60_000);
    setInterval(qaCheck, 30 * 60_000);
  }
}
