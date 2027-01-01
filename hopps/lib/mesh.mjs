// Hopps mesh — several installs (the Mac, a NAS in Docker…) sharing one picture.
//
//   • Heartbeats: every node asks its peers for /api/mesh/status each minute.
//   • Leader: the alive node with the lowest `priority` (ties → name) runs the collectors,
//     inbox, insights and scheduled reports, so store APIs are never hit twice. If the Mac
//     sleeps, the NAS takes over within `leaderTimeoutMinutes`, and hands back when it returns.
//   • Replication: every node pulls rows changed since its cursor from every alive peer
//     (tables in db.REPLICATED, stamped with `mu`), last-writer-wins by `mu`. Merged rows keep
//     the peer's stamp (mesh_state.merging), so nothing ping-pongs.
//   • Work: jobs (Claude fixes, releases, resubmits, triage) run only on a "worker" — a node
//     with Xcode + the claude CLI. A dashboard action on a non-worker node is forwarded to an
//     alive worker; job lists are read from it too.
//   • Auth: peers present the shared mesh token (keychain "mesh-token" / HOPPS_MESH_TOKEN) as a
//     bearer token, compared in constant time. Run peers only over your tailnet.
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { timingSafeEqual } from 'node:crypto';
import { all, get, exec, open, kvGet, kvSet, now, REPLICATED } from './db.mjs';
import { loadConfig, getSecret } from './config.mjs';
import { claudePath } from './claude.mjs';
import { chromePath } from './browser.mjs';
import { endpointAllowed } from './webpush.mjs';
import { safeIpaName } from './ipa-name.mjs';
import { log } from './brand.mjs';

// The one version string: package.json.
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const peers = new Map(); // name → { ok, at, status, error }

// kv keys worth replicating: "already read" markers and collector state, never per-node cursors.
const LOCAL_ID = new Set(['tickets', 'plans', 'insights']); // autoincrement ids differ per node
const KV_SHARED =/^(asc-sales:|play-rep:|imap:|imap-apple:|cf-|asc-arr:|asc-app:|asc-ari:|asc-sku-map$|fx-usd$|auto-resubmit:|x-last$|asc-tfcrash:)/;

export function selfName(cfg) { return cfg.mesh?.node || hostname().split('.')[0].toLowerCase(); }

export function capabilities() {
  const appleBuild = process.platform === 'darwin' && existsSync('/usr/bin/xcodebuild');
  const claude = existsSync(claudePath({})) || claudePath({}) !== 'claude';
  return { appleBuild, claude, chrome: Boolean(chromePath()), worker: appleBuild && claude, platform: process.platform };
}

export async function status(cfg) {
  return { node: selfName(cfg), priority: cfg.mesh?.priority ?? 1, version: VERSION, now: now(), capabilities: capabilities(), leader: await isLeader(cfg), lastCycle: kvGet('mesh-last-cycle') };
}

// ---- auth ----------------------------------------------------------------------------------
let warnedWeak = false;
export async function meshTokenOk(header) {
  const token = await getSecret('mesh-token');
  const got = Buffer.from(String(header || '').replace(/^Bearer\s+/i, ''));
  if (!token) return false;
  if (token.length < 32 && !warnedWeak) { warnedWeak = true; log('security', 'the mesh token is shorter than 32 characters — replace it (hopps mesh token --rotate)'); }
  const want = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want);
}

// What a request carrying the mesh token may reach (WORKER_ROUTES: the actions a node forwards).
const PEER_READS = /^\/api\/mesh\/(status|pull|vapid|adhoc\/[^/]+\/[^/]+)$/;
export function peerRouteAllowed(method, path) {
  if (PEER_READS.test(path)) return method === 'GET' || method === 'HEAD';
  return (method === 'GET' || method === 'POST') && WORKER_ROUTES.some((re) => re.test(path));
}

