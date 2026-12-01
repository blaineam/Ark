#!/usr/bin/env node
// qa.mjs — reusable interactive QA harness. Zero npm deps (node builtins +
// rocket's own ../lib modules only).
//
//   node qa.mjs [serve] [--port 4400] [--round <round>] [--lan]   start the phone UI server
//
// The server listens on 127.0.0.1 unless --lan is given. Every /api/* request
// needs the token from state/.qa-token (or QA_TOKEN) in an X-QA-Token header;
// the printed link carries it as ?t=<token>.
//   node qa.mjs summary [--round <round>]                 per-app counts + fail/needs-change details
//   node qa.mjs rc-status [--round <round>]               per-app release-candidate / submitted state
//   node qa.mjs reset --round <round>                     archive state with timestamp, start fresh
//
// Rounds live in checklists/<round>/<app>.json; live state in state/<round>.json.
// See README.md for the schemas and the Claude monitoring workflow.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSubmitPreview } from '../lib/preview.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CHECKLISTS_DIR = path.join(ROOT, 'checklists');
const STATE_DIR = path.join(ROOT, 'state');

// The rocket CLI used for submit preflight + the real submission. Overridable
// via env so tests can point at a stub instead of talking to App Store Connect.
const ROCKET_MJS = process.env.QA_ROCKET_BIN ?? path.join(ROOT, '..', 'rocket.mjs');

const STATUSES = ['untested', 'pass', 'fail', 'needs-change', 'blocked', 'retest'];

// ---------------------------------------------------------------- helpers

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      args[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

function latestRound() {
  if (!fs.existsSync(CHECKLISTS_DIR)) return null;
  const rounds = fs.readdirSync(CHECKLISTS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  // The bundled `example` round is only the default while it is the only one.
  const real = rounds.filter((r) => r !== 'example');
  return real[real.length - 1] ?? rounds[0] ?? null;
}

function loadChecklists(round) {
  const dir = path.join(CHECKLISTS_DIR, round);
  if (!fs.existsSync(dir)) throw new Error(`No such round: ${round} (expected ${dir})`);
  // *.draft.json are AI-authored drafts (`rocket qa author`) awaiting human
  // review — never part of the live round.
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.endsWith('.draft.json')).sort();
  return files.map((f) => {
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    data._file = f;
    return data;
  });
}

// Persist a (mutated) checklist back to disk — used by the /api/state
// extensions that let fix agents PATCH currentBuild / per-item minBuild.
// `data` is an entry from loadChecklists (carries _file).
function saveChecklist(round, data) {
  const out = { ...data };
  delete out._file;
  const p = path.join(CHECKLISTS_DIR, round, data._file);
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2) + '\n');
  fs.renameSync(tmp, p); // atomic on same volume
}

function statePath(round) {
  return path.join(STATE_DIR, `${round}.json`);
}

