// Who may skip the dashboard password — no server, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { identified, tailscaleLogin, clientIp, ipIn, loopbackTrusted, localTicket, ticketValid, ticketed } from './identity.mjs';
import { guard, requestHost, startupWarnings } from './guard.mjs';

const req = (headers = {}, remoteAddress = '192.0.2.7', method = 'GET') => ({ method, headers, socket: { remoteAddress } });
const serveCfg = { trustTailscaleHeaders: true, allowedLogins: ['owner@example.com'], allowedHosts: ['mac.tail1.ts.net'] };
const typed = { 'tailscale-user-login': 'owner@example.com' };

test('a Tailscale identity header counts only when switched on and sent by this machine or a trusted proxy', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(identified(req(typed, ip), serveCfg), true);
  // anyone else can type the header
  assert.equal(tailscaleLogin(req(typed), serveCfg), '');
  assert.equal(identified(req(typed), serveCfg), false);
  assert.equal(identified(req(typed), { ...serveCfg, trustedProxies: ['192.0.2.7'] }), true);
  // off unless the owner says so
  const fromServe = req({ ...typed, 'x-forwarded-for': '100.101.102.103' }, '127.0.0.1');
  assert.equal(identified(fromServe, { allowedLogins: ['owner@example.com'] }), false);
  assert.equal(identified(fromServe, { ...serveCfg, trustTailscaleHeaders: false }), false);
  assert.equal(identified(fromServe, serveCfg), true);
});

test('with no allowedLogins, no tailnet identity gets in unless allowAnyTailnetLogin says so', () => {
  const fromServe = req({ 'tailscale-user-login': 'colleague@example.com', 'x-forwarded-for': '100.101.102.103' }, '127.0.0.1');
  assert.equal(identified(fromServe, { trustTailscaleHeaders: true, allowedLogins: [] }), false);
  assert.equal(identified(fromServe, { trustTailscaleHeaders: true, allowedLogins: [], allowAnyTailnetLogin: true }), true);
  assert.equal(identified(fromServe, serveCfg), false);
  assert.equal(identified(fromServe, serveCfg, true), true, 'a session still works');
});

