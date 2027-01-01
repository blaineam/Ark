// One way out for every Hopps alert: a Mac notification (on a Mac node), Web Push to every
// device that enabled notifications in Settings › Notifications, and ntfy (the ntfy iPhone app —
// the channel that still shows under Lockdown Mode, where Web Push is silently dropped).
//
//   notify({ type, title, body, url, key })
//     type  one of TYPES; the owner turns types on/off per device class (Settings › Notifications)
//     key   dedupe key. An alert with a key that was already raised is dropped, on every node: the
//           `notifications` table is replicated, so the API poll and an email reporting the same
//           approval (or a Mac and a NAS seeing the same event) give ONE notification.
//     url   what tapping the notification opens (a dashboard hash route, e.g. /#/review)
//
// Push delivery: only the mesh leader sends, so two nodes never push the same alert. A node that
// isn't leading just records the alert; the leader sends it after it replicates over (≤ 1 min).
// Subscriptions live in the replicated `push_subs` table, so either node can send to every device.
// Expired subscriptions (404/410 from the push service) are retired.
// Channels are independent: a failing ntfy server never holds up Web Push, and the other way round.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { all, get, exec, now, kvGet, kvSet } from './db.mjs';
import { log } from './brand.mjs';

export const TYPES = {
  review: 'Review status (submitted, in review)',
  approved: 'Approvals and going live',
  rejected: 'Rejections and store problems',
  crash: 'New crashes',
  fix: 'Fix ready to approve',
  qa: 'QA failures',
  adhoc: 'Ad hoc builds and devices',
  security: 'Leaked keys',
};
const DEFAULT_URL = { review: '/#/review', approved: '/#/review', rejected: '/#/review', crash: '/#/crashes', fix: '/#/jobs', qa: '/#/qa', adhoc: '/#/adhoc', security: '/#/security', test: '/#/settings' };

// Per-type switches, mesh-wide (a replicated snapshot). Missing = on.
export function prefs() {
  let p = {};
  try { p = JSON.parse(get(`SELECT json FROM snapshots WHERE source = 'hopps' AND app = '_meta' AND key = 'notify-prefs'`)?.json || '{}'); } catch { /* default */ }
  return Object.fromEntries(Object.keys(TYPES).map((t) => [t, p[t] !== false]));
}
export function setPrefs(next) {
  const p = { ...prefs() };
  for (const t of Object.keys(TYPES)) if (t in next) p[t] = Boolean(next[t]);
  exec(`INSERT INTO snapshots (source, app, key, json, updated) VALUES ('hopps', '_meta', 'notify-prefs', ?, ?)
    ON CONFLICT (source, app, key) DO UPDATE SET json = excluded.json, updated = excluded.updated`, JSON.stringify(p), now());
  return p;
}
export const enabled = (type) => type === 'test' || prefs()[type] !== false;

// Tests swap the outputs (Mac banner + push) for a recorder.
let sink = null;
export function _setSink(fn) { sink = fn; }