function loadState(round) {
  const p = statePath(round);
  if (!fs.existsSync(p)) return { round, updatedAt: null, items: {} };
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

function saveState(round, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  state.round = round;
  state.updatedAt = new Date().toISOString();
  const p = statePath(round);
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  fs.renameSync(tmp, p); // atomic on same volume
}

function allItems(checklists) {
  const out = [];
  for (const app of checklists) {
    for (const section of app.sections ?? []) {
      for (const item of section.items ?? []) {
        out.push({ app: app.app, appData: app, section: section.title, item });
      }
    }
  }
  return out;
}

function effectiveStatus(item, state) {
  const s = state.items[item.id];
  if (s && s.status && s.status !== 'untested') return s.status;
  if (item.blocked) return 'blocked';
  return 'untested';
}

// ---------------------------------------------------------------- minBuild / currentBuild

// Per-item `minBuild` = the first TestFlight build that carries the behavior.
// Per-checklist `currentBuild` = the latest build actually shipped for the
// app (maintained by fix agents). Compared numerically when both coerce to
// numbers, otherwise as strings.
function cmpBuild(a, b) {
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

// An item is "awaiting build" when it needs a build that hasn't shipped yet
// (minBuild > currentBuild, or the checklist has no currentBuild recorded).
function awaitingBuild(app, item) {
  if (item.minBuild == null) return false;
  if (app.currentBuild == null) return true;
  return cmpBuild(app.currentBuild, item.minBuild) < 0;
}

// Display status for the CLIs: untested items awaiting a build read as
// 'awaiting-build' so they don't count as actionable QA debt. RC math
// (appRc.ready) intentionally does NOT use this — every item must still pass.
function displayStatus(app, item, state) {
  const st = effectiveStatus(item, state);
  return st === 'untested' && awaitingBuild(app, item) ? 'awaiting-build' : st;
}

// ---------------------------------------------------------------- release candidate + submit

// An app is a release candidate (RC) only when EVERY item is an explicit
// 'pass' — untested/fail/needs-change/retest all block, and so do blocked
// items (they're pending work, not done work).
function appRc(app, state) {
  const items = [];
  for (const section of app.sections ?? []) for (const item of section.items ?? []) items.push(item);
  const ready = items.length > 0 && items.every((it) => effectiveStatus(it, state) === 'pass');
  const submission = (state.submissions ?? []).find((s) => s.app === app.app && s.result === 'submitted');
  return {
    ready,
    total: items.length,
    currentBuild: app.currentBuild ?? null,
    awaitingBuild: items.filter((it) => awaitingBuild(app, it)).length,
    rocketApp: app.rocketApp ?? null,
    releaseVersion: app.releaseVersion ?? null,
    submitted: submission ? { version: submission.version, at: submission.at } : null,
  };
}

const stripAnsi = (s) => String(s ?? '').replace(/\x1b\[[0-9;]*m/g, '');

function runRocket(args, timeoutMs) {
  const r = spawnSync('node', [ROCKET_MJS, ...args], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 1 << 24 });
  return { status: r.status, stdout: stripAnsi(r.stdout), stderr: stripAnsi(r.stderr), error: r.error };
}

// Preflight: ask rocket for the live ASC state and require an editable
// (PREPARE_FOR_SUBMISSION etc.) version matching releaseVersion with a build
// attached on every platform that carries the draft. Returns {ok} or
// {ok:false, reason} — the reason is surfaced verbatim in the UI.
function preflightSubmit(rocketApp, releaseVersion) {
  const r = runRocket(['status', rocketApp, '--json'], 120_000);
  if (r.error) return { ok: false, reason: `rocket status did not run: ${r.error.message}` };
  if (r.status !== 0) {
    const tail = (r.stderr || r.stdout || 'no output').trim().split('\n').pop();
    return { ok: false, reason: `rocket status failed: ${tail}` };
  }
  let status;
  try { status = JSON.parse(r.stdout); } catch { return { ok: false, reason: 'rocket status --json output was not parseable JSON' }; }
  const editable = [];
  for (const [plat, versions] of Object.entries(status.platforms ?? {})) {
    for (const v of versions ?? []) if (v.editable) editable.push({ plat, ...v });
  }
  const matches = editable.filter((v) => v.versionString === releaseVersion);
  if (!matches.length) {
    return {
      ok: false,
      reason: editable.length
        ? `editable draft is ${editable.map((v) => `${v.versionString} ${v.plat} (${v.appStoreState})`).join(', ')} — expected ${releaseVersion} (run: rocket draft ${rocketApp} ${releaseVersion})`
        : `no editable ${releaseVersion} draft in App Store Connect (run: rocket draft ${rocketApp} ${releaseVersion})`,
    };
  }
  const noBuild = matches.filter((v) => !v.build);
  if (noBuild.length) {
    return { ok: false, reason: `${releaseVersion} has no build attached on ${noBuild.map((v) => v.plat).join(', ')} (run: rocket submit ${rocketApp} ${releaseVersion} --attach-only)` };
  }
  return { ok: true, platforms: matches.map((v) => `${v.plat} build ${v.build}`) };
}

// THE REAL SUBMIT — only ever called after preflightSubmit returns ok (the
// /api/submit handler enforces that ordering; tests assert it via the
// QA_ROCKET_BIN stub seam).
function performSubmit(rocketApp, releaseVersion) {
  const r = runRocket(['submit', rocketApp, releaseVersion], 30 * 60_000);
  const output = `${r.stdout}${r.stderr}`.trim();
  if (r.error) return { ok: false, output: `rocket submit did not run: ${r.error.message}` };
  return { ok: r.status === 0, output };
}

// ---------------------------------------------------------------- submit preview

// GET /api/submit-preview — what App Review will actually see: the LIVE ASC
// draft metadata + screenshot thumbs for the checklist's staged release.
// Read-only and advisory: a failed preview warns in the UI but never blocks
// the (separately re-validated) /api/submit flow.
//
// QA_PREVIEW_STUB (env) points at an .mjs module whose default export is
// `async ({app, rocketApp, releaseVersion}) => innerPayload` — the test seam,
// mirroring QA_ROCKET_BIN. Without it the live ASC fetch in lib/preview.mjs runs.
const PREVIEW_TTL_MS = 60_000;
const previewCache = new Map(); // checklist app name -> { at, data }

async function fetchPreview(meta) {
  if (process.env.QA_PREVIEW_STUB) {
    const mod = await import(pathToFileURL(process.env.QA_PREVIEW_STUB).href);
    return mod.default(meta);
  }
  return buildSubmitPreview(meta);
}

// Returns [httpCode, body]. Successes cache for 60 s per app; errors are
// never cached so a retry actually retries.
async function handleSubmitPreview(round, appName) {
  if (!appName) return [400, { error: 'app query parameter required' }];
  const app = loadChecklists(round).find((a) => a.app === appName);
  if (!app) return [404, { error: `unknown app: ${appName}` }];
  if (!app.rocketApp || !app.releaseVersion) {
    return [409, { error: `${appName} has no release staged (checklist lacks rocketApp/releaseVersion)` }];
  }
  const hit = previewCache.get(appName);
  if (hit && Date.now() - hit.at < PREVIEW_TTL_MS) return [200, { ...hit.data, cached: true }];
  let live;
  try {
    live = await fetchPreview({ app: appName, rocketApp: app.rocketApp, releaseVersion: app.releaseVersion });
  } catch (e) {
    return [502, { error: `preview failed: ${e.message}` }];
  }
  const data = {
    app: appName,
    rocketApp: app.rocketApp,
    releaseVersion: app.releaseVersion,
    fetchedAt: new Date().toISOString(),
    cached: false,
    warnings: [],
    ...live, // ascName, bundleId, platforms[], warnings[]
  };
  previewCache.set(appName, { at: Date.now(), data });
  return [200, data];
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  // Prefer en0 (typical macOS Wi-Fi), then everything else non-internal IPv4.
  const names = Object.keys(ifaces).sort((a, b) => (a === 'en0' ? -1 : b === 'en0' ? 1 : a.localeCompare(b)));
  for (const name of names) {
    for (const addr of ifaces[name] ?? []) {
      if (addr.family === 'IPv4' && !addr.internal) out.push({ name, address: addr.address });
    }
  }
  return out;
}

// ---------------------------------------------------------------- CLI: summary

function cmdSummary(round) {
  const checklists = loadChecklists(round);
  const state = loadState(round);
  const rows = allItems(checklists);

  console.log(`Round: ${round}  (${rows.length} items, state ${state.updatedAt ?? 'never written'})`);
  console.log('');

  // 'awaiting-build' is a derived column: untested items whose minBuild is
  // newer than the app's currentBuild (they're pending a TestFlight build,
  // not pending the tester).
  const COLS = [...STATUSES, 'awaiting-build'];
  const perApp = new Map();
  for (const r of rows) {
    if (!perApp.has(r.app)) perApp.set(r.app, { total: 0, counts: {} });
    const e = perApp.get(r.app);
    e.total++;
    const st = displayStatus(r.appData, r.item, state);
    e.counts[st] = (e.counts[st] ?? 0) + 1;
  }

  const pad = (s, n) => String(s).padEnd(n);
  const colw = (c) => Math.max(13, c.length + 2);
  console.log(pad('App', 22) + COLS.map((s) => pad(s, colw(s))).join('') + 'total');
  for (const [app, e] of perApp) {
    console.log(pad(app, 22) + COLS.map((s) => pad(e.counts[s] ?? 0, colw(s))).join('') + e.total);
  }

  const totals = {};
  for (const r of rows) {
    const st = displayStatus(r.appData, r.item, state);
    totals[st] = (totals[st] ?? 0) + 1;
  }
  console.log(pad('TOTAL', 22) + COLS.map((s) => pad(totals[s] ?? 0, colw(s))).join('') + rows.length);
  console.log('');

  const attention = rows.filter((r) => {
    const st = effectiveStatus(r.item, state);
    return st === 'fail' || st === 'needs-change';
  });
  if (attention.length === 0) {
    console.log('No fail / needs-change items.');
  } else {
    console.log(`--- ${attention.length} fail / needs-change item(s) ---`);
    for (const r of attention) {
      const s = state.items[r.item.id] ?? {};
      console.log(`[${effectiveStatus(r.item, state).toUpperCase()}] ${r.app} > ${r.section} > ${r.item.title}`);
      console.log(`  id: ${r.item.id}`);
      if (s.note) console.log(`  note: ${s.note}`);
      if (s.updatedAt) console.log(`  at: ${s.updatedAt}`);
    }
  }

  const retests = rows.filter((r) => effectiveStatus(r.item, state) === 'retest');
  if (retests.length) {
    console.log('');
    console.log(`--- ${retests.length} item(s) queued for retest ---`);
    for (const r of retests) {
      const s = state.items[r.item.id] ?? {};
      console.log(`[RETEST] ${r.app} > ${r.item.title}  (id: ${r.item.id})${s.note ? ` — ${s.note}` : ''}`);
    }
  }
}

// ---------------------------------------------------------------- CLI: rc-status

function cmdRcStatus(round) {
  const checklists = loadChecklists(round);
  const state = loadState(round);
  console.log(`Round: ${round}  (RC = every item pass; submit via the web UI or rocket submit)`);
  console.log('');
  const pad = (s, n) => String(s).padEnd(n);
  for (const app of checklists) {
    const rc = appRc(app, state);
    let line;
    if (rc.submitted) {
      line = `SUBMITTED ✓ ${rc.submitted.version} at ${rc.submitted.at}`;
    } else if (rc.ready && rc.rocketApp && rc.releaseVersion) {
      line = `READY TO SUBMIT — ${rc.rocketApp} ${rc.releaseVersion} (all ${rc.total} pass)`;
    } else if (rc.ready) {
      line = `RC — no release staged (all ${rc.total} pass; add rocketApp/releaseVersion to submit)`;
    } else {
      const counts = {};
      for (const section of app.sections ?? []) {
        for (const item of section.items ?? []) {
          const st = displayStatus(app, item, state);
          if (st !== 'pass') counts[st] = (counts[st] ?? 0) + 1;
        }
      }
      line = `not RC — ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')} of ${rc.total}`;
    }
    if (rc.currentBuild != null) line += `  [build ${rc.currentBuild}]`;
    console.log(pad(app.app, 22) + line);
  }
}

// ---------------------------------------------------------------- CLI: reset

function cmdReset(round) {
  const p = statePath(round);
  if (fs.existsSync(p)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const archived = path.join(STATE_DIR, `${round}.${stamp}.archived.json`);
    fs.renameSync(p, archived);
    console.log(`Archived previous state -> ${archived}`);
  } else {
    console.log('No existing state to archive.');
  }
  saveState(round, { items: {} });
  console.log(`Fresh state -> ${p}`);
}

// ---------------------------------------------------------------- server

const MAX_BODY = 64 * 1024;

// Kept between runs so a phone bookmark keeps working. Delete the file to rotate.
function loadToken() {
  if (process.env.QA_TOKEN) return process.env.QA_TOKEN;
  const p = path.join(STATE_DIR, '.qa-token');
  try {
    const t = fs.readFileSync(p, 'utf8').trim();
    if (t.length >= 32) { fs.chmodSync(p, 0o600); return t; }
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const t = crypto.randomBytes(24).toString('base64url');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(p, t + '\n', { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return t;
}

function tokenMatches(given, token) {
  const digest = (v) => crypto.createHash('sha256').update(String(v ?? '')).digest();
  return crypto.timingSafeEqual(digest(given), digest(token));
}

// Collects a size-capped JSON request body, then calls done(text).
function readBody(req, res, done) {
  const chunks = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size > MAX_BODY) {
      res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ ok: false, error: 'request body too large' }), () => req.destroy());
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => { if (size <= MAX_BODY) done(Buffer.concat(chunks).toString('utf8')); });
}

function cmdServe(round, port, lan) {
  // Validate the round up front so a typo fails loudly.
  loadChecklists(round);
  const token = loadToken();

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      if (url.pathname.startsWith('/api/') && !tokenMatches(req.headers['x-qa-token'], token)) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'missing or wrong token: open the link that rocket qa printed' }));
      } else if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
          'Cache-Control': 'no-store',
        });
        res.end(PAGE_HTML);
      } else if (req.method === 'GET' && url.pathname === '/api/round') {
        const checklists = loadChecklists(round);
        const state = loadState(round);
        const rc = Object.fromEntries(checklists.map((a) => [a.app, appRc(a, state)]));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ round, statuses: STATUSES, apps: checklists, state, rc }));
      } else if (req.method === 'GET' && url.pathname === '/api/submit-preview') {
        handleSubmitPreview(round, url.searchParams.get('app'))
          .then(([code, obj]) => {
            res.writeHead(code, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(obj));
          })
          .catch((e) => {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message }));
          });
      } else if (req.method === 'POST' && url.pathname === '/api/submit') {
        readBody(req, res, (body) => {
          const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
          try {
            const { app: appName } = JSON.parse(body || '{}');
            const app = loadChecklists(round).find((a) => a.app === appName);
            if (!app) return json(404, { ok: false, error: `unknown app: ${appName}` });
            const state = loadState(round);
            const rc = appRc(app, state);
            // Server-side RC gate — the UI button is convenience, not authority.
            if (!rc.ready) return json(403, { ok: false, error: `${appName} is not a release candidate — ${rc.total} item(s) must ALL be pass first` });
            if (!rc.rocketApp || !rc.releaseVersion) return json(409, { ok: false, error: `${appName} has no release staged (checklist lacks rocketApp/releaseVersion)` });
            if (rc.submitted) return json(409, { ok: false, error: `${appName} ${rc.submitted.version} already submitted at ${rc.submitted.at}` });
            const pf = preflightSubmit(rc.rocketApp, rc.releaseVersion);
            if (!pf.ok) return json(409, { ok: false, error: pf.reason });
            const sub = performSubmit(rc.rocketApp, rc.releaseVersion);
            const entry = {
              app: appName,
              version: rc.releaseVersion,
              at: new Date().toISOString(),
              result: sub.ok ? 'submitted' : 'error',
              detail: sub.output.slice(-4000),
            };
            // Reload before writing — the submit spawn can take minutes and QA
            // taps may have landed in the meantime.
            const fresh = loadState(round);
            fresh.submissions = [...(fresh.submissions ?? []), entry];
            saveState(round, fresh);
            if (!sub.ok) return json(502, { ok: false, error: `rocket submit failed:\n${sub.output.slice(-2000)}` });
            json(200, { ok: true, submission: entry });
          } catch (e) {
            json(400, { ok: false, error: e.message });
          }
        });
      } else if (req.method === 'POST' && url.pathname === '/api/state') {
        readBody(req, res, (body) => {
          try {
            // Three forms (combinable; backward compatible):
            //   {id, status?, note?}      — tester tap / note (the original form)
            //   {id, minBuild}            — agent sets/clears (null) an item's minBuild
            //   {app, currentBuild}       — agent records the latest shipped TestFlight build
            const { id, status, note, minBuild, app: appName, currentBuild } = JSON.parse(body || '{}');
            const buildOk = (v) => v === null || typeof v === 'string' || typeof v === 'number';
            const checklists = loadChecklists(round);
            const state = loadState(round);
            const reply = { ok: true };

            if (appName !== undefined || currentBuild !== undefined) {
              if (appName === undefined) throw new Error('app required with currentBuild');
              if (currentBuild === undefined) throw new Error('currentBuild required with app');
              if (!buildOk(currentBuild)) throw new Error('currentBuild must be a string, number, or null');
              const appData = checklists.find((a) => a.app === appName);
              if (!appData) throw new Error(`unknown app: ${appName}`);
              if (currentBuild === null) delete appData.currentBuild;
              else appData.currentBuild = currentBuild;
              saveChecklist(round, appData);
              reply.app = appName;
              reply.currentBuild = appData.currentBuild ?? null;
            } else if (id === undefined) {
              throw new Error('id required');
            }

            if (id !== undefined) {
              const known = checklists.some((a) => (a.sections ?? []).some((sec) => (sec.items ?? []).some((it) => it.id === id)));
              if (!known || id in Object.prototype) throw new Error(`unknown item id: ${id}`);
              if (status !== undefined && !STATUSES.includes(status)) throw new Error(`bad status: ${status}`);
              if (minBuild !== undefined) {
                if (!buildOk(minBuild)) throw new Error('minBuild must be a string, number, or null');
                let owner = null, target = null;
                for (const a of checklists) {
                  for (const sec of a.sections ?? []) {
                    for (const it of sec.items ?? []) if (it.id === id) { owner = a; target = it; }
                  }
                }
                if (!target) throw new Error(`unknown item id: ${id}`);
                if (minBuild === null) delete target.minBuild;
                else target.minBuild = minBuild;
                saveChecklist(round, owner);
              }
              if (status !== undefined || note !== undefined) {
                const cur = state.items[id] ?? { status: 'untested', note: '' };
                if (status !== undefined) cur.status = status;
                if (note !== undefined) cur.note = String(note);
                cur.updatedAt = new Date().toISOString();
                state.items[id] = cur;
                saveState(round, state);
              }
              reply.id = id;
              reply.item = state.items[id] ?? { status: 'untested', note: '' };
            }

            // include the fresh RC map so the UI can reveal/clear the
            // ready-to-submit banner immediately after the deciding tap
            reply.rc = Object.fromEntries(checklists.map((a) => [a.app, appRc(a, state)]));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify(reply));
          } catch (e) {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: e.message }));
          }
        });
      } else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
      }
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
  });

  server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
    console.log(`QA harness — round "${round}"`);
    console.log(`  local:  http://localhost:${port}/?t=${token}`);
    if (lan) {
      for (const a of lanAddresses()) {
        console.log(`  LAN:    http://${a.address}:${port}/?t=${token}   (${a.name})`);
      }
      console.log('  Anyone with a link above can submit to App Review. LAN traffic is plain HTTP: use trusted networks only.');
    } else {
      console.log('  This Mac only. Add --lan to open it from a phone.');
    }
    console.log(`State file: ${statePath(round)}`);
  });
}

