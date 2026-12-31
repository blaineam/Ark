// Hopps storage — one SQLite file (~/.hopps/hopps.db) via Node's built-in node:sqlite.
//
// The heart is `facts`: a long, narrow time-series table every collector writes
// into the same way — (source, app, date, metric, dim, dval) → value. A total
// uses dim = '' / dval = ''; a breakdown uses e.g. dim = 'device', dval = 'iPad'.
// That one shape is what lets the dashboard chart ASC, Play, MS, Cloudflare and
// social side by side without a schema per report.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DB_PATH } from './config.mjs';

let db;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS facts (
  source TEXT NOT NULL, app TEXT NOT NULL, date TEXT NOT NULL,
  metric TEXT NOT NULL, dim TEXT NOT NULL DEFAULT '', dval TEXT NOT NULL DEFAULT '',
  value REAL NOT NULL,
  PRIMARY KEY (source, app, date, metric, dim, dval)
);
CREATE INDEX IF NOT EXISTS facts_app_metric ON facts (app, metric, date);
CREATE TABLE IF NOT EXISTS snapshots (
  source TEXT NOT NULL, app TEXT NOT NULL, key TEXT NOT NULL,
  json TEXT NOT NULL, updated TEXT NOT NULL,
  PRIMARY KEY (source, app, key)
);
CREATE TABLE IF NOT EXISTS ranks (
  date TEXT NOT NULL, app TEXT NOT NULL, country TEXT NOT NULL, chart TEXT NOT NULL,
  position INTEGER, PRIMARY KEY (date, app, country, chart)
);
CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY, store TEXT NOT NULL, app TEXT NOT NULL,
  rating INTEGER, title TEXT, body TEXT, author TEXT, territory TEXT, version TEXT,
  created TEXT, response TEXT, responded_at TEXT, draft_reply TEXT,
  seen INTEGER NOT NULL DEFAULT 0, fetched TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS reviews_app ON reviews (app, created);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  msgid TEXT UNIQUE, app TEXT, kind TEXT, subject TEXT, from_addr TEXT, received TEXT,
  body TEXT, app_version TEXT, system TEXT, device TEXT, language TEXT,
  status TEXT NOT NULL DEFAULT 'new',
  summary TEXT, category TEXT, severity TEXT, fixable INTEGER, reply_draft TEXT, plan TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, app TEXT, ticket_id INTEGER, insight_id INTEGER, review_id TEXT,
  title TEXT, prompt TEXT,
  status TEXT NOT NULL DEFAULT 'queued',
  risk TEXT, branch TEXT, worktree TEXT, repo TEXT, base TEXT,
  diff TEXT, diffstat TEXT, summary TEXT, log TEXT, commit_sha TEXT, error TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS insights (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT UNIQUE, app TEXT, severity TEXT, title TEXT, detail TEXT, action TEXT,
  status TEXT NOT NULL DEFAULT 'open', source TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS plans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  app TEXT, title TEXT NOT NULL, notes TEXT, status TEXT NOT NULL DEFAULT 'idea',
  target_version TEXT, source TEXT, sort REAL NOT NULL DEFAULT 0,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runs (
  source TEXT PRIMARY KEY, status TEXT, last_start TEXT, last_ok TEXT,
  last_error TEXT, detail TEXT
);
CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS review_cycles (
  id TEXT PRIMARY KEY,               -- store:submission id
  store TEXT NOT NULL, app TEXT NOT NULL, platform TEXT, version TEXT, version_id TEXT,
  state TEXT, outcome TEXT,          -- outcome: pending | approved | rejected | canceled
  submitted_at TEXT, in_review_at TEXT, resolved_at TEXT, first_seen TEXT NOT NULL,
  reason TEXT, reason_source TEXT, category TEXT, summary TEXT, plan TEXT, reply TEXT,
  action TEXT, action_job INTEGER, notified INTEGER NOT NULL DEFAULT 0, updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_app ON review_cycles (app, submitted_at);
-- One row per store crash issue / diagnostic signature / TestFlight crash signature (lib/crashes.mjs).
-- versions, os_versions, devices, samples, extra and triage are JSON.
CREATE TABLE IF NOT EXISTS crashes (
  id TEXT PRIMARY KEY,               -- play:<pkg>:<issue> · asc-diag:<bundle>:<kind>:<sig> · asc-tf:<bundle>:<sig>
  store TEXT NOT NULL, platform TEXT, app TEXT NOT NULL,
  kind TEXT NOT NULL,                -- crash | anr | hang | launch | disk-write | testflight-crash
  title TEXT, exception TEXT, cause TEXT, top_frame TEXT, in_app INTEGER, obfuscated INTEGER,
  first_version TEXT, last_version TEXT, versions TEXT, os_versions TEXT, devices TEXT,
  users INTEGER, events INTEGER, weight REAL, first_seen TEXT, last_seen TEXT,
  samples TEXT, store_url TEXT, extra TEXT, fingerprint TEXT,
  status TEXT NOT NULL DEFAULT 'new', -- new | fixing | fixed | regressed | ignored
  status_note TEXT, fix_job INTEGER, fixed_commit TEXT, fixed_version TEXT, fixed_at TEXT, fixed_floor TEXT,
  triage TEXT, auto_fix_at TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS crashes_app ON crashes (app, status, last_seen);
-- The sales loop's tests and its log (lib/growth.mjs). design and result are JSON. Kept on this node:
-- a mesh peer can't add a test or mark one as seen.
CREATE TABLE IF NOT EXISTS growth_tests (
  id TEXT PRIMARY KEY, app TEXT NOT NULL, step TEXT NOT NULL, lever TEXT NOT NULL, method TEXT NOT NULL,
  idea TEXT NOT NULL, original TEXT, version TEXT,
  state TEXT NOT NULL DEFAULT 'proposed', -- proposed | ready | running | kept | put_back | no_proof | stopped | void | dropped
  seen_at TEXT, started TEXT, ends TEXT, decided TEXT,
  design TEXT, result TEXT, learned TEXT, restored_at TEXT,
  created TEXT NOT NULL, updated TEXT NOT NULL
);
-- Web Push subscriptions (lib/notify.mjs). Removal is a soft delete so it replicates.
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY, p256dh TEXT NOT NULL, auth TEXT NOT NULL, name TEXT, ua TEXT,
  created TEXT NOT NULL, last_ok TEXT, last_error TEXT, removed INTEGER NOT NULL DEFAULT 0
);
-- Every alert Hopps raised, keyed for dedupe across code paths and nodes (lib/notify.mjs).
CREATE TABLE IF NOT EXISTS notifications (
  key TEXT PRIMARY KEY, type TEXT, title TEXT, body TEXT, url TEXT,
  created TEXT NOT NULL, pushed_at TEXT
);
CREATE INDEX IF NOT EXISTS notifications_created ON notifications (created);
`;

export function open(path = DB_PATH) {
  if (db) return db;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // additive migrations
  try { db.exec('ALTER TABLE jobs ADD COLUMN result TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE reviews ADD COLUMN prev_rating INTEGER'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE reviews ADD COLUMN edited_at TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE reviews ADD COLUMN history TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE jobs ADD COLUMN followup TEXT'); } catch { /* already there */ }
  // Where the drafted reply stands relative to the fix: fixed | in_review:<version> | live:<version>.
  try { db.exec('ALTER TABLE tickets ADD COLUMN reply_stage TEXT'); } catch { /* already there */ }
  // Rankings you saw yourself (Apple keeps no history): source 'manual' + your note.
  try { db.exec('ALTER TABLE ranks ADD COLUMN source TEXT'); } catch { /* already there */ }
  // Per-country breakdowns (globe, country bars) filter on source/metric/dim — index them.
  db.exec('CREATE INDEX IF NOT EXISTS facts_dim ON facts (source, metric, dim, date)');
  // Per-app totals and series (metrics.mjs): one seek per (app, store part), value included.
  db.exec('CREATE INDEX IF NOT EXISTS facts_part ON facts (app, source, metric, dim, dval, date, value)');
  try { db.exec('ALTER TABLE ranks ADD COLUMN note TEXT'); } catch { /* already there */ }
  try { db.exec('ALTER TABLE tickets ADD COLUMN reply_note TEXT'); } catch { /* already there */ }
  // A fix (or triage) job that works on a crash (crashes.id).
  try { db.exec('ALTER TABLE jobs ADD COLUMN crash_id TEXT'); } catch { /* already there */ }
  // Fix jobs. owner = 1: you typed the request on this node (the only kind that may auto-ship). context:
  // the task text frozen when the job was created, which is what you see before Start. base_sha/push_sha:
  // what was reviewed and the exact commit Approve pushes. guard: the repo's git settings at that time.
  for (const col of ['owner INTEGER', 'context TEXT', 'base_sha TEXT', 'push_sha TEXT', 'guard TEXT', 'truncated INTEGER']) {
    try { db.exec(`ALTER TABLE jobs ADD COLUMN ${col}`); } catch { /* already there */ }
  }
  // The last review state Hopps notified about for a cycle (in_review | approved | live | rejected),
  // so a state that flaps back never notifies twice. Existing cycles start at what they show now.
  try {
    db.exec('ALTER TABLE review_cycles ADD COLUMN notified_state TEXT');
    db.exec(`UPDATE review_cycles SET notified_state = CASE
      WHEN outcome = 'approved' AND state IN ('READY_FOR_SALE','READY_FOR_DISTRIBUTION','LIVE','Published') THEN 'live'
      WHEN outcome = 'approved' THEN 'approved'
      WHEN outcome = 'rejected' THEN 'rejected'
      WHEN outcome = 'pending' AND state IN ('IN_REVIEW','Certification') THEN 'in_review'
      ELSE NULL END`);
  } catch { /* already there */ }
  meshMigrate(db);
  return db;
}

// ---- mesh replication support ----------------------------------------------------------------
// Every replicated table carries `mu` (mesh-updated): a timestamp the triggers below stamp on any
// local insert/update. Peers pull rows with mu > their cursor. While merging rows that came FROM
// a peer, mesh_state.merging = 1 so the triggers stand down and the peer's mu is kept — otherwise
// two nodes would bounce the same rows back and forth forever.
export const REPLICATED = {
  facts: ['source', 'app', 'date', 'metric', 'dim', 'dval'],
  snapshots: ['source', 'app', 'key'],
  ranks: ['date', 'app', 'country', 'chart'],
  reviews: ['id'],
  review_cycles: ['id'],
  crashes: ['id'],
  insights: ['key'],
  tickets: ['msgid'],
  plans: ['uid'],
  kv: ['k'],
  push_subs: ['endpoint'],
  notifications: ['key'],
};

function meshMigrate(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS mesh_state (merging INTEGER NOT NULL);
    INSERT INTO mesh_state (merging) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM mesh_state);`);
  try { d.exec('ALTER TABLE plans ADD COLUMN uid TEXT'); } catch { /* already there */ }
  d.exec(`UPDATE plans SET uid = lower(hex(randomblob(16))) WHERE uid IS NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS plans_uid ON plans (uid);`);
  const stamp = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
  for (const t of Object.keys(REPLICATED)) {
    let added = false;
    try { d.exec(`ALTER TABLE ${t} ADD COLUMN mu TEXT`); added = true; } catch { /* already there */ }
    if (added) d.exec(`UPDATE ${t} SET mu = ${stamp} WHERE mu IS NULL`);
    d.exec(`CREATE INDEX IF NOT EXISTS ${t}_mu ON ${t} (mu);
      CREATE TRIGGER IF NOT EXISTS ${t}_mu_ins AFTER INSERT ON ${t} WHEN (SELECT merging FROM mesh_state) = 0
        BEGIN UPDATE ${t} SET mu = ${stamp}${t === 'plans' ? ', uid = coalesce(uid, lower(hex(randomblob(16))))' : ''} WHERE rowid = NEW.rowid; END;
      CREATE TRIGGER IF NOT EXISTS ${t}_mu_upd AFTER UPDATE ON ${t} WHEN (SELECT merging FROM mesh_state) = 0 AND NEW.mu IS OLD.mu
        BEGIN UPDATE ${t} SET mu = ${stamp} WHERE rowid = NEW.rowid; END;`);
  }
}