function macBanner(title, body) {
  if (process.platform !== 'darwin') { log('notify', `${title} — ${body}`); return; }
  const q = (s) => String(s).replace(/["\\]/g, '\\$&').slice(0, 200);
  execFile('osascript', ['-e', `display notification "${q(body)}" with title "🐰 ${q(title)}" sound name "Glass"`], () => {});
}

// Returns true when the alert is new (and goes out), false when it was a duplicate.
export function notify({ type = 'review', title, body = '', url, key } = {}) {
  const k = key || `once:${randomUUID()}`;
  const t = now();
  const ins = exec(`INSERT INTO notifications (key, type, title, body, url, created, pushed_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (key) DO NOTHING`, k, type, String(title).slice(0, 200), String(body || '').slice(0, 400), url || DEFAULT_URL[type] || '/', t, enabled(type) ? null : 'muted');
  if (!ins.changes) return false;
  if (!enabled(type)) { log('notify', `(muted ${type}) ${title}`); return true; }
  if (sink) { sink({ type, title, body, url: url || DEFAULT_URL[type], key: k }); return true; }
  macBanner(title, body);
  flush().catch((e) => log('push', e.message));
  return true;
}

// ---- Web Push --------------------------------------------------------------------------------
export const deviceId = (endpoint) => createHash('sha256').update(String(endpoint)).digest('hex').slice(0, 16);

export function devices() {
  return all(`SELECT endpoint, name, ua, created, last_ok, last_error FROM push_subs WHERE removed = 0 ORDER BY created`)
    .map(({ endpoint, ...d }) => ({ id: deviceId(endpoint), service: new URL(endpoint).hostname, ...d }));
}

export async function subscribe({ subscription, name, ua }) {
  const { endpointAllowed } = await import('./webpush.mjs');
  const s = subscription || {};
  const endpoint = String(s.endpoint || '');
  const p256dh = String(s.keys?.p256dh || ''), auth = String(s.keys?.auth || '');
  if (!endpointAllowed(endpoint)) throw Object.assign(new Error('that push service is not supported'), { status: 400 });
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{20,24}$/.test(auth)) throw Object.assign(new Error('bad subscription keys'), { status: 400 });
  exec(`INSERT INTO push_subs (endpoint, p256dh, auth, name, ua, created, removed) VALUES (?, ?, ?, ?, ?, ?, 0)
    ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, name = excluded.name, ua = excluded.ua, removed = 0, last_error = NULL`,
  endpoint, p256dh, auth, String(name || 'This device').slice(0, 60), String(ua || '').slice(0, 200), now());
  return { id: deviceId(endpoint) };
}

// Soft delete (an UPDATE, so the removal replicates to every node).
export function removeDevice(id, why = 'removed') {
  const row = all('SELECT endpoint FROM push_subs WHERE removed = 0').find((r) => deviceId(r.endpoint) === id);
  if (!row) return false;
  exec(`UPDATE push_subs SET removed = 1, last_error = ? WHERE endpoint = ?`, why, row.endpoint);
  return true;
}

// The VAPID keypair: a Hopps secret (keychain on the Mac, secrets.json on the NAS). A node without
// it asks its peers (over the mesh-token channel); only a worker (the Mac) or a lone node mints one,
// so the mesh never ends up with two keys (a subscription is bound to the key it was made with).
// Read once, in the background (warmVapid at boot), and kept in memory: nothing on a request or
// collector path waits on the keychain. Every keychain call is async with a timeout (config.mjs).
let cachedKeys = null, loadingKeys = null;
let readSecret = null, writeSecret = null, absentSecret = null; // tests swap these in
export function _setSecretStore(read, write, absent) { readSecret = read; writeSecret = write; absentSecret = absent || (read && (async () => true)); cachedKeys = null; loadingKeys = null; }
const parseKeys = (s) => { try { const k = typeof s === 'string' ? JSON.parse(s) : s; return k?.publicKey && k?.privateKey ? { publicKey: k.publicKey, privateKey: k.privateKey } : null; } catch { return null; } };

export async function vapidKeys({ create = false, localOnly = false } = {}) {
  if (cachedKeys) return cachedKeys;
  const cfgMod = await import('./config.mjs');
  const read = readSecret || cfgMod.getSecret, write = writeSecret || cfgMod.setSecret;
  let k = parseKeys(await read('vapid-keys'));
  if (k || localOnly) return (cachedKeys = k);
  // Nothing read. Fetch or make a key only if there is none: replacing one that merely couldn't be
  // read cuts off every subscribed device. Not cached, so a later call tries the read again.
  if (!(await (absentSecret || cfgMod.secretAbsent)('vapid-keys'))) { log('push', 'the saved Web Push key could not be read; leaving it as it is'); return null; }
  const cfg = await cfgMod.loadConfig();
  const mesh = await import('./mesh.mjs');
  if (cfg.mesh?.peers?.length) {
    const got = parseKeys(await mesh.askPeers(cfg, '/api/mesh/vapid').catch(() => null));
    if (got) { await write('vapid-keys', JSON.stringify(got)); return (cachedKeys = got); }
  }
  if (!create || (cfg.mesh?.peers?.length && !mesh.capabilities().worker)) return null;
  const { generateVapidKeys } = await import('./webpush.mjs');
  k = generateVapidKeys();
  await write('vapid-keys', JSON.stringify(k));
  log('push', 'created the Web Push (VAPID) key pair');
  return (cachedKeys = k);
}
// Start (or join) the background load; never throws.
export function warmVapid() {
  if (cachedKeys) return Promise.resolve(cachedKeys);
  loadingKeys ||= vapidKeys({ create: true }).catch((e) => { log('push', `VAPID key unavailable: ${e.message}`); return null; }).finally(() => { loadingKeys = null; });
  return loadingKeys;
}
// What a request handler may use: the key if it's loaded, else null (and a load is started).
export function vapidKeysNow() { if (!cachedKeys) warmVapid(); return cachedKeys; }

// A subscription only accepts the key it was made with. Two nodes that ended up with a key each (one was made while the
// other couldn't be reached) leave every device deaf to one of them, so when a push service says the key is the wrong one,
// the other nodes' keys are tried, and the one that fits is remembered for that device.
const WRONG_KEY = /VapidPkHashMismatch|do not correspond|public key (used|mismatch)|vapid.{0,40}mismatch/i;
export const MADE_WITH_OTHER_KEY = 'made with an earlier key';
let peerKeys = null, askKeys = null; // tests swap the asking
export function _setPeerKeys(fn) { askKeys = fn; peerKeys = null; }
async function otherKeys(own) {
  if (!peerKeys || Date.now() - peerKeys.at > 10 * 60_000) {
    const ask = askKeys || (async () => { const cfg = await (await import('./config.mjs')).loadConfig(); return (await import('./mesh.mjs')).askAllPeers(cfg, '/api/mesh/vapid'); });
    peerKeys = { at: Date.now(), list: (await ask().catch(() => [])).map(parseKeys).filter(Boolean) };
  }
  return peerKeys.list.filter((k) => k.publicKey !== own.publicKey);
}
const keyOf = () => { try { return JSON.parse(kvGet('push-key-of') || '{}'); } catch { return {}; } };

async function subject() {
  const { loadConfig } = await import('./config.mjs');
  const cfg = await loadConfig();
  if (cfg.push?.subject) return cfg.push.subject;
  if (cfg.publicUrl) return new URL(cfg.publicUrl).origin;
  const ts = (cfg.allowedHosts || []).find((h) => h.endsWith('.ts.net'));
  return ts ? `https://${ts}` : 'mailto:hopps@localhost';
}

// Send one payload to one subscription row. 404/410 retire it.
// Alerts the owner acts on go out with Urgency: high (Apple may hold normal/low ones for a
// sleeping device); TTL one day.
const HIGH = new Set(['test', 'review', 'approved', 'rejected', 'fix', 'adhoc']);
export async function pushTo(row, payload, { keys, transport, empty = false } = {}) {
  const wp = await import('./webpush.mjs');
  // Checked again at send time: rows also arrive from peers and from older versions.
  if (!wp.endpointAllowed(row.endpoint)) {
    exec(`UPDATE push_subs SET removed = 1, last_error = ? WHERE endpoint = ?`, 'unsupported push service', row.endpoint);
    return { ok: false, error: 'that push service is not supported' };
  }
  keys ||= await warmVapid();
  if (!keys) throw new Error('no VAPID key yet — open Settings › Notifications on the Mac dashboard once');
  try {
    const id = deviceId(row.endpoint), sub = await subject();
    const send = (k) => wp.sendPush({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, empty ? null : payload, { keys: k, subject: sub, urgency: HIGH.has(payload.type) ? 'high' : 'normal', transport });
    const wrong = (x) => x.status >= 400 && x.status < 500 && x.status !== 404 && x.status !== 410 && WRONG_KEY.test(x.body || '');
    const remembered = keyOf()[id], first = (remembered && remembered !== keys.publicKey && (await otherKeys(keys)).find((k) => k.publicKey === remembered)) || keys;
    let r = await send(first);
    if (wrong(r)) {
      for (const k of [keys, ...(await otherKeys(keys))].filter((x) => x !== first)) {
        const again = await send(k);
        if (!wrong(again)) { r = again; if (r.status >= 200 && r.status < 300) { kvSet('push-key-of', JSON.stringify({ ...keyOf(), [id]: k.publicKey })); log('push', `${row.name || 'device'}: another node's key fits it, kept for next time`); } break; }
      }
      if (wrong(r)) { exec(`UPDATE push_subs SET last_error = ? WHERE endpoint = ?`, MADE_WITH_OTHER_KEY, row.endpoint); log('push', `${row.name || 'device'}: ${MADE_WITH_OTHER_KEY}; it registers itself again the next time Hopps is opened there`); return { ok: false, status: r.status, error: `${MADE_WITH_OTHER_KEY}: open Hopps once on that device` }; }
    }
    log('push', `${row.name || 'device'} (${new URL(row.endpoint).hostname}) ← "${empty ? '(no payload)' : payload.title}" ${empty ? 0 : Buffer.byteLength(JSON.stringify(payload))} B: ${r.status}${r.body ? ` ${String(r.body).slice(0, 200)}` : ''}`);
    if (r.status === 404 || r.status === 410) { exec(`UPDATE push_subs SET removed = 1, last_error = ? WHERE endpoint = ?`, `expired (${r.status})`, row.endpoint); return { ok: false, gone: true, status: r.status }; }
    if (r.status >= 200 && r.status < 300) { exec(`UPDATE push_subs SET last_ok = ?, last_error = NULL WHERE endpoint = ?`, now(), row.endpoint); return { ok: true, status: r.status }; }
    exec(`UPDATE push_subs SET last_error = ? WHERE endpoint = ?`, `${r.status} ${r.body}`.slice(0, 300), row.endpoint);
    return { ok: false, status: r.status, error: r.body };
  } catch (e) {
    log('push', `${row.name || 'device'} ← "${payload.title}": ${e.message}`);
    exec(`UPDATE push_subs SET last_error = ? WHERE endpoint = ?`, e.message.slice(0, 300), row.endpoint);
    return { ok: false, error: e.message };
  }
}

const payloadOf = (n) => ({ title: `🐰 ${n.title}`, body: n.body || '', url: n.url || '/', tag: String(n.key).replace(/[^A-Za-z0-9_-]/g, '').slice(-32) || 'hopps', type: n.type });

// ---- ntfy ------------------------------------------------------------------------------------
// A self-hosted ntfy server (tailnet only) + the ntfy iOS app. Hopps publishes as a write-only
// user (secret ntfy-token); the phone reads as a read-only user (ntfy-phone-password/-token).
// Priority 1–5 (5 = urgent); tags are emoji shortcodes the app shows in front of the title.
export const NTFY_STYLE = {
  rejected: { priority: 4, tags: ['x'] },
  crash: { priority: 4, tags: ['boom'] },
  qa: { priority: 4, tags: ['test_tube'] },
  fix: { priority: 3, tags: ['wrench'] },
  approved: { priority: 3, tags: ['white_check_mark'] },
  review: { priority: 2, tags: ['eyes'] },
  adhoc: { priority: 2, tags: ['iphone'] },
  security: { priority: 4, tags: ['key'] },
  test: { priority: 3, tags: ['rabbit'] },
};
const NTFY_DEFAULT_STYLE = { priority: 3, tags: ['rabbit'] };

// Where a tapped alert goes: the dashboard on the tailnet.
export function clickBase(cfg) {
  if (cfg.ntfy?.clickBase) return String(cfg.ntfy.clickBase).replace(/\/+$/, '');
  const ts = (cfg.allowedHosts || []).find((h) => h.endsWith('.ts.net'));
  if (ts) return `https://${ts}`;
  return cfg.publicUrl ? new URL(cfg.publicUrl).origin : '';
}

export function ntfyMessage(cfg, n) {
  const style = NTFY_STYLE[n.type] || NTFY_DEFAULT_STYLE;
  const path = n.url || DEFAULT_URL[n.type] || '/';
  const base = clickBase(cfg);
  return {
    topic: cfg.ntfy?.topic || 'hopps',
    title: String(n.title || 'Hopps').slice(0, 200),
    message: String(n.body || n.title || 'Hopps').slice(0, 400),
    priority: style.priority,
    tags: [...style.tags, ...(n.type ? [n.type] : [])],
    ...(base && path.startsWith('/') ? { click: `${base}${path}` } : {}),
  };
}

let ntfySecret = null; // tests swap the token reader
export function _setNtfyToken(fn) { ntfySecret = fn; }
async function ntfyToken() {
  if (ntfySecret) return ntfySecret();
  return (await import('./config.mjs')).getSecret('ntfy-token');
}
export const ntfyConfigured = (cfg) => Boolean(cfg.ntfy?.url && cfg.ntfy?.topic);

// Publish one alert as JSON to the server root. Never throws: returns { ok, status?, error? }.
export async function publishNtfy(cfg, n, { transport } = {}) {
  if (!ntfyConfigured(cfg)) return { ok: false, error: 'ntfy is not set up (ntfy.url in config.json or HOPPS_NTFY_URL)' };
  const msg = ntfyMessage(cfg, n);
  try {
    const token = await ntfyToken();
    if (!token) return { ok: false, error: 'no ntfy-token secret on this node' };
    const url = String(cfg.ntfy.url).replace(/\/+$/, '') + '/';
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
    const body = JSON.stringify(msg);
    const r = transport
      ? await transport(url, headers, body)
      : await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15_000) }).then(async (res) => ({ status: res.status, body: await res.text().catch(() => '') }));
    const ok = r.status >= 200 && r.status < 300;
    log('ntfy', `${msg.topic} ← "${msg.title}" p${msg.priority}: ${r.status}${ok ? '' : ` ${String(r.body || '').slice(0, 200)}`}`);
    return ok ? { ok, status: r.status } : { ok, status: r.status, error: String(r.body || '').slice(0, 300) };
  } catch (e) {
    log('ntfy', `${msg.topic} ← "${msg.title}": ${e.message}`);
    return { ok: false, error: e.message };
  }
}

