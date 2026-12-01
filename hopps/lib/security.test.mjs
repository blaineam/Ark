// The network and replication surface, against a throwaway Hopps home. Every secret read here is
// supplied through the environment, so nothing reaches a keychain.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { scryptSync, randomBytes } from 'node:crypto';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-security-test-'));
process.env.ROCKET_CONFIG_DIR = join(process.env.HOPPS_HOME, 'rocket');
for (const k of Object.keys(process.env)) if (/^HOPPS_(PORT|HOST|PUBLIC_URL|TRUST|TAILNET|ALLOW|PEERS|MESH|NODE|PRIORITY|NTFY)/.test(k)) delete process.env[k];
const TOKEN = 'm'.repeat(43);
const PASSWORD = 'correct horse battery staple';
const salt = randomBytes(16);
process.env.HOPPS_MESH_TOKEN = TOKEN;
process.env.HOPPS_DASHBOARD_PASSWORD = `scrypt$1024$${salt.toString('base64')}$${scryptSync(PASSWORD, salt, 64, { N: 1024, r: 8, p: 1 }).toString('base64')}`;
const wp = await import('./webpush.mjs');
process.env.HOPPS_VAPID_KEYS = JSON.stringify(wp.generateVapidKeys());
process.env.HOPPS_PORT = '0';

const configFile = join(process.env.HOPPS_HOME, 'config.json');
const setConfig = (c) => writeFileSync(configFile, JSON.stringify(c));
setConfig({});

const mesh = await import('./mesh.mjs');
const auth = await import('./auth.mjs');
const db = await import('./db.mjs');
const config = await import('./config.mjs');
const notify = await import('./notify.mjs');
const adhoc = await import('./adhoc.mjs');

test('safe defaults', async () => {
  const c = await config.loadConfig();
  assert.equal(c.trustTailscaleHeaders, false);
  assert.equal(c.allowAnyTailnetLogin, false);
  assert.equal(c.tailnetSkipsPassword, false);
  assert.deepEqual(c.trustedProxies, []);
  assert.equal(c.mesh.allowInsecure, false);
});