export const now = () => new Date().toISOString();
export const day = (d = new Date()) => new Date(d).toISOString().slice(0, 10);
export const daysAgo = (n) => day(Date.now() - n * 86400_000);

export function all(sql, ...p) { return open().prepare(sql).all(...p); }
export function get(sql, ...p) { return open().prepare(sql).get(...p); }
export function exec(sql, ...p) { return open().prepare(sql).run(...p); }

export function tx(fn) {
  const d = open();
  d.exec('BEGIN');
  try { const r = fn(); d.exec('COMMIT'); return r; } catch (e) { d.exec('ROLLBACK'); throw e; }
}

// Upsert many fact rows: [{source, app, date, metric, dim?, dval?, value}]
export function putFacts(rows) {
  if (!rows.length) return 0;
  const st = open().prepare(`INSERT INTO facts (source, app, date, metric, dim, dval, value)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source, app, date, metric, dim, dval) DO UPDATE SET value = excluded.value`);
  tx(() => { for (const r of rows) st.run(r.source, r.app, r.date, r.metric, r.dim || '', r.dval || '', Number(r.value) || 0); });
  return rows.length;
}

// Collapse a list of raw observations into fact rows, summing duplicates.
// obs: {date, metric, dims: {device:'iPad', ...}, value}. Writes a total row
// plus one row per (dim, value) — never cross-products, which stay cheap.
export function rollup(source, app, obs) {
  const acc = new Map();
  const add = (date, metric, dim, dval, v) => {
    const k = `${date}\u0001${metric}\u0001${dim}\u0001${dval}`;
    acc.set(k, (acc.get(k) || 0) + v);
  };
  for (const o of obs) {
    const v = Number(o.value);
    if (!Number.isFinite(v)) continue;
    add(o.date, o.metric, '', '', v);
    for (const [dim, dval] of Object.entries(o.dims || {})) {
      if (dval == null || dval === '') continue;
      add(o.date, o.metric, dim, String(dval), v);
    }
  }
  return [...acc].map(([k, value]) => {
    const [date, metric, dim, dval] = k.split('\u0001');
    return { source, app, date, metric, dim, dval, value };
  });
}