export async function sendNtfyTest({ transport } = {}) {
  const cfg = await (await import('./config.mjs')).loadConfig();
  if (!ntfyConfigured(cfg)) throw Object.assign(new Error('ntfy is not set up on this node'), { status: 400 });
  const r = await publishNtfy(cfg, { key: `ntfy-test-${Date.now()}`, type: 'test', title: 'Test from Hopps', body: 'ntfy alerts reach this phone.', url: '/#/settings' }, { transport });
  if (!r.ok) throw Object.assign(new Error(`ntfy: ${r.status || ''} ${r.error || ''}`.trim()), { status: 502 });
  return r;
}

// What Settings shows (no secrets).
export function ntfyInfo(cfg) {
  return { configured: ntfyConfigured(cfg), url: cfg.ntfy?.url || null, topic: cfg.ntfy?.topic || null, user: 'iphone' };
}
// The phone's read-only login, for the reveal in Settings (an authenticated dashboard request).
export async function ntfyPhoneLogin(cfg) {
  const { getSecret } = await import('./config.mjs');
  const [password, token] = await Promise.all([getSecret('ntfy-phone-password'), getSecret('ntfy-phone-token')]);
  if (!password && !token) throw Object.assign(new Error('no phone login on this node (secrets ntfy-phone-password / ntfy-phone-token)'), { status: 404 });
  const u = cfg.ntfy?.url ? new URL(cfg.ntfy.url) : null;
  return { ...ntfyInfo(cfg), password, token, subscribe: u ? `ntfy://${u.host}/${encodeURIComponent(cfg.ntfy.topic || 'hopps')}` : null };
}