// The token is a password for the whole mesh, so it never crosses a network in the clear unless
// the owner says that network is fine. Returns why a peer URL is refused, or null.
export function peerUrlProblem(raw, cfg) {
  let url;
  try { url = new URL(raw); } catch { return `not a URL: ${raw}`; }
  if (url.protocol === 'https:') return null;
  if (url.protocol !== 'http:') return `a peer URL is https (not ${url.protocol})`;
  if (['localhost', '[::1]'].includes(url.hostname) || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)) return null;
  const sameOrigin = (u) => { try { return new URL(u).origin === url.origin; } catch { return false; } };
  if (cfg.mesh?.allowInsecure === true || (cfg.mesh?.peers || []).some((p) => p.insecure === true && sameOrigin(p.url))) return null;
  return `not sending the mesh token over plain http to ${url.host}: use https, or set mesh.allowInsecure (HOPPS_MESH_ALLOW_INSECURE=1)`;
}
async function assertPeerUrl(raw) {
  const problem = peerUrlProblem(raw, await loadConfig());
  if (problem) throw new Error(problem);
}

// A fresh connection per request (agent: false). Peer traffic is a few requests a minute, and a
// pooled keep-alive socket goes silently dead when the peer (or its container) restarts — with
// fetch's pool every heartbeat then hung until timeout until this daemon was restarted.
async function peerFetch(peer, path, { method = 'GET', body, timeout = 20_000 } = {}) {
  const token = await getSecret('mesh-token');
  if (!token) throw new Error('no mesh token (hopps mesh token)');
  await assertPeerUrl(peer.url);
  const url = new URL(peer.url.replace(/\/$/, '') + path);
  const { request } = await import(url.protocol === 'https:' ? 'node:https' : 'node:http');
  const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
  const { status, text } = await new Promise((resolve, reject) => {
    const req = request(url, {
      method, agent: false, timeout,
      headers: { authorization: `Bearer ${token}`, 'x-hopps': '1', 'content-type': 'application/json', 'x-hopps-node': peer.self || '', connection: 'close', ...(payload ? { 'content-length': payload.length } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('peer request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
  let j; try { j = JSON.parse(text); } catch { j = { raw: text }; }
  if (status < 200 || status >= 300) throw Object.assign(new Error(j.error || `${status}`), { status });
  return j;
}

// A file from a peer (an ad-hoc .ipa), streamed to disk — peerFetch is for JSON.
export async function peerDownload(cfg, name, path, dest) {
  const p = (cfg.mesh?.peers || []).find((x) => x.name === name);
  if (!p) throw new Error(`no mesh peer named ${name}`);
  const token = await getSecret('mesh-token');
  if (!token) throw new Error('no mesh token (hopps mesh token)');
  await assertPeerUrl(p.url);
  const url = new URL(p.url.replace(/\/$/, '') + path);
  const { request } = await import(url.protocol === 'https:' ? 'node:https' : 'node:http');
  const { createWriteStream } = await import('node:fs');
  const { pipeline } = await import('node:stream/promises');
  await new Promise((resolve, reject) => {
    const req = request(url, { agent: false, timeout: 60_000, headers: { authorization: `Bearer ${token}`, 'x-hopps-node': selfName(cfg), connection: 'close' } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${name} answered ${res.statusCode} for ${path}`)); }
      pipeline(res, createWriteStream(dest, { mode: 0o600 })).then(resolve, reject);
    });
    req.on('timeout', () => req.destroy(new Error('peer download stalled')));
    req.on('error', reject);
    req.end();
  });
}

// The first configured peer that answers `path` (e.g. the shared VAPID key for Web Push).
export async function askPeers(cfg, path) {
  for (const p of cfg.mesh?.peers || []) {
    try { return await peerFetch({ ...p, self: selfName(cfg) }, path, { timeout: 10_000 }); } catch { /* next */ }
  }
  return null;
}

/** What every peer that can be reached answers. */
export async function askAllPeers(cfg, path) {
  return (await Promise.all((cfg.mesh?.peers || []).map((p) => peerFetch({ ...p, self: selfName(cfg) }, path, { timeout: 10_000 }).catch(() => null)))).filter(Boolean);
}

// ---- heartbeats + leader ---------------------------------------------------------------------
export async function heartbeat(cfg) {
  for (const p of cfg.mesh?.peers || []) {
    try {
      const s = await peerFetch({ ...p, self: selfName(cfg) }, '/api/mesh/status', { timeout: 10_000 });
      peers.set(p.name, { ok: true, at: Date.now(), status: s, url: p.url });
    } catch (e) {
      const prev = peers.get(p.name) || {};
      peers.set(p.name, { ...prev, ok: false, error: e.message, url: p.url, lastFail: Date.now() });
    }
  }
}

function alivePeers(cfg) {
  const timeout = (cfg.mesh?.leaderTimeoutMinutes || 4) * 60_000;
  // Alive = answered recently. One missed heartbeat doesn't demote a peer until the timeout passes.
  return [...peers.entries()].filter(([, s]) => s.at && Date.now() - s.at < timeout).map(([name, s]) => ({ name, ...s }));
}

export async function isLeader(cfg) {
  if (!cfg.mesh?.peers?.length) return true;
  const me = { name: selfName(cfg), priority: cfg.mesh?.priority ?? 1 };
  const contenders = [me, ...alivePeers(cfg).map((p) => ({ name: p.name, priority: p.status?.priority ?? 99 }))];
  contenders.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return contenders[0].name === me.name;
}

export function meshView(cfg) {
  return [...peers.entries()].map(([name, s]) => ({ name, url: s.url, ok: Boolean(s.ok), lastSeen: s.at ? new Date(s.at).toISOString() : null, error: s.ok ? null : s.error, ...(s.status ? { priority: s.status.priority, leader: s.status.leader, version: s.status.version, capabilities: s.status.capabilities } : {}) }));
}

export function workerPeer(cfg) {
  return alivePeers(cfg).filter((p) => p.status?.capabilities?.worker).sort((a, b) => (a.status.priority ?? 99) - (b.status.priority ?? 99))[0] || null;
}

// ---- replication ---------------------------------------------------------------------------
export function exportRows(table, since, limit = 2000) {
  if (!REPLICATED[table]) throw Object.assign(new Error('not a replicated table'), { status: 400 });
  // Cursor = "mu|rowid": many rows can share one mu (a bulk upsert, or the migration that
  // stamped everything at once), so rowid breaks ties and paging never stalls or skips.
  const n = Math.min(Number(limit) || 2000, 5000);
  const [smu = '', srow = '0'] = String(since || '').split('|');
  let rows = all(`SELECT rowid AS _rowid, * FROM ${table} WHERE mu > ? OR (mu = ? AND rowid > ?) ORDER BY mu, rowid LIMIT ?`, smu, smu, Number(srow) || 0, n);
  const more = rows.length === n;
  const tail = rows.at(-1);
  const last = tail ? `${tail.mu}|${tail._rowid}` : null;
  rows = rows.map(({ _rowid, ...r }) => r);
  if (table === 'kv') rows = rows.filter((r) => KV_SHARED.test(r.k));
  if (LOCAL_ID.has(table)) rows = rows.map(({ id, ...r }) => r); // node-local ids
  return { rows, last, more };
}

// A peer is another install that can be broken into (a NAS node may face a LAN), so what it sends is
// checked on the way IN too; filtering its export is its own business. `worker` = this node runs
// builds and holds the store keys. Returns false for a row to drop.
const UDID = /^[0-9A-Fa-f-]{24,40}$/;
const parsed = (s) => { try { return JSON.parse(s); } catch { return null; } };
export function acceptRow(table, row, { worker }) {
  if (table === 'kv') return KV_SHARED.test(String(row.k));
  // A push subscription is a URL Hopps will POST to: real push services only.
  if (table === 'push_subs') return Number(row.removed) === 1 || endpointAllowed(row.endpoint);
  if (table !== 'snapshots' || row.source !== 'adhoc') return true;
  const v = parsed(row.json);
  if (v === null) return false;
  if (row.key === 'build' && !String(row.app).startsWith('_') && !safeIpaName(v.file)) return false;
  if (!worker) return true;
  // On a worker, which projects get built and which devices get signed for are decided HERE (the
  // dashboard's actions are forwarded to it). The one thing a peer may add is a device that
  // enrolled on it and waits for approval.
  if (row.app !== '_device' || v.status !== 'pending' || v.udid !== row.key || !UDID.test(row.key)) return false;
  const mine = get(`SELECT json FROM snapshots WHERE source = 'adhoc' AND app = '_device' AND lower(key) = lower(?) AND json_extract(json, '$.status') = 'allowed'`, row.key);
  return !mine;
}

export function mergeRows(table, rows, { worker = capabilities().worker } = {}) {
  const keys = REPLICATED[table];
  if (!keys || !rows.length) return 0;
  const d = open();
  const localCols = new Set(all(`PRAGMA table_info(${table})`).map((c) => c.name));
  let applied = 0;
  d.exec('BEGIN');
  exec('UPDATE mesh_state SET merging = 1');
  try {
    for (const row of rows) {
      // `id` is node-local (autoincrement) only for these; for reviews/review_cycles it IS the key.
      const cols = Object.keys(row).filter((c) => localCols.has(c) && !(c === 'id' && LOCAL_ID.has(table)));
      if (!keys.every((k) => k in row) || !row.mu || !acceptRow(table, row, { worker })) continue;
      const local = get(`SELECT mu FROM ${table} WHERE ${keys.map((k) => `${k} IS ?`).join(' AND ')}`, ...keys.map((k) => row[k]));
      if (local && local.mu && local.mu >= row.mu) continue; // ours is as new or newer
      const updates = cols.filter((c) => !keys.includes(c)).map((c) => `${c} = excluded.${c}`).join(', ');
      exec(`INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
        ON CONFLICT (${keys.join(', ')}) DO UPDATE SET ${updates || `${keys[0]} = excluded.${keys[0]}`}`, ...cols.map((c) => row[c]));
      applied++;
    }
    exec('UPDATE mesh_state SET merging = 0');
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    exec('UPDATE mesh_state SET merging = 0');
    throw e;
  }
  return applied;
}

export async function pullAll(cfg) {
  const out = {};
  for (const p of alivePeers(cfg)) {
    const peer = { name: p.name, url: p.url, self: selfName(cfg) };
    for (const table of Object.keys(REPLICATED)) {
      const ck = `mesh-cursor:${p.name}:${table}`;
      let since = kvGet(ck) || '';
      for (let page = 0; page < 50; page++) {
        // A peer on an older Hopps doesn't have a newer table yet (400): skip it, keep pulling the rest.
        const j = await peerFetch(peer, `/api/mesh/pull?table=${table}&since=${encodeURIComponent(since)}&limit=2000`, { timeout: 60_000 })
          .catch((e) => { if (e.status === 400) return null; throw e; });
        if (!j) break;
        const n = mergeRows(table, j.rows || []);
        if (n) out[`${p.name}.${table}`] = (out[`${p.name}.${table}`] || 0) + n;
        if (!j.last) break;
        since = j.last;
        kvSet(ck, since);
        if (!j.more) break;
      }
    }
  }
  return out;
}

// ---- forwarding ----------------------------------------------------------------------------
// Dashboard actions that start or read jobs live on a worker. Node-local ids are rewritten to
// mesh-wide ones (ticket → m:<msgid>, plan → u:<uid>, insight → k:<key>) before forwarding.
export const WORKER_ROUTES = [
  /^\/api\/jobs(\/|$)/, /^\/api\/fix$/, /^\/api\/digest$/,
  /^\/api\/tickets\/[^/]+\/(fix|triage)$/, /^\/api\/reviews\/[^/]+\/draft$/,
  /^\/api\/app\/[^/]+\/(release-plan|release|qa)$/, /^\/api\/review\/[^/]+\/(reason|resubmit)$/,
  /^\/api\/plans\/[^/]+\/fix$/, /^\/api\/insights\/[^/]+\/act$/,
  /^\/api\/crashes\/[^/]+\/(fix|status|triage)$/,
  /^\/api\/adhoc\/(device|build)\//, /^\/api\/adhoc\/apps$/, // builds + project files live on the Mac
  /^\/api\/growth$/, // the sales loop's tests live on the worker
  /^\/api\/organizer-sweep$/, // Organizer sweep: needs Xcode on the Mac
];

function globalize(path) {
  return path
    .replace(/^\/api\/tickets\/(\d+)\//, (m, id) => { const t = get('SELECT msgid FROM tickets WHERE id = ?', Number(id)); return t ? `/api/tickets/m:${encodeURIComponent(t.msgid)}/` : m; })
    .replace(/^\/api\/plans\/(\d+)\//, (m, id) => { const p = get('SELECT uid FROM plans WHERE id = ?', Number(id)); return p ? `/api/plans/u:${p.uid}/` : m; })
    .replace(/^\/api\/insights\/(\d+)\//, (m, id) => { const i = get('SELECT key FROM insights WHERE id = ?', Number(id)); return i ? `/api/insights/k:${encodeURIComponent(i.key)}/` : m; });
}

export async function forward(cfg, method, pathAndQuery, body) {
  const w = workerPeer(cfg);
  if (!w) throw Object.assign(new Error('The Mac (the node that runs Claude jobs and builds) is offline — try again when it is awake.'), { status: 503 });
  return peerFetch({ name: w.name, url: w.url, self: selfName(cfg) }, globalize(pathAndQuery), { method, body, timeout: 120_000 });
}

// Resolve an id that may be node-local (123) or mesh-wide (m:/u:/k:) to the local row id.
export function localId(table, param) {
  const p = decodeURIComponent(String(param));
  if (/^\d+$/.test(p)) return Number(p);
  const [kind, ...rest] = p.split(':'); const v = rest.join(':');
  if (kind === 'm' && table === 'tickets') return get('SELECT id FROM tickets WHERE msgid = ?', v)?.id ?? null;
  if (kind === 'u' && table === 'plans') return get('SELECT id FROM plans WHERE uid = ?', v)?.id ?? null;
  if (kind === 'k' && table === 'insights') return get('SELECT id FROM insights WHERE key = ?', v)?.id ?? null;
  return null;
}

// ---- loop ----------------------------------------------------------------------------------
let busy = false;
export function start() {
  const tick = async () => {
    if (busy) return; busy = true;
    try {
      const cfg = await loadConfig();
      if (!cfg.mesh?.peers?.length) return;
      await heartbeat(cfg);
      const pulled = await pullAll(cfg);
      const n = Object.values(pulled).reduce((a, b) => a + b, 0);
      if (n) log('mesh', `pulled ${n} rows (${Object.entries(pulled).map(([k, v]) => `${k} ${v}`).join(', ')})`);
      // Alerts another node raised arrive here; the leader pushes them (lib/notify.mjs).
      (await import('./notify.mjs')).flush().catch((e) => log('push', e.message));
      // Ad-hoc builds are made on the Mac; other nodes keep a copy so installs work while it sleeps.
      if (!capabilities().worker) {
        const adhoc = await import('./adhoc.mjs');
        adhoc.mirror(cfg, (node, path, dest) => peerDownload(cfg, node, path, dest)).catch((e) => log('adhoc', `mirror: ${e.message}`));
      }
    } catch (e) { log('mesh', e.message); } finally { busy = false; }
  };
  setTimeout(tick, 2_000);
  setInterval(tick, 60_000);
}