// ---------------------------------------------------------------- embedded UI

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<title>QA</title>
<style>
:root{
  --bg:#0d0f14; --card:#171b24; --card2:#1f2430; --line:#2a3140; --text:#e8ebf2; --dim:#9aa3b5;
  --pass:#2fbf71; --fail:#e5484d; --change:#e8a33d; --blocked:#8f6ee0; --retest:#f5b431; --untested:#566077;
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
body{margin:0;background:var(--bg);color:var(--text);font:16px/1.45 -apple-system,system-ui,sans-serif;
  padding-bottom:env(safe-area-inset-bottom)}
a{color:inherit;text-decoration:none}
header{position:sticky;top:0;z-index:10;background:rgba(13,15,20,.94);backdrop-filter:blur(8px);
  border-bottom:1px solid var(--line);padding:calc(10px + env(safe-area-inset-top)) 14px 10px}
header .row{display:flex;align-items:center;gap:10px}
header h1{font-size:17px;margin:0;flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.back{font-size:15px;color:var(--dim);padding:8px 10px 8px 0}
.progressbar{height:6px;border-radius:3px;background:var(--card2);margin-top:8px;overflow:hidden;display:flex}
.progressbar div{height:100%}
.counts{font-size:12.5px;color:var(--dim);margin-top:6px}
main{padding:12px 12px 60px;max-width:760px;margin:0 auto}
.applist .app{display:flex;align-items:center;gap:14px;background:var(--card);border:1px solid var(--line);
  border-radius:14px;padding:14px;margin-bottom:10px}
.applist .app:active{background:var(--card2)}
.ring{width:52px;height:52px;flex:none}
.appmeta{flex:1;min-width:0}
.appmeta .name{font-weight:600;font-size:17px}
.appmeta .sub{color:var(--dim);font-size:13px;margin-top:2px}
.badges{display:flex;gap:5px;flex-wrap:wrap;margin-top:6px}
.badge{font-size:11.5px;padding:2px 8px;border-radius:9px;background:var(--card2);color:var(--dim)}
.badge.fail{background:rgba(229,72,77,.18);color:#ff8b8e}
.badge.change{background:rgba(232,163,61,.16);color:#f0bb6d}
.badge.retest{background:rgba(245,180,49,.16);color:#ffd57a}
.badge.blocked{background:rgba(143,110,224,.16);color:#b9a3ee}
.chev{color:var(--dim);font-size:20px}
.filters{display:flex;gap:8px;overflow-x:auto;padding:4px 0 10px;-webkit-overflow-scrolling:touch}
.chip{flex:none;border:1px solid var(--line);background:var(--card);color:var(--dim);border-radius:18px;
  padding:8px 14px;font-size:14px;cursor:pointer;user-select:none}
.chip.on{background:#2c3a55;border-color:#41557e;color:#fff}
.section{margin:18px 0 8px;font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--dim)}
.retestbar{background:rgba(245,180,49,.12);border:1px solid rgba(245,180,49,.45);border-radius:12px;
  padding:10px 12px;margin-bottom:12px;font-size:14px;color:#ffd57a}
.badge.ready{background:rgba(47,191,113,.18);color:#7be3a8}
.badge.submitted{background:rgba(47,191,113,.28);color:#9df0bd}
.rcbar{background:rgba(47,191,113,.1);border:1px solid rgba(47,191,113,.5);border-radius:12px;
  padding:12px;margin-bottom:12px;font-size:14.5px;color:#7be3a8}
.rcbar.err{background:rgba(229,72,77,.1);border-color:rgba(229,72,77,.5);color:#ff8b8e;white-space:pre-wrap}
.rcbar .sub{color:var(--dim);font-size:13px;margin-top:4px}
.submitbtn{display:block;width:100%;margin-top:10px;border:1px solid var(--pass);border-radius:11px;
  background:rgba(47,191,113,.22);color:#7be3a8;font:inherit;font-size:15.5px;font-weight:700;
  padding:13px 0;cursor:pointer;min-height:48px}
.submitbtn:disabled{opacity:.5}
.modalwrap{display:none;position:fixed;inset:0;z-index:30;background:rgba(0,0,0,.6);
  align-items:center;justify-content:center;padding:20px}
.modalwrap.open{display:flex}
.modal{background:var(--card);border:1px solid var(--line);border-radius:16px;max-width:420px;width:100%;
  padding:18px}
.modal h2{margin:0 0 8px;font-size:17px}
.modal p{margin:0 0 14px;color:var(--dim);font-size:14.5px}
.modal .out{white-space:pre-wrap;font-size:13px;max-height:40vh;overflow-y:auto}
.modal .row2{display:flex;gap:10px}
.modal button{flex:1;border:1px solid var(--line);border-radius:11px;background:var(--card2);color:var(--text);
  font:inherit;font-size:15px;font-weight:600;padding:12px 0;cursor:pointer;min-height:46px}
.modal button.go{background:rgba(47,191,113,.22);border-color:var(--pass);color:#7be3a8}
.modal button:disabled{opacity:.5}
.sheet{display:none;position:fixed;inset:0;z-index:40;background:var(--bg);flex-direction:column}
.sheet.open{display:flex}
.shead{flex:none;border-bottom:1px solid var(--line);background:var(--card);
  padding:calc(12px + env(safe-area-inset-top)) 16px 12px}
.shead h2{margin:0;font-size:17px}
.shead .sub{color:var(--dim);font-size:13px;margin-top:3px}
.platpills{display:flex;gap:6px;flex-wrap:wrap;margin-top:8px}
.platpill{font-size:11.5px;padding:3px 9px;border-radius:9px;background:var(--card2);color:#8ab4f5;border:1px solid var(--line)}
.sbody{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:14px 14px 24px;
  max-width:760px;width:100%;margin:0 auto}
.spinner{margin:60px auto;width:34px;height:34px;border:3px solid var(--card2);border-top-color:#4d8df0;
  border-radius:50%;animation:spin .8s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.warnbar{background:rgba(232,163,61,.13);border:1px solid rgba(232,163,61,.5);border-radius:12px;
  padding:10px 12px;margin-bottom:12px;font-size:13.5px;color:#f0bb6d;white-space:pre-wrap}
.ptitle{font-size:13px;font-weight:700;letter-spacing:.06em;text-transform:uppercase;color:var(--dim);margin:16px 0 8px}
.metacard{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:10px}
.metacard .label{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--dim);margin-bottom:5px}
.whatsnew{font-size:15px;white-space:pre-wrap}
.desc{font-size:14px;color:var(--dim);white-space:pre-wrap;display:none;margin-top:6px}
.desc.open{display:block}
.kv{font-size:13.5px;color:var(--dim);margin-top:4px;overflow-wrap:break-word}
.kv b{color:var(--text);font-weight:600}
.shotlabel{display:flex;align-items:baseline;gap:8px;margin:12px 2px 6px}
.shotlabel .dev{font-weight:600;font-size:14px}
.shotlabel .cnt{color:var(--dim);font-size:12px}
.strip{display:flex;gap:8px;overflow-x:auto;-webkit-overflow-scrolling:touch;padding-bottom:4px}
.strip img{height:150px;flex:none;border-radius:10px;border:1px solid var(--line);background:var(--card2)}
.sbar{flex:none;display:flex;gap:10px;border-top:1px solid var(--line);background:rgba(13,15,20,.96);
  padding:12px 14px calc(12px + env(safe-area-inset-bottom))}
.sbar button{flex:1;border:1px solid var(--line);border-radius:12px;background:var(--card2);color:var(--text);
  font:inherit;font-size:15.5px;font-weight:700;padding:14px 0;cursor:pointer;min-height:50px}
.sbar button.go{background:rgba(47,191,113,.22);border-color:var(--pass);color:#7be3a8}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px;margin-bottom:10px}
.card.st-pass{border-left:4px solid var(--pass)}
.card.st-fail{border-left:4px solid var(--fail)}
.card.st-needs-change{border-left:4px solid var(--change)}
.card.st-blocked{border-left:4px solid var(--blocked);opacity:.78}
.card.st-retest{border-left:4px solid var(--retest);background:rgba(245,180,49,.07)}
.card.st-untested{border-left:4px solid var(--untested)}
.ititle{font-weight:600;font-size:15.5px;display:flex;gap:8px;align-items:flex-start}
.ititle .stamp{margin-left:auto;flex:none;font-size:11px;color:var(--dim);padding-top:2px}
.tags{display:flex;gap:5px;flex-wrap:wrap;margin-top:6px}
.tag{font-size:11px;padding:1px 7px;border-radius:8px;background:var(--card2);color:var(--dim)}
.tag.bmin{background:rgba(77,141,240,.16);color:#8ab4f5}
.tag.bwait{background:rgba(86,96,119,.3);color:#aab3c5}
.tag.bupdate{background:rgba(245,180,49,.16);color:#ffd57a}
.card.awaiting{opacity:.55}
.badge.await{background:rgba(86,96,119,.35);color:#aab3c5}
.blockedwhy{margin-top:6px;font-size:13px;color:#b9a3ee}
.toggle{margin-top:8px;font-size:13.5px;color:var(--dim);cursor:pointer;user-select:none;padding:4px 0}
.detail{display:none;margin-top:6px;font-size:14px}
.detail.open{display:block}
.detail .steps{margin:0 0 8px;padding-left:20px;color:var(--text)}
.detail .steps li{margin-bottom:3px}
.detail .expected{background:var(--card2);border-radius:8px;padding:8px 10px;color:#cfe7d8}
.detail .expected b{color:#8fd9ad;font-weight:600}
.btns{display:flex;gap:8px;margin-top:10px}
.btns button{flex:1;border:1px solid var(--line);background:var(--card2);color:var(--dim);border-radius:11px;
  padding:12px 0;font-size:15px;font-weight:600;cursor:pointer;min-height:46px}
.btns button.on-pass{background:rgba(47,191,113,.22);border-color:var(--pass);color:#7be3a8}
.btns button.on-fail{background:rgba(229,72,77,.22);border-color:var(--fail);color:#ff8b8e}
.btns button.on-needs-change{background:rgba(232,163,61,.2);border-color:var(--change);color:#f0bb6d}
.btns button.on-blocked{background:rgba(143,110,224,.2);border-color:var(--blocked);color:#b9a3ee}
.note{width:100%;margin-top:8px;background:var(--card2);border:1px solid var(--line);border-radius:10px;
  color:var(--text);font:14px/1.4 -apple-system,system-ui,sans-serif;padding:9px 10px;resize:vertical;min-height:40px}
.note:focus{outline:none;border-color:#41557e}
.savedot{font-size:11px;color:var(--dim);margin-top:3px;min-height:14px}
.empty{color:var(--dim);text-align:center;padding:30px 0}
.offline{position:fixed;left:0;right:0;bottom:0;background:var(--fail);color:#fff;text-align:center;
  font-size:13px;padding:6px;display:none;z-index:20}
</style>
</head>
<body>
<header id="hdr"></header>
<main id="main"></main>
<div class="offline" id="offline">offline — change not saved, retry pending</div>
<div class="sheet" id="sheet"></div>
<div class="modalwrap" id="modalwrap"></div>
<script>
'use strict';
let DATA = null;            // {round, statuses, apps, state}
const open = {};            // itemId -> bool (expanded detail)
const filters = { tags: new Set(), status: null };  // status: untested|attention|retest|null
const noteTimers = {};
const pending = [];         // retry queue for failed POSTs

const ICONS = { pass:'\\u2713', fail:'\\u2715', 'needs-change':'\\u270E', blocked:'\\u{1F6AB}' };
const CYCLE = ['pass','fail','needs-change','blocked'];

function esc(s){ return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
const TOKEN = (() => {
  const q = new URLSearchParams(location.search).get('t');
  try {
    if (q) localStorage.setItem('qaToken', q);
    if (q) history.replaceState(null, '', location.pathname + location.hash);
    return q || localStorage.getItem('qaToken') || '';
  } catch (e) { return q || ''; }
})();
function api(url, opts = {}) {
  return fetch(url, { ...opts, headers: { ...(opts.headers || {}), 'X-QA-Token': TOKEN } });
}

function stateOf(item){
  const s = DATA.state.items[item.id];
  if (s && s.status && s.status !== 'untested') return s;
  return { status: item.blocked ? 'blocked' : 'untested', note: (s && s.note) || '', updatedAt: s && s.updatedAt };
}

function itemsOf(app){
  const out = [];
  for (const sec of app.sections || []) for (const it of sec.items || []) out.push({sec: sec.title, it, app});
  return out;
}

// minBuild vs currentBuild — numeric compare when both numeric, else string.
function cmpBuild(a, b){
  const na = Number(a), nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  const sa = String(a), sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}
function isAwaitingBuild(app, it){
  if (it.minBuild == null) return false;
  if (app.currentBuild == null) return true;
  return cmpBuild(app.currentBuild, it.minBuild) < 0;
}

// untested items awaiting a build count as 'awaiting', NOT 'untested' —
// they're pending a TestFlight build, not pending the tester.
function counts(items){
  const c = { total: items.length, awaiting: 0 };
  for (const st of DATA.statuses) c[st] = 0;
  for (const r of items){
    const st = stateOf(r.it).status;
    if (st === 'untested' && isAwaitingBuild(r.app, r.it)) c.awaiting++;
    else c[st]++;
  }
  return c;
}

function ring(c){
  const done = c.pass, total = Math.max(c.total, 1);
  const R = 22, CIRC = 2*Math.PI*R;
  const frac = done/total;
  const color = c.fail||c['needs-change'] ? 'var(--change)' : (done===c.total ? 'var(--pass)' : '#4d8df0');
  return '<svg class="ring" viewBox="0 0 52 52">'
    + '<circle cx="26" cy="26" r="'+R+'" fill="none" stroke="var(--card2)" stroke-width="5"/>'
    + '<circle cx="26" cy="26" r="'+R+'" fill="none" stroke="'+color+'" stroke-width="5" stroke-linecap="round" '
    + 'stroke-dasharray="'+(CIRC*frac).toFixed(1)+' '+CIRC.toFixed(1)+'" transform="rotate(-90 26 26)"/>'
    + '<text x="26" y="30" text-anchor="middle" font-size="12" fill="var(--text)" font-weight="600">'
    + Math.round(frac*100) + '%</text></svg>';
}

function header(title, items, backHref){
  const c = counts(items);
  const segs = [['pass','var(--pass)'],['fail','var(--fail)'],['needs-change','var(--change)'],
    ['retest','var(--retest)'],['blocked','var(--blocked)'],['awaiting','#39404f'],['untested','var(--untested)']];
  let bar = '';
  for (const [st,col] of segs){
    const w = c.total ? (100*c[st]/c.total) : 0;
    if (w>0) bar += '<div style="width:'+w+'%;background:'+col+'"></div>';
  }
  document.getElementById('hdr').innerHTML =
    '<div class="row">' + (backHref ? '<a class="back" href="'+backHref+'">&#8249; Apps</a>' : '')
    + '<h1>'+esc(title)+'</h1></div>'
    + '<div class="progressbar">'+bar+'</div>'
    + '<div class="counts">'+c.pass+' pass &middot; '+c.fail+' fail &middot; '+c['needs-change']+' needs-change &middot; '
    + c.retest+' retest &middot; '+c.blocked+' blocked &middot; '+c.untested+' untested'
    + (c.awaiting?' &middot; '+c.awaiting+' awaiting build':'')+' &middot; '+c.total+' total</div>';
}

function renderAppList(){
  header('QA — '+DATA.round, DATA.apps.flatMap(itemsOf), null);
  let h = '<div class="applist">';
  for (const app of DATA.apps){
    const items = itemsOf(app);
    const c = counts(items);
    let badges = '';
    if (c.fail) badges += '<span class="badge fail">'+c.fail+' fail</span>';
    if (c['needs-change']) badges += '<span class="badge change">'+c['needs-change']+' needs-change</span>';
    if (c.retest) badges += '<span class="badge retest">'+c.retest+' retest</span>';
    if (c.awaiting) badges += '<span class="badge await">'+c.awaiting+' awaiting build</span>';
    if (c.blocked === c.total) badges += '<span class="badge blocked">all blocked</span>';
    const rc = rcOf(app);
    if (rc.submitted) badges += '<span class="badge submitted">submitted &#10003; '+esc(rc.submitted.version)+'</span>';
    else if (rc.ready && rc.rocketApp && rc.releaseVersion) badges += '<span class="badge ready">ready to submit</span>';
    else if (rc.ready) badges += '<span class="badge ready">RC &mdash; no release staged</span>';
    h += '<a class="app" href="#/app/'+encodeURIComponent(app._file)+'">'+ring(c)
      + '<div class="appmeta"><div class="name">'+esc(app.app)+'</div>'
      + '<div class="sub">'+esc(app.version||'')+(app.build?' ('+esc(app.build)+')':'')
      + (app.currentBuild!=null?' &middot; build '+esc(app.currentBuild):'')
      + ' &middot; '+c.total+' items</div>'
      + (badges?'<div class="badges">'+badges+'</div>':'')
      + '</div><div class="chev">&#8250;</div></a>';
  }
  h += '</div>';
  document.getElementById('main').innerHTML = h;
}

function rcOf(app){ return (DATA.rc || {})[app.app] || {}; }

// Green release-candidate banner for the app page. The Submit button is the
// REAL submission path (rocket submit via the server) behind a confirmation
// modal — a mistapped checkbox alone can never ship to App Review.
function rcBanner(app){
  const rc = rcOf(app);
  if (rc.submitted){
    return '<div class="rcbar">Submitted &#10003; '+esc(app.app)+' '+esc(rc.submitted.version)
      + '<div class="sub">sent to App Review at '+esc(rc.submitted.at.replace('T',' ').slice(0,16))+'</div></div>';
  }
  if (!rc.ready) return '';
  if (!rc.rocketApp || !rc.releaseVersion){
    return '<div class="rcbar">All '+rc.total+' items passed &mdash; RC'
      + '<div class="sub">no release staged (checklist has no rocketApp/releaseVersion)</div></div>';
  }
  return '<div class="rcbar">All '+rc.total+' items passed &mdash; Ready to submit'
    + '<button class="submitbtn" data-v="'+esc(app.app)+'" onclick="confirmSubmit(this.dataset.v)">Submit '
    + esc(app.app)+' '+esc(rc.releaseVersion)+' for App Review&hellip;</button></div>';
}

function passesFilters(rec){
  const st = stateOf(rec.it).status;
  // 'untested' nag filter skips awaiting-build items — they need a TestFlight
  // build, not the tester (they still render in the plain section listing).
  if (filters.status === 'untested' && (st !== 'untested' || isAwaitingBuild(rec.app, rec.it))) return false;
  if (filters.status === 'attention' && st !== 'fail' && st !== 'needs-change') return false;
  if (filters.status === 'retest' && st !== 'retest') return false;
  if (filters.tags.size){
    const tags = rec.it.tags || [];
    let hit = false;
    for (const t of filters.tags) if (tags.includes(t)) hit = true;
    if (!hit) return false;
  }
  return true;
}

function card(rec){
  const it = rec.it;
  const s = stateOf(it);
  const isOpen = !!open[it.id];
  const awaiting = isAwaitingBuild(rec.app, it);
  // build chip: awaiting (greyed; still tappable for notes) > retest reminder
  // (build shipped — update TestFlight before retesting) > plain minimum
  let bchip = '';
  if (it.minBuild != null){
    if (awaiting) bchip = '<span class="tag bwait">&#9203; awaiting build '+esc(it.minBuild)+'</span>';
    else if (s.status === 'retest') bchip = '<span class="tag bupdate">update TestFlight to build '+esc(it.minBuild)+' first</span>';
    else bchip = '<span class="tag bmin">build &ge; '+esc(it.minBuild)+'</span>';
  }
  let h = '<div class="card st-'+s.status+(awaiting && s.status==='untested'?' awaiting':'')+'" id="card-'+esc(it.id)+'">';
  h += '<div class="ititle"><span>'+esc(it.title)+'</span>'
    + (s.updatedAt?'<span class="stamp">'+esc(s.updatedAt.slice(11,16))+'</span>':'') + '</div>';
  if (bchip || (it.tags && it.tags.length)) h += '<div class="tags">'+bchip+(it.tags||[]).map(t=>'<span class="tag">'+esc(t)+'</span>').join('')+'</div>';
  if (it.blocked) h += '<div class="blockedwhy">&#128683; blocked: '+esc(it.blocked)+'</div>';
  h += '<div class="toggle" data-v="'+esc(it.id)+'" onclick="toggleDetail(this.dataset.v)">'+(isOpen?'&#9662; hide':'&#9656; steps &amp; expected')+'</div>';
  h += '<div class="detail'+(isOpen?' open':'')+'">';
  if (it.steps && it.steps.length) h += '<ol class="steps">'+it.steps.map(st2=>'<li>'+esc(st2)+'</li>').join('')+'</ol>';
  if (it.expected) h += '<div class="expected"><b>Expect:</b> '+esc(it.expected)+'</div>';
  h += '</div>';
  h += '<div class="btns">';
  for (const st2 of CYCLE){
    const on = s.status === st2 ? ' class="on-'+st2+'"' : '';
    h += '<button'+on+' data-v="'+esc(it.id)+'" onclick="setStatus(this.dataset.v,\\''+st2+'\\')">'+ICONS[st2]+'</button>';
  }
  h += '</div>';
  h += '<textarea class="note" placeholder="notes&hellip;" data-v="'+esc(it.id)+'" oninput="noteChanged(this.dataset.v,this.value)">'+esc(s.note||'')+'</textarea>';
  h += '<div class="savedot" id="save-'+esc(it.id)+'"></div>';
  h += '</div>';
  return h;
}

function renderApp(file){
  const app = DATA.apps.find(a => a._file === file);
  if (!app){ location.hash = '#/'; return; }
  const items = itemsOf(app);
  header(app.app + (app.version ? ' '+app.version : '')
    + (app.currentBuild != null ? ' \\u00B7 build '+app.currentBuild : ''), items, '#/');

  const allTags = [...new Set(items.flatMap(r => r.it.tags || []))].sort();
  let h = '<div class="filters">';
  for (const [key,label] of [['untested','untested'],['attention','failed'],['retest','needs retest']]){
    h += '<span class="chip'+(filters.status===key?' on':'')+'" onclick="setStatusFilter(\\''+key+'\\')">'+label+'</span>';
  }
  for (const t of allTags){
    h += '<span class="chip'+(filters.tags.has(t)?' on':'')+'" data-v="'+esc(t)+'" onclick="toggleTag(this.dataset.v)">'+esc(t)+'</span>';
  }
  h += '</div>';

  h += rcBanner(app);

  // amber retest queue first
  const retests = items.filter(r => stateOf(r.it).status === 'retest' && passesFilters(r));
  if (retests.length){
    h += '<div class="retestbar">&#9888; '+retests.length+' item(s) fixed by Claude &mdash; please retest</div>';
    h += '<div class="section">Retest queue</div>';
    for (const r of retests) h += card(r);
  }

  let shown = 0;
  for (const sec of app.sections || []){
    const recs = (sec.items || []).map(it => ({sec: sec.title, it, app}))
      .filter(r => passesFilters(r) && stateOf(r.it).status !== 'retest');
    if (!recs.length) continue;
    h += '<div class="section">'+esc(sec.title)+'</div>';
    for (const r of recs){ h += card(r); shown++; }
  }
  if (!shown && !retests.length) h += '<div class="empty">nothing matches the current filters</div>';
  document.getElementById('main').innerHTML = h;
}

function render(){
  if (!DATA) return;
  const m = location.hash.match(/^#\\/app\\/(.+)$/);
  if (m) renderApp(decodeURIComponent(m[1]));
  else renderAppList();
}

// ---- interactions
window.toggleDetail = (id) => { open[id] = !open[id]; render(); };
window.setStatusFilter = (key) => { filters.status = filters.status === key ? null : key; render(); };
window.toggleTag = (t) => { filters.tags.has(t) ? filters.tags.delete(t) : filters.tags.add(t); render(); };

window.setStatus = (id, st) => {
  const cur = DATA.state.items[id] || {};
  const next = cur.status === st ? 'untested' : st;   // tap again to clear
  cur.status = next; cur.updatedAt = new Date().toISOString();
  DATA.state.items[id] = cur;
  post({ id, status: next });
  render();
};

// ---- submit review sheet (explicit tap-through; never auto-submits)
// Submit tap → full-screen review of WHAT WILL BE SUBMITTED: the live ASC
// draft metadata + screenshots from /api/submit-preview. The sheet's green
// button is the final confirm and runs the existing /api/submit flow
// unchanged. A failed preview shows a warning but never blocks submission.
window.confirmSubmit = async (appName) => {
  const rc = (DATA.rc || {})[appName];
  if (!rc || !rc.ready || !rc.releaseVersion) return;
  const sh = document.getElementById('sheet');
  sh.innerHTML = sheetShell(appName, rc, '<div class="spinner"></div>', null);
  sh.className = 'sheet open';
  let j = null, err = null;
  try {
    const r = await api('/api/submit-preview?app=' + encodeURIComponent(appName));
    j = await r.json();
    if (j && j.error) { err = j.error; j = null; }
  } catch (e) { err = 'network error: ' + e.message; }
  if (!sh.className.includes('open')) return;   // cancelled while loading
  sh.innerHTML = sheetShell(appName, rc, sheetBody(j, err), j);
};

function platName(p){ return p === 'IOS' ? 'iOS' : p === 'MAC_OS' ? 'macOS' : p === 'TV_OS' ? 'tvOS' : p; }

function sheetShell(appName, rc, bodyHtml, preview){
  let pills = '';
  for (const p of (preview && preview.platforms) || []){
    pills += '<span class="platpill">' + esc(platName(p.platform))
      + (p.build ? ' build ' + esc(p.build) : ' \\u26A0 no build')
      + (p.appStoreState ? ' \\u00B7 ' + esc(p.appStoreState) : '') + '</span>';
  }
  return '<div class="shead"><h2>Review submission &mdash; ' + esc(appName) + '</h2>'
    + '<div class="sub">' + esc(rc.rocketApp || '') + ' ' + esc(rc.releaseVersion)
    + ' &middot; this is what App Review will see</div>'
    + (pills ? '<div class="platpills">' + pills + '</div>' : '')
    + '</div>'
    + '<div class="sbody">' + bodyHtml + '</div>'
    + '<div class="sbar"><button onclick="closeSheet()">Cancel</button>'
    + '<button class="go" data-v="' + esc(appName) + '" onclick="sheetSubmit(this.dataset.v)">Submit for App Review</button></div>';
}

function sheetBody(j, err){
  let h = '';
  if (err) h += '<div class="warnbar">&#9888; Preview unavailable &mdash; you can still submit; rocket re-validates everything.\\n' + esc(err) + '</div>';
  if (!j) return h || '<div class="empty">no preview</div>';
  if (j.warnings && j.warnings.length) h += '<div class="warnbar">&#9888; Preview is partial:\\n' + j.warnings.map(esc).join('\\n') + '</div>';
  if (!j.platforms || !j.platforms.length) return h + '<div class="empty">no ' + esc(j.releaseVersion) + ' draft found in App Store Connect</div>';
  const multiPlat = j.platforms.length > 1;
  for (const p of j.platforms){
    if (multiPlat) h += '<div class="ptitle">' + esc(platName(p.platform))
      + (p.build ? ' &middot; build ' + esc(p.build) : '')
      + (p.appStoreState ? ' &middot; ' + esc(p.appStoreState) : '') + '</div>';
    const multiLoc = (p.locales || []).length > 1;
    for (const loc of p.locales || []){
      if (multiLoc) h += '<div class="ptitle">' + esc(loc.locale) + '</div>';
      h += localeBlock(loc);
    }
  }
  return h;
}

function localeBlock(loc){
  let h = '';
  if (loc.whatsNew) h += '<div class="metacard"><div class="label">What\\u2019s New</div><div class="whatsnew">' + esc(loc.whatsNew) + '</div></div>';
  if (loc.description) h += '<div class="metacard"><div class="label">Description</div>'
    + '<div class="toggle" onclick="toggleDesc(this)">&#9656; show full description</div>'
    + '<div class="desc">' + esc(loc.description) + '</div></div>';
  let kv = '';
  if (loc.keywords) kv += '<div class="kv"><b>Keywords:</b> ' + esc(loc.keywords) + '</div>';
  if (loc.promotionalText) kv += '<div class="kv"><b>Promo:</b> ' + esc(loc.promotionalText) + '</div>';
  if (loc.supportUrl) kv += '<div class="kv"><b>Support:</b> ' + esc(loc.supportUrl) + '</div>';
  if (loc.marketingUrl) kv += '<div class="kv"><b>Marketing:</b> ' + esc(loc.marketingUrl) + '</div>';
  if (kv) h += '<div class="metacard">' + kv + '</div>';
  for (const set of loc.screenshotSets || []){
    h += '<div class="shotlabel"><span class="dev">' + esc(set.deviceName || set.displayType) + '</span>'
      + '<span class="cnt">' + set.count + ' screenshot' + (set.count === 1 ? '' : 's') + '</span></div>';
    h += '<div class="strip">' + (set.screenshots || []).filter(s => s.thumbUrl)
      .map(s => '<img loading="lazy" src="' + esc(s.thumbUrl) + '" alt="' + esc(s.fileName || '') + '">').join('')
      + '</div>';
  }
  return h;
}

window.toggleDesc = (el) => {
  const d = el.nextElementSibling;
  d.classList.toggle('open');
  el.innerHTML = d.classList.contains('open') ? '&#9662; hide description' : '&#9656; show full description';
};
window.closeSheet = () => {
  const sh = document.getElementById('sheet');
  sh.className = 'sheet'; sh.innerHTML = '';
};
window.sheetSubmit = (appName) => { closeSheet(); doSubmit(appName); };
window.closeModal = () => {
  const w = document.getElementById('modalwrap');
  w.className = 'modalwrap'; w.innerHTML = '';
};
window.doSubmit = async (appName) => {
  const w = document.getElementById('modalwrap');
  w.className = 'modalwrap open';
  w.innerHTML = '<div class="modal"><h2>Submitting '+esc(appName)+'&hellip;</h2>'
    + '<p>Preflighting the draft and talking to App Store Connect. Keep this page open.</p></div>';
  let r, j;
  try {
    r = await api('/api/submit', { method:'POST', headers:{'Content-Type':'application/json'},
      body: JSON.stringify({ app: appName }) });
    j = await r.json();
  } catch (e) { j = { ok:false, error: 'network error: '+e.message }; }
  if (j.ok){
    w.innerHTML = '<div class="modal"><h2>Submitted &#10003;</h2>'
      + '<p>'+esc(appName)+' '+esc(j.submission.version)+' is on its way to App Review.</p>'
      + '<div class="row2"><button class="go" onclick="closeModal()">Done</button></div></div>';
  } else {
    const stage = r && r.status === 409 ? 'stage first: ' : '';
    w.innerHTML = '<div class="modal"><h2>Not submitted</h2>'
      + '<p class="out">'+stage+esc(j.error || 'unknown error')+'</p>'
      + '<div class="row2"><button onclick="closeModal()">Close</button></div></div>';
  }
  try { const f = await (await api('/api/round')).json(); DATA.state = f.state; DATA.rc = f.rc; render(); } catch (e) {}
};

window.noteChanged = (id, val) => {
  const cur = DATA.state.items[id] || { status: 'untested' };
  cur.note = val; DATA.state.items[id] = cur;
  document.getElementById('save-'+id).textContent = 'typing\\u2026';
  clearTimeout(noteTimers[id]);
  noteTimers[id] = setTimeout(() => {
    post({ id, note: val }, () => {
      const el = document.getElementById('save-'+id);
      if (el) el.textContent = 'saved';
    });
  }, 600);
};

function post(payload, ok){
  api('/api/state', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload) })
    .then(r => { if (!r.ok) throw new Error('http '+r.status); return r.json(); })
    .then(j => {
      if (j.rc){
        const changed = JSON.stringify(j.rc) !== JSON.stringify(DATA.rc);
        DATA.rc = j.rc;
        // re-render to reveal/clear the submit banner — but never yank focus mid-note
        if (changed && !(document.activeElement && document.activeElement.tagName === 'TEXTAREA')) render();
      }
      document.getElementById('offline').style.display='none'; flushPending(); if (ok) ok();
    })
    .catch(() => { pending.push(payload); document.getElementById('offline').style.display='block'; setTimeout(flushPending, 3000); });
}
function flushPending(){
  if (!pending.length) return;
  const p = pending.shift();
  post(p);
}

async function load(){
  const r = await api('/api/round');
  DATA = await r.json();
  render();
}
window.addEventListener('hashchange', render);
// refresh state when returning to the app list (picks up Claude's retest marks)
setInterval(async () => {
  if (document.activeElement && document.activeElement.tagName === 'TEXTAREA') return;
  try {
    if (document.getElementById('modalwrap').className.includes('open')) return;
    if (document.getElementById('sheet').className.includes('open')) return;
    const r = await api('/api/round'); const fresh = await r.json();
    DATA.state = fresh.state; DATA.rc = fresh.rc; render();
  } catch (e) {}
}, 15000);
load();
</script>
</body>
</html>
`;

// ---------------------------------------------------------------- main

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] ?? 'serve';
const round = args.round ?? latestRound();
if (!round) {
  console.error('No rounds found in checklists/. Author one first (see README.md).');
  process.exit(1);
}

if (cmd === 'serve') {
  cmdServe(round, Number(args.port ?? 4400), args.lan === true);
} else if (cmd === 'summary') {
  cmdSummary(round);
} else if (cmd === 'rc-status') {
  cmdRcStatus(round);
} else if (cmd === 'reset') {
  if (!args.round) {
    console.error('reset requires an explicit --round to avoid wiping the wrong state.');
    process.exit(1);
  }
  cmdReset(args.round);
} else {
  console.error(`Unknown command: ${cmd}. Use: serve | summary | rc-status | reset`);
  process.exit(1);
}