// Send everything recorded but not pushed yet — on the leader only. Each row is claimed first
// (pushed_at = 'sending'), so overlapping flushes never double-send. Web Push and ntfy go out
// side by side; each records its own outcome and neither can fail the other.
let flushing = null;
export async function flush({ transport, ntfyTransport, force = false } = {}) {
  if (flushing) return flushing;
  flushing = (async () => {
    const { loadConfig } = await import('./config.mjs');
    const mesh = await import('./mesh.mjs');
    const cfg = await loadConfig();
    if (!force && !(await mesh.isLeader(cfg))) return 0;
    const subs = all('SELECT * FROM push_subs WHERE removed = 0');
    const useNtfy = ntfyConfigured(cfg);
    const due = all(`SELECT * FROM notifications WHERE pushed_at IS NULL AND created >= ? ORDER BY created LIMIT 50`, new Date(Date.now() - 6 * 3600_000).toISOString());
    let sent = 0;
    for (const n of due) {
      if (!exec(`UPDATE notifications SET pushed_at = 'sending' WHERE key = ? AND pushed_at IS NULL`, n.key).changes) continue;
      const webPush = (async () => {
        if (!subs.length) return null;
        const keys = await warmVapid();
        return keys ? Promise.all(subs.map((s) => pushTo(s, payloadOf(n), { keys, transport }))) : [];
      })().catch((e) => { log('push', e.message); return []; });
      const [results, nt] = await Promise.all([webPush, useNtfy ? publishNtfy(cfg, n, { transport: ntfyTransport }) : null]);
      const okPush = (results || []).filter((r) => r.ok).length;
      sent += okPush + (nt?.ok ? 1 : 0);
      const parts = [results ? `${okPush}/${subs.length}` : 'no devices', ...(nt ? [`ntfy ${nt.ok ? 'ok' : 'failed'}`] : [])];
      exec(`UPDATE notifications SET pushed_at = ? WHERE key = ?`, `${now()} (${parts.join(', ')})`, n.key);
    }
    // Keep a month of history (the dedupe window for anything that can recur).
    exec(`DELETE FROM notifications WHERE created < ?`, new Date(Date.now() - 45 * 86400_000).toISOString());
    return sent;
  })().finally(() => { flushing = null; });
  return flushing;
}