test('login: rotating X-Forwarded-For no longer resets the limit; failures are capped overall', async () => {
  auth._resetLimits();
  const from = (peer, xff) => ({ headers: { 'x-forwarded-for': xff }, socket: { remoteAddress: peer } });
  const cfg = { publicUrl: 'https://h.example.com', trustProxy: true };
  const codes = [];
  for (let i = 0; i < 11; i++) codes.push(await auth.login(from('192.0.2.1', `198.51.100.${i}`), cfg, 'wrong').catch((e) => e.status));
  assert.deepEqual(codes, [...Array(10).fill(401), 429]);
  // many real addresses still hit the overall cap
  auth._resetLimits();
  // all at once, retrying "busy" (two hashes at a time), so nothing waits out each wrong answer's delay
  const many = async (i) => {
    for (;;) {
      const e = await auth.login(from(`203.0.113.${i}`, ''), cfg, 'wrong').catch((x) => x);
      if (!/busy/.test(e.message)) return e.status;
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  assert.deepEqual([...new Set(await Promise.all(Array.from({ length: 100 }, (_, i) => many(i))))], [401]);
  assert.equal(await many(200), 429, 'a new address, after 100 failures');
  auth._resetLimits();
  assert.match(await auth.login(from('192.0.2.2', ''), cfg, PASSWORD), /hopps_session=/);
});

test('login: only a couple of passwords are hashed at once', async () => {
  auth._resetLimits();
  const out = await Promise.all([1, 2, 3, 4, 5].map((i) => auth.login({ headers: {}, socket: { remoteAddress: `192.0.2.${i}` } }, {}, 'wrong').catch((e) => e.status)));
  assert.equal(out.filter((s) => s === 429).length, 3);
});

test('the mesh token reaches replication and forwarded actions, nothing else', () => {
  for (const [m, p] of [['GET', '/api/mesh/status'], ['GET', '/api/mesh/pull'], ['GET', '/api/mesh/vapid'], ['GET', '/api/mesh/adhoc/App/a.ipa'], ['GET', '/api/jobs'], ['POST', '/api/fix'], ['POST', '/api/adhoc/build/App'], ['POST', '/api/tickets/m:x/fix']]) assert.equal(mesh.peerRouteAllowed(m, p), true, `${m} ${p}`);
  for (const [m, p] of [['GET', '/'], ['GET', '/api/tickets'], ['POST', '/api/reviews/1/post'], ['POST', '/api/push/ntfy/login'], ['POST', '/api/mesh/pull'], ['DELETE', '/api/jobs/1'], ['GET', '/report']]) assert.equal(mesh.peerRouteAllowed(m, p), false, `${m} ${p}`);
});

test('the mesh token is not sent over plain http without an opt-in', async () => {
  const cfg = { mesh: { peers: [] } };
  assert.equal(mesh.peerUrlProblem('https://mac.tail1.ts.net', cfg), null);
  assert.equal(mesh.peerUrlProblem('http://127.0.0.1:8787', cfg), null);
  assert.match(mesh.peerUrlProblem('http://192.0.2.9:8787', cfg), /plain http/);
  assert.match(mesh.peerUrlProblem('http://127.0.0.1.evil.example', cfg), /plain http/);
  assert.equal(mesh.peerUrlProblem('http://192.0.2.9:8787', { mesh: { allowInsecure: true } }), null);
  assert.equal(mesh.peerUrlProblem('http://192.0.2.9:8787', { mesh: { peers: [{ url: 'http://192.0.2.9:8787/', insecure: true }] } }), null);
  assert.match(mesh.peerUrlProblem('http://192.0.2.10:8787', { mesh: { peers: [{ url: 'http://192.0.2.9:8787', insecure: true }] } }), /plain http/);
  // refused before any connection is made
  const peers = { mesh: { peers: [{ name: 'lan', url: 'http://192.0.2.9:8787' }] } };
  setConfig(peers);
  await mesh.heartbeat(peers);
  assert.match(mesh.meshView(peers).find((p) => p.name === 'lan').error, /plain http/);
  setConfig({});
});

const snapRow = (app, key, v, mu = '2999-01-01T00:00:00.000Z') => ({ source: 'adhoc', app, key, json: JSON.stringify(v), updated: mu, mu });
const UD = 'A'.repeat(40), UD2 = 'B'.repeat(40);
const snapOf = (app, key) => db.get("SELECT json FROM snapshots WHERE source='adhoc' AND app=? AND key=?", app, key)?.json;

test('a worker takes only pending enrollments from a peer: no approvals, apps or builds', () => {
  db.open();
  db.putSnapshot('adhoc', '_device', UD, { udid: UD, status: 'allowed' });
  const rows = [
    snapRow('_device', UD2, { udid: UD2, status: 'allowed' }),
    snapRow('_device', UD, { udid: UD, status: 'pending' }),
    snapRow('_device', UD.toLowerCase(), { udid: UD.toLowerCase(), status: 'pending' }),
    snapRow('_device', 'C'.repeat(40), { udid: UD2, status: 'pending' }),
    snapRow('_meta', 'apps', [{ name: 'X', project: '/tmp/x.xcodeproj', scheme: 'X' }]),
    snapRow('App', 'build', { file: 'a.ipa' }),
  ];
  assert.equal(mesh.mergeRows('snapshots', rows, { worker: true }), 0);
  assert.equal(JSON.parse(snapOf('_device', UD)).status, 'allowed');
  assert.equal(snapOf('_meta', 'apps'), undefined);
  assert.equal(mesh.mergeRows('snapshots', [snapRow('_device', UD2, { udid: UD2, status: 'pending' })], { worker: true }), 1);
});

test('a mirroring node takes the worker rows, but never a build whose file is a path', () => {
  const bad = ['../../etc/x.ipa', '/etc/x.ipa', '..ipa', '.hidden.ipa', 'a/b.ipa', 7];
  for (const file of bad) assert.equal(mesh.mergeRows('snapshots', [snapRow('Bad', 'build', { file })], { worker: false }), 0, String(file));
  assert.equal(mesh.mergeRows('snapshots', [snapRow('App', 'build', { file: 'app-1.0-1-abc.ipa' })], { worker: false }), 1);
  assert.equal(mesh.mergeRows('snapshots', [snapRow('_device', UD2.toLowerCase(), { udid: UD2.toLowerCase(), status: 'allowed' })], { worker: false }), 1);
});

test('mirror ignores a stored build record with a traversal name or an unknown node', async () => {
  db.putSnapshot('adhoc', 'Old', 'build', { file: '../../escape.ipa', node: 'mac', sha256: 'x' });
  db.putSnapshot('adhoc', 'Who', 'build', { file: 'ok.ipa', node: 'stranger', sha256: 'x' });
  db.exec("DELETE FROM snapshots WHERE source='adhoc' AND app='App'");
  const asked = [];
  await adhoc.mirror({ mesh: { node: 'nas', peers: [{ name: 'mac' }] }, adhoc: { apps: [] } }, async (...a) => { asked.push(a); });
  assert.deepEqual(asked, []);
});

test('merge drops unshared kv keys and push endpoints that are not push services', () => {
  const mu = '2999-01-01T00:00:00.000Z';
  assert.equal(mesh.mergeRows('kv', [{ k: 'mesh-cursor:x:kv', v: '1', mu }, { k: 'backup-check-at', v: '1', mu }]), 0);
  assert.equal(mesh.mergeRows('kv', [{ k: 'x-last', v: '1', mu }]), 1);
  const sub = (endpoint, removed = 0) => ({ endpoint, p256dh: 'p', auth: 'a', created: mu, removed, mu });
  assert.equal(mesh.mergeRows('push_subs', [sub('https://192.168.1.1/admin')]), 0);
  assert.equal(mesh.mergeRows('push_subs', [sub('https://web.push.apple.com/ok')]), 1);
});

test('push: a stored endpoint that is not a push service is never posted to', async () => {
  db.exec("INSERT INTO push_subs (endpoint, p256dh, auth, created, removed) VALUES ('https://internal.example/x', 'p', 'a', 'now', 0)");
  let posted = 0;
  const r = await notify.pushTo({ endpoint: 'https://internal.example/x' }, { title: 't' }, { keys: {}, transport: async () => { posted++; return { status: 201 }; } });
  assert.equal(r.ok, false);
  assert.equal(posted, 0);
  assert.equal(db.get("SELECT removed FROM push_subs WHERE endpoint = 'https://internal.example/x'").removed, 1);
});

test('keychain writes go over stdin, and fall back only when that cannot work', async () => {
  assert.equal(config.keychainLine('a', 'two\nlines'), null);
  assert.equal(config.keychainLine('a', 'x'.repeat(5000)), null);
  assert.match(config.keychainLine('a', 'q"uo\\te'), /-w "q\\"uo\\\\te"\n$/);
  const calls = [];
  let stored = 's3cret';
  const io = { pipe: async (s) => calls.push(['stdin', s]), exec: async (args) => { calls.push(['argv', args]); return { stdout: `${stored}\n` }; } };
  assert.equal(await config.writeKeychain('a', 's3cret', io), 'stdin');
  assert.ok(!calls.filter((c) => c[0] === 'argv').some((c) => c[1].includes('s3cret')), 'the value is not an argument');
  stored = 'garbled';
  assert.equal(await config.writeKeychain('a', 's3cret', io), 'argv');
  assert.ok(calls.at(-1)[1].includes('s3cret'));
});

test('enrollment challenges are capped', () => {
  const first = /enroll\/([0-9a-f]{32})/.exec(adhoc.enrollProfile('https://h.example.com'))[1];
  for (let i = 0; i < 150; i++) adhoc.enrollProfile('https://h.example.com');
  assert.throws(() => adhoc.acceptEnrollment(first, Buffer.from('')), /expired/);
});

// ---- the real HTTP handler, on an ephemeral loopback port (no scheduler) ------------------------
const { serve } = await import('./server.mjs');
const server = await serve();
const port = server.address().port;
after(() => server.close());
const call = (path, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, path, method, headers: { host: 'localhost', ...headers }, agent: false }, (res) => {
    let text = ''; res.on('data', (d) => { text += d; }); res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
  });
  r.on('error', reject);
  r.end(body);
});
const json = { 'x-hopps': '1', 'content-type': 'application/json' };

