// Who is asking? Kept apart from the server so it can be tested without one.
//
// Three things identify a visitor without the dashboard password: a Tailscale identity header, a
// request straight from this machine, and (when switched on) a tailnet address reported by a
// reverse proxy. A header proves nothing by itself, so each counts only when the TCP connection
// comes from something allowed to say it: this machine, or an address in `trustedProxies`.
import { BlockList, isIP } from 'node:net';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const plainIp = (ip) => String(ip || '').trim().replace(/^::ffff:(?=\d+\.)/i, '');
export const isLoopback = (ip) => { const p = plainIp(ip); return p === '::1' || (isIP(p) === 4 && p.startsWith('127.')); };

// Is `ip` one of `list` (single addresses or CIDR ranges)? Entries that don't parse match nothing.
export function ipIn(ip, list) {
  const p = plainIp(ip);
  const family = isIP(p);
  if (!family || !list?.length) return false;
  const block = new BlockList();
  for (const entry of list) {
    const [addr, bits] = String(entry).trim().split('/');
    const a = plainIp(addr), f = isIP(a);
    if (!f) continue;
    try {
      if (bits === undefined) block.addAddress(a, `ipv${f}`);
      else if (/^\d+$/.test(bits) && Number(bits) > 0) block.addSubnet(a, Number(bits), `ipv${f}`); // "/0" would trust everyone
    } catch { /* bad prefix length */ }
  }
  return block.check(p, `ipv${family}`);
}

// Did this connection come from a reverse proxy the owner named? Only then do its X-Forwarded-*
// headers mean anything.
export const fromTrustedProxy = (req, cfg) => ipIn(req.socket?.remoteAddress, cfg.trustedProxies);

// The visitor's address: the socket's, or what a trusted proxy saw. Each proxy APPENDS to
// X-Forwarded-For, so read from the right; anything further left is the client's own claim.
export function clientIp(req, cfg) {
  const peer = plainIp(req.socket?.remoteAddress);
  if (!fromTrustedProxy(req, cfg)) return peer;
  const hops = String(req.headers['x-forwarded-for'] || '').split(',').map(plainIp).filter(Boolean).reverse();
  for (const hop of hops) {
    if (!isIP(hop)) break;
    if (!ipIn(hop, cfg.trustedProxies)) return hop;
  }
  return peer;
}

// The Tailscale login `tailscale serve` adds to a request it proxies. Read only when switched on
// (trustTailscaleHeaders: true) AND the connection is from this machine (tailscale serve) or a
// trusted proxy: anyone else can type the header.
export function tailscaleLogin(req, cfg) {
  if (cfg.trustTailscaleHeaders !== true) return '';
  if (!isLoopback(req.socket?.remoteAddress) && !fromTrustedProxy(req, cfg)) return '';
  return String(req.headers['tailscale-user-login'] || '');
}

// Is that login enough to be let in? It has to be listed, unless the owner said any identity on
// the tailnet is fine (a tailnet can hold colleagues, and users a node was shared with).
export function loginAllowed(login, cfg) {
  if (!login) return false;
  if (cfg.allowedLogins?.length) return cfg.allowedLogins.includes(login);
  return cfg.allowAnyTailnetLogin === true;
}

// Whether a request from this machine with no password counts. Automatic (null): yes on a plain
// local install, no once a reverse proxy is configured, because a proxy on the same machine makes
// every visitor look local. `trustLoopback: true` / `false` decides it outright.
export function loopbackTrusted(cfg) {
  if (cfg.trustLoopback === true) return true;
  if (cfg.trustLoopback === false) return false;
  return !(cfg.publicUrl || cfg.trustProxy || cfg.trustedProxies?.length);
}

export const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '[::1]'];
export const hostName = (raw) => String(raw || '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '');

// A request a program or browser on this machine made itself: loopback connection, loopback Host
// (a DNS-rebound page sends its own domain), and nothing saying it was forwarded.
export function directLocal(req) {
  if (!isLoopback(req.socket?.remoteAddress)) return false;
  if (!LOOPBACK_HOSTS.includes(hostName(req.headers.host))) return false;
  return !Object.keys(req.headers).some((h) => /^(x-forwarded-|tailscale-)|^(forwarded|x-real-ip|via|cf-connecting-ip|true-client-ip)$/.test(h));
}

const onTailnet = (ip) => { const m = /^100\.(\d+)\.\d+\.\d+$/.exec(ip || ''); return Boolean(m && Number(m[1]) >= 64 && Number(m[1]) <= 127); };

// identified says whether this request may skip the password. sessionValid is the signed-in
// cookie check, passed in.
export function identified(req, cfg, sessionValid = false) {
  if (loginAllowed(tailscaleLogin(req, cfg), cfg)) return true;
  if (loopbackTrusted(cfg) && directLocal(req)) return true;
  // With tailnetSkipsPassword, a client whose address a TRUSTED proxy reports as a tailnet one
  // (100.64.0.0/10) skips the password. That is the whole tailnet: allowedLogins can't narrow it,
  // since an address carries no identity.
  if (cfg.tailnetSkipsPassword && fromTrustedProxy(req, cfg) && req.headers['x-forwarded-for'] && onTailnet(clientIp(req, cfg))) return true;
  return Boolean(sessionValid);
}

// ---- local tickets ------------------------------------------------------------------------------
// Hopps calls itself over loopback (the headless Chrome that prints a report, the cache warm-up),
// which must keep working when loopback isn't trusted. A ticket is a short-lived HMAC for one
// purpose, keyed by a 0600 file in the Hopps home, so the `hopps report` CLI can mint one too.
function localKey(dir) {
  const file = join(dir, 'local-key');
  try { const k = readFileSync(file, 'utf8').trim(); if (k.length >= 32) return k; } catch { /* make one */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { writeFileSync(file, randomBytes(32).toString('base64url'), { mode: 0o600, flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  return readFileSync(file, 'utf8').trim();
}
const mac = (dir, scope, exp) => createHmac('sha256', localKey(dir)).update(`${scope}.${exp}`).digest('base64url');
export const localTicket = (dir, scope, ttlMs = 2 * 60_000) => { const exp = Date.now() + ttlMs; return `${exp}.${mac(dir, scope, exp)}`; };
export function ticketValid(dir, scope, ticket) {
  const [exp, sig] = String(ticket || '').split('.');
  if (!sig || !(Number(exp) > Date.now())) return false;
  const want = Buffer.from(mac(dir, scope, Number(exp))), got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}
// Only for a request that really is local, whatever the loopback setting says.
export function ticketed(req, url, dir) {
  if (req.method !== 'GET' || !directLocal(req)) return false;
  if (url.pathname === '/report') return ticketValid(dir, 'report', url.searchParams.get('ticket'));
  if (url.pathname.startsWith('/api/')) return ticketValid(dir, `warm:${url.pathname}`, req.headers['x-hopps-local']);
  return false;
}