test('a request straight from this machine is trusted, a proxied or rebound one is not', () => {
  const local = (extra = {}, ip = '127.0.0.1') => req({ host: '127.0.0.1:8787', ...extra }, ip);
  for (const ip of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(identified(local({}, ip), {}), true);
  for (const h of ['x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'forwarded', 'via', 'cf-connecting-ip']) {
    assert.equal(identified(local({ [h]: 'x' }), {}), false, h);
  }
  assert.equal(identified(req({ host: 'evil.example' }, '127.0.0.1'), {}), false, 'DNS rebinding');
  assert.equal(identified(req({ host: 'localhost' }), {}), false);
  assert.equal(identified({ headers: {} }, {}), false);
});

test('loopback stops skipping the password once a proxy is configured, unless forced', () => {
  const r = req({ host: 'localhost:8787' }, '127.0.0.1');
  for (const cfg of [{ publicUrl: 'https://h.example.com' }, { trustProxy: true }, { trustedProxies: ['10.0.0.2'] }]) {
    assert.equal(identified(r, cfg), false);
    assert.equal(identified(r, { ...cfg, trustLoopback: true }), true);
  }
  assert.equal(loopbackTrusted({}), true);
  assert.equal(identified(r, { trustLoopback: false }), false);
});

test('X-Forwarded-For is read only from a trusted proxy, from the right', () => {
  const r = req({ 'x-forwarded-for': '100.64.0.1, 198.51.100.9' }, '::ffff:10.0.0.2');
  assert.equal(clientIp(r, {}), '10.0.0.2');
  assert.equal(clientIp(r, { publicUrl: 'https://h.example.com', trustProxy: true }), '10.0.0.2');
  assert.equal(clientIp(r, { trustedProxies: ['10.0.0.2'] }), '198.51.100.9');
  assert.equal(clientIp(r, { trustedProxies: ['10.0.0.0/24', '198.51.100.9'] }), '100.64.0.1');
  assert.equal(ipIn('10.0.0.2', ['nonsense', '10.0.0.0/99', '0.0.0.0/0', '']), false);
});

test('the tailnet skip needs the switch, a trusted proxy, and a tailnet address that proxy saw', () => {
  const cfg = { tailnetSkipsPassword: true, trustProxy: true, publicUrl: 'https://h.example.com', trustedProxies: ['172.18.0.1'] };
  const via = (xff, peer = '172.18.0.1') => req({ host: 'localhost', 'x-forwarded-for': xff }, peer);
  assert.equal(identified(via('100.101.102.103'), cfg), true);
  assert.equal(identified(via('::ffff:100.64.0.1'), cfg), true);
  assert.equal(identified(via('198.51.100.9, 100.127.255.254'), cfg), true);
  assert.equal(identified(via('100.101.102.103, 192.0.2.7'), cfg), false);
  assert.equal(identified(via('100.63.0.1'), cfg), false);
  assert.equal(identified(via('100.128.0.1'), cfg), false);
  assert.equal(identified(via('100.101.102.103'), { ...cfg, tailnetSkipsPassword: false }), false);
  // the bypass: a client that reaches the published port itself and types the header
  assert.equal(identified(via('100.64.0.1', '192.0.2.50'), cfg), false);
  assert.equal(identified(via('100.64.0.1', '192.0.2.50'), { ...cfg, trustedProxies: [] }), false);
  assert.equal(identified(via('192.0.2.7'), cfg, true), true);
});

test('the Host guard takes exact names, and X-Forwarded-Host only from a trusted proxy', () => {
  const cfg = { publicUrl: 'https://hopps.example.com', trustProxy: true, allowedHosts: ['mac.tail1.ts.net'] };
  const g = (headers, peer, c = cfg) => guard(req(headers, peer), c, '/api/apps');
  assert.equal(g({ host: 'mac.tail1.ts.net' }), null);
  assert.equal(g({ host: 'hopps.example.com' }), null);
  assert.equal(g({ host: 'attacker.tail999.ts.net' }), 'host not allowed');
  assert.equal(g({ host: 'evil.example', 'x-forwarded-host': 'localhost' }, '127.0.0.1'), 'host not allowed');
  assert.equal(requestHost(req({ host: 'a', 'x-forwarded-host': 'localhost' }, '127.0.0.1'), cfg), 'a');
  const behind = { ...cfg, trustedProxies: ['127.0.0.1'] };
  assert.equal(g({ host: '10.0.0.5:8787', 'x-forwarded-host': 'hopps.example.com' }, '127.0.0.1', behind), null);
  assert.equal(g({ host: 'hopps:8787', 'x-forwarded-host': 'hopps.example.com' }, '127.0.0.1', behind), null);
  assert.equal(g({ host: 'evil.example', 'x-forwarded-host': 'localhost' }, '127.0.0.1', behind), 'host not allowed', 'rebinding on a same-host proxy setup');
  assert.equal(g({ host: 'localhost', 'x-forwarded-host': 'localhost, evil.example' }, '127.0.0.1', behind), 'host not allowed', 'the proxy appends: last entry');
});

test('cross-site requests: no API reads, and nothing that starts work', () => {
  const g = (path, site) => guard(req({ host: 'localhost', ...(site ? { 'sec-fetch-site': site } : {}) }, '127.0.0.1'), {}, path);
  for (const p of ['/api/report.pdf', '/report', '/adhoc/enroll.mobileconfig']) {
    for (const s of ['cross-site', 'same-site']) assert.equal(g(p, s), 'cross-site request');
    for (const s of ['same-origin', 'none', null]) assert.equal(g(p, s), null);
  }
  assert.equal(g('/api/apps', 'cross-site'), 'cross-site request');
  assert.equal(g('/', 'cross-site'), null, 'following a link to the dashboard still works');
});

test('startup warns about settings that no longer do anything on their own', () => {
  assert.equal(startupWarnings({}).length, 0);
  assert.equal(startupWarnings({ publicUrl: 'https://h.example.com', tailnetSkipsPassword: true }).length, 2);
  assert.equal(startupWarnings({ trustTailscaleHeaders: true, allowedLogins: [] }).length, 1);
});

test('a local ticket is bound to its purpose, expires, and needs a direct local request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hopps-ticket-test-'));
  const t = localTicket(dir, 'report');
  assert.equal(statSync(join(dir, 'local-key')).mode & 0o777, 0o600);
  assert.equal(ticketValid(dir, 'report', t), true);
  assert.equal(ticketValid(dir, 'warm:/api/qa', t), false);
  assert.equal(ticketValid(dir, 'report', localTicket(dir, 'report', -1)), false);
  assert.equal(ticketValid(dir, 'report', `${Date.now() + 9e9}.${t.split('.')[1]}`), false);
  const url = new URL(`http://x/report?ticket=${t}`);
  assert.equal(ticketed(req({ host: '127.0.0.1' }, '127.0.0.1'), url, dir), true);
  assert.equal(ticketed(req({ host: '127.0.0.1' }), url, dir), false);
  assert.equal(ticketed(req({ host: '127.0.0.1', 'x-forwarded-for': '1.2.3.4' }, '127.0.0.1'), url, dir), false);
  assert.equal(ticketed(req({ host: '127.0.0.1' }, '127.0.0.1'), new URL(`http://x/api/jobs?ticket=${t}`), dir), false);
});