test('server: a plain local install works without a password', async () => {
  setConfig({});
  assert.equal((await call('/api/ranges')).status, 200);
  const r = await call('/login');
  assert.match(r.headers['content-security-policy'], /base-uri 'none'; form-action 'self'/);
  assert.equal(r.headers['strict-transport-security'], undefined);
});

test('server: the forged-header bypasses are closed behind a proxy', async () => {
  setConfig({ publicUrl: 'https://hopps.example.com', trustProxy: true, tailnetSkipsPassword: true });
  assert.equal((await call('/api/ranges', { headers: { 'x-forwarded-for': '100.64.0.1' } })).status, 401);
  assert.equal((await call('/api/ranges', { headers: { 'tailscale-user-login': 'x@example.com' } })).status, 401);
  assert.equal((await call('/api/ranges')).status, 401, 'bare loopback');
  assert.equal((await call('/api/ranges', { headers: { host: 'evil.example', 'x-forwarded-host': 'localhost' } })).status, 403);
  assert.equal((await call('/api/ranges', { headers: { host: 'x.tail9.ts.net' } })).status, 403);
  const r = await call('/login', { headers: { host: 'hopps.example.com' } });
  assert.match(r.headers['strict-transport-security'], /max-age/);
  setConfig({ publicUrl: 'https://hopps.example.com', tailnetSkipsPassword: true, trustedProxies: ['127.0.0.1'] });
  assert.equal((await call('/api/ranges', { headers: { 'x-forwarded-for': '100.64.0.1' } })).status, 200, 'the named proxy is believed');
});

