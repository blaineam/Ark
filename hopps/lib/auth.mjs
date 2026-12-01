// Dashboard login for access that doesn't come with a Tailscale identity — e.g. Hopps behind a
// reverse proxy (e.g. Nginx Proxy Manager, at https://hopps.example.com).
//
//   • password: stored only as a scrypt hash ("dashboard-password" secret: "scrypt$N$salt$hash"),
//     set with `hopps password`
//   • session: 256-bit random token in an HttpOnly, Secure, SameSite=Strict cookie; only its
//     SHA-256 is stored (sessions table, never replicated), 30-day expiry, revocable
//   • login attempts: 10 per 15 minutes per client address, 100 failures per 15 minutes in all
// Who may skip the password (a Tailscale identity, a plain local install) is lib/identity.mjs.
import { scrypt as _scrypt, randomBytes, timingSafeEqual, createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { exec, get, now } from './db.mjs';
import { getSecret, setSecret } from './config.mjs';
import { clientIp, plainIp } from './identity.mjs';
import { log } from './brand.mjs';

const scrypt = promisify(_scrypt);
const COOKIE = 'hopps_session';
const TTL_DAYS = 30;
const WINDOW = 15 * 60_000, PER_IP = 10, ALL_FAILURES = 100, PARALLEL = 2, MAX_TRACKED = 1000;
const attempts = new Map(); // ip → [timestamps]

export function ensureTable() {
  exec(`CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, created TEXT NOT NULL, expires TEXT NOT NULL, agent TEXT)`);
}

export async function setPassword(pw) {
  if (String(pw).length < 12) throw new Error('use at least 12 characters');
  const salt = randomBytes(16);
  const key = await scrypt(String(pw), salt, 64, { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  await setSecret('dashboard-password', `scrypt$${1 << 15}$${salt.toString('base64')}$${key.toString('base64')}`);
  ensureTable();
  exec('DELETE FROM sessions'); // a new password signs everyone out
}

export async function hasPassword() { return Boolean(await getSecret('dashboard-password')); }

async function verify(pw) {
  const stored = await getSecret('dashboard-password');
  if (!stored) return false;
  const [, n, salt, hash] = stored.split('$');
  const want = Buffer.from(hash, 'base64');
  const got = await scrypt(String(pw), Buffer.from(salt, 'base64'), want.length, { N: Number(n), r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return got.length === want.length && timingSafeEqual(got, want);
}

const sha = (s) => createHash('sha256').update(s).digest('hex');

// Counts attempts per address (`clientIp` reads X-Forwarded-For only from a trusted proxy), caps
// failures across all addresses, and hashes only a couple of passwords at a time (each scrypt run
// takes 32 MB).
const tooMany = (msg) => Object.assign(new Error(msg), { status: 429 });
let failures = []; // every address
let checking = 0;
export function _resetLimits() { attempts.clear(); failures = []; checking = 0; }

function prune(since) {
  for (const [ip, times] of attempts) if (times.at(-1) <= since) attempts.delete(ip);
  // A flood of fresh addresses: forget the oldest rather than grow without limit.
  while (attempts.size >= MAX_TRACKED) attempts.delete(attempts.keys().next().value);
}

export async function login(req, cfg, password) {
  ensureTable();
  const ip = clientIp(req, cfg);
  const since = Date.now() - WINDOW;
  const recent = (attempts.get(ip) || []).filter((t) => t > since);
  failures = failures.filter((t) => t > since);
  if (recent.length >= PER_IP || failures.length >= ALL_FAILURES) throw tooMany('too many attempts — wait 15 minutes');
  if (checking >= PARALLEL) throw tooMany('busy checking another sign-in — try again');
  if (attempts.size >= MAX_TRACKED) prune(since);
  recent.push(Date.now()); attempts.set(ip, recent);
  checking++;
  let right = false;
  try { right = await verify(password); } finally { checking--; }
  if (!right) {
    failures.push(Date.now());
    // `socket` is what trustedProxies is matched against.
    log('security', `failed sign-in from ${ip} (socket ${plainIp(req.socket?.remoteAddress)})`);
    await new Promise((r) => setTimeout(r, 400 + Math.random() * 400));
    throw Object.assign(new Error('wrong password'), { status: 401 });
  }
  attempts.delete(ip);
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + TTL_DAYS * 86400_000).toISOString();
  exec('INSERT INTO sessions (hash, created, expires, agent) VALUES (?, ?, ?, ?)', sha(token), now(), expires, String(req.headers['user-agent'] || '').slice(0, 200));
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${TTL_DAYS * 86400}`;
}

function cookieToken(req) {
  const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m ? m[1] : null;
}

export function sessionValid(req) {
  const t = cookieToken(req);
  if (!t) return false;
  ensureTable();
  const s = get('SELECT expires FROM sessions WHERE hash = ?', sha(t));
  return Boolean(s && s.expires > now());
}

export function logout(req) {
  const t = cookieToken(req);
  if (t) { ensureTable(); exec('DELETE FROM sessions WHERE hash = ?', sha(t)); }
  return `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0`;
}

export const LOGIN_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hopps · sign in</title><link rel="icon" href="/icon.svg"><style>
:root{color-scheme:light dark;--bg:#f6f5f1;--card:#fcfcfb;--ink:#0b0b0b;--muted:#6b6a66;--ring:rgba(11,11,11,.12);--accent:#1baf7a}
@media (prefers-color-scheme:dark){:root{--bg:#0d0d0d;--card:#1a1a19;--ink:#fff;--muted:#a9a8a0;--ring:rgba(255,255,255,.12)}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,sans-serif}
form{background:var(--card);border:1px solid var(--ring);border-radius:16px;padding:28px;width:min(340px,calc(100vw - 32px));box-sizing:border-box}
h1{font-size:22px;margin:0 0 4px}p{color:var(--muted);margin:0 0 18px;font-size:14px}
input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:10px;border:1px solid var(--ring);background:transparent;color:inherit;font:inherit}
button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:10px;background:var(--accent);color:#fff;font:inherit;font-weight:600;cursor:pointer}
#e{color:#d03b3b;font-size:13px;min-height:18px;margin-top:8px}</style></head><body>
<form id="f"><h1>🐰 Hopps</h1><p>Sign in to this Hopps node.</p>
<input id="p" type="password" autocomplete="current-password" placeholder="Password" required autofocus>
<button>Sign in</button><div id="e" role="alert"></div></form>
<script src="/login.js"></script></body></html>`;

export const LOGIN_JS = `document.getElementById('f').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json', 'x-hopps': '1' }, body: JSON.stringify({ password: document.getElementById('p').value }) });
  if (r.ok) location.href = '/'; else document.getElementById('e').textContent = (await r.json().catch(() => ({}))).error || 'Sign-in failed';
});`;