// "Send test notification": straight to the chosen device (or all), from whichever node you're on.
export async function sendTest({ id, empty = false, delaySeconds = 0 } = {}) {
  if (delaySeconds > 0) {
    // "Send in 10 s": time to lock the phone or leave the app (iOS may not banner a web app's
    // own alert while it's in the foreground).
    setTimeout(() => sendTest({ id, empty }).catch((e) => log('push', `delayed test: ${e.message}`)), Math.min(delaySeconds, 60) * 1000);
    return { results: [], scheduled: Math.min(delaySeconds, 60) };
  }
  const keys = await warmVapid();
  if (!keys) throw Object.assign(new Error('the push key is not available yet (Keychain) — try again in a minute'), { status: 503 });
  const rows = all('SELECT * FROM push_subs WHERE removed = 0').filter((r) => !id || deviceId(r.endpoint) === id);
  if (!rows.length) throw Object.assign(new Error('no device has notifications enabled yet'), { status: 400 });
  const payload = payloadOf({ key: `test-${Date.now()}`, title: 'Test notification', body: 'Notifications from Hopps reach this device.', url: '/#/settings', type: 'test' });
  const res = await Promise.all(rows.map(async (r) => ({ id: deviceId(r.endpoint), name: r.name, ...(await pushTo(r, payload, { keys, empty })) })));
  return { results: res };
}

export function recent(n = 20) {
  return all(`SELECT key, type, title, body, created, pushed_at FROM notifications ORDER BY created DESC LIMIT ?`, n);
}