test('server: password sign-in still works behind the proxy', async () => {
  setConfig({ publicUrl: 'https://hopps.example.com', trustProxy: true, trustLoopback: false });
  auth._resetLimits();
  const h = { ...json, host: 'hopps.example.com' };
  assert.equal((await call('/api/login', { method: 'POST', headers: h, body: '{nope' })).status, 400);
  assert.equal((await call('/api/login', { method: 'POST', headers: h, body: 'null' })).status, 401);
  const r = await call('/api/login', { method: 'POST', headers: h, body: JSON.stringify({ password: PASSWORD }) });
  assert.equal(r.status, 200);
  const cookie = r.headers['set-cookie'][0].split(';')[0];
  assert.equal((await call('/api/ranges', { headers: { host: 'hopps.example.com', cookie } })).status, 200);
});

test('server: mesh token scope, report ticket and cross-site GETs', async () => {
  setConfig({ publicUrl: 'https://hopps.example.com' });
  const bearer = { authorization: `Bearer ${TOKEN}`, host: 'whatever.internal' };
  assert.equal((await call('/api/mesh/status', { headers: bearer })).status, 200);
  assert.equal((await call('/api/mesh/pull?table=kv', { headers: bearer })).status, 200);
  assert.equal((await call('/api/ranges', { headers: bearer })).status, 403);
  assert.equal((await call('/api/mesh/status', { headers: { authorization: `Bearer ${'n'.repeat(43)}` } })).status, 401);
  assert.equal((await call('/api/mesh/status', { headers: { authorization: `Bearer ${'é'.repeat(43)}` } })).status, 401);
  const { localTicket } = await import('./identity.mjs');
  assert.equal((await call('/report?range=7d', { headers: { host: '127.0.0.1' } })).status, 302);
  assert.equal((await call(`/report?range=7d&ticket=${localTicket(process.env.HOPPS_HOME, 'report')}`, { headers: { host: '127.0.0.1' } })).status, 200);
  assert.equal((await call('/api/ranges', { headers: { host: '127.0.0.1', 'x-hopps-local': localTicket(process.env.HOPPS_HOME, 'warm:/api/ranges') } })).status, 200);
  setConfig({});
  for (const p of ['/api/report.pdf', '/adhoc/enroll.mobileconfig']) assert.equal((await call(p, { headers: { 'sec-fetch-site': 'cross-site' } })).status, 403, p);
});