export function putSnapshot(source, app, key, obj) {
  exec(`INSERT INTO snapshots (source, app, key, json, updated) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (source, app, key) DO UPDATE SET json = excluded.json, updated = excluded.updated`,
    source, app, key, JSON.stringify(obj), now());
}

export function snapshots(source, app) {
  return all('SELECT key, json, updated FROM snapshots WHERE source = ? AND (? IS NULL OR app = ?)', source, app ?? null, app ?? null)
    .map((r) => ({ key: r.key, updated: r.updated, ...JSON.parse(r.json) }));
}

// Apps you have archived (no longer maintained): kept in a replicated snapshot so every node agrees.
export function archivedApps() {
  try { return new Set(JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'hopps' AND app = '_meta' AND key = 'archived'`)?.json || '[]')); } catch { return new Set(); }
}
export function setArchived(name, on) {
  const s = archivedApps();
  if (on) s.add(name); else s.delete(name);
  putSnapshot('hopps', '_meta', 'archived', [...s].sort());
}

export function kvGet(k) { return get('SELECT v FROM kv WHERE k = ?', k)?.v ?? null; }
export function kvSet(k, v) { exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, String(v)); }

export function runStart(source) {
  exec(`INSERT INTO runs (source, status, last_start) VALUES (?, 'running', ?)
    ON CONFLICT (source) DO UPDATE SET status = 'running', last_start = excluded.last_start`, source, now());
}
export function runOk(source, detail = '') {
  exec(`UPDATE runs SET status = 'ok', last_ok = ?, last_error = NULL, detail = ? WHERE source = ?`, now(), detail, source);
}
export function runSkip(source, detail) {
  exec(`UPDATE runs SET status = 'skipped', detail = ? WHERE source = ?`, detail, source);
}
export function runFail(source, error) {
  exec(`UPDATE runs SET status = 'error', last_error = ? WHERE source = ?`, String(error).slice(0, 2000), source);
}
