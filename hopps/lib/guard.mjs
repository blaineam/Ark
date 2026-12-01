// Checks every browser request passes before authentication: which host it was addressed to,
// which identity it claims, and whether another website sent it. Apart from the server so it can
// be tested without one.
import { isIP } from 'node:net';
import { tailscaleLogin, fromTrustedProxy, hostName, LOOPBACK_HOSTS } from './identity.mjs';

export const publicHost = (cfg) => { try { return cfg.publicUrl ? new URL(cfg.publicUrl).hostname.toLowerCase() : null; } catch { return null; } };

const okHosts = (cfg) => new Set([...LOOPBACK_HOSTS, ...(cfg.allowedHosts || []).map((h) => String(h).toLowerCase()), publicHost(cfg)].filter(Boolean));

// The browser-facing host: X-Forwarded-Host from a trusted proxy (its own entry is the last one),
// otherwise the Host header. Page JavaScript can set X-Forwarded-Host, so it counts from nobody else.
export function requestHost(req, cfg) {
  const forwarded = fromTrustedProxy(req, cfg) && req.headers['x-forwarded-host'];
  return hostName(forwarded ? String(forwarded).split(',').at(-1) : req.headers.host);
}

// A proxy that rewrites Host sends an address or a bare service name upstream. A DNS-rebinding
// page can only send a real domain, so with X-Forwarded-Host in play a dotted name must be listed.
function upstreamHostOk(req, cfg) {
  if (!(fromTrustedProxy(req, cfg) && req.headers['x-forwarded-host'])) return true;
  const raw = hostName(req.headers.host);
  return okHosts(cfg).has(raw) || Boolean(isIP(raw.replace(/^\[|\]$/g, ''))) || /^[a-z0-9_-]+$/.test(raw);
}

// Apple's Profile Service posts the device's attributes as a signed plist; it can't send X-Hopps.
export const ENROLL_POST = /^\/adhoc\/enroll\/[0-9a-f]{32}$/;
// GETs that do work (start Chrome, mint an enrollment challenge): only Hopps' own pages, a typed
// address, or a non-browser client may ask.
const SIDE_EFFECT_GET = new Set(['/report', '/api/report.pdf', '/adhoc/enroll.mobileconfig']);

export function crossSiteBlocked(req, path) {
  const site = req.headers['sec-fetch-site'];
  if (!site || site === 'same-origin' || site === 'none') return false;
  if (SIDE_EFFECT_GET.has(path)) return true;
  return site === 'cross-site' && path.startsWith('/api/');
}

export function guard(req, cfg, path = '') {
  // Exact names only: a "*.ts.net" suffix would take anybody's tailnet. `hopps install` adds this
  // node's MagicDNS name to allowedHosts.
  if (!okHosts(cfg).has(requestHost(req, cfg)) || !upstreamHostOk(req, cfg)) return 'host not allowed';
  const login = tailscaleLogin(req, cfg);
  if (login && cfg.allowedLogins?.length && !cfg.allowedLogins.includes(login)) return 'tailnet identity not allowed';
  if (crossSiteBlocked(req, path)) return 'cross-site request';
  if (req.method !== 'GET' && req.method !== 'HEAD' && !(req.method === 'POST' && ENROLL_POST.test(path))) {
    if (req.headers['x-hopps'] !== '1') return 'missing X-Hopps header';
    if (!String(req.headers['content-type'] || '').startsWith('application/json')) return 'JSON only';
  }
  return null;
}

// Settings that are safe but will probably surprise the owner. Logged once at startup.
export function startupWarnings(cfg) {
  const out = [];
  if ((cfg.trustProxy || cfg.publicUrl) && !cfg.trustedProxies?.length) out.push('a reverse proxy is configured but trustedProxies is empty: X-Forwarded-* headers are ignored and all proxied visitors share one login rate limit. Set trustedProxies (HOPPS_TRUSTED_PROXIES) to the address Hopps sees the proxy connect from.');
  if (cfg.trustTailscaleHeaders === true && !cfg.allowedLogins?.length && cfg.allowAnyTailnetLogin !== true) out.push('trustTailscaleHeaders is on but allowedLogins is empty: no Tailscale identity is let in without the password. List your login in allowedLogins (HOPPS_ALLOWED_LOGINS), or set allowAnyTailnetLogin: true.');
  if (cfg.tailnetSkipsPassword && !cfg.trustedProxies?.length) out.push('tailnetSkipsPassword does nothing without trustedProxies.');
  return out;
}
