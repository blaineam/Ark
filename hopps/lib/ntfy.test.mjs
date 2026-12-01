// ntfy channel: publish payload shape, type → priority/tags, dedupe and per-type switches, and a
// failing ntfy server never blocking Web Push (or the other way round) — no network.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createECDH } from 'node:crypto';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-ntfy-test-'));
writeFileSync(join(process.env.HOPPS_HOME, 'config.json'), JSON.stringify({
  allowedHosts: ['macbook.example-tailnet.ts.net'],
  ntfy: { url: 'https://ntfy.example-tailnet.ts.net:8443/', topic: 'hopps' },
}));
const wp = await import('./webpush.mjs');
process.env.HOPPS_VAPID_KEYS = JSON.stringify(wp.generateVapidKeys());
let db, N, cfg;
before(async () => {
  db = await import('./db.mjs');
  db.open();
  N = await import('./notify.mjs');
  cfg = await (await import('./config.mjs')).loadConfig();
  N._setNtfyToken(async () => 'tk_test');
});
after(() => N._setNtfyToken(null));
beforeEach(() => { db.exec('DELETE FROM push_subs'); db.exec('DELETE FROM notifications'); db.exec(`DELETE FROM snapshots WHERE key = 'notify-prefs'`); N._setSink(null); });

const ua = createECDH('prime256v1'); ua.generateKeys();
const sub = (n) => ({ endpoint: `https://web.push.apple.com/device-${n}`, keys: { p256dh: wp.b64u(ua.getPublicKey()), auth: wp.b64u(Buffer.alloc(16, n)) } });
const record = (key, type, title, body = '', url = null) => db.exec(`INSERT INTO notifications (key, type, title, body, url, created) VALUES (?, ?, ?, ?, ?, ?)`, key, type, title, body, url, new Date().toISOString());

test('publish payload: JSON to the server root, bearer token, topic/title/message/priority/tags/click', async () => {
  const calls = [];
  const r = await N.publishNtfy(cfg, { key: 'rejected:1', type: 'rejected', title: 'MyApp rejected ❌', body: 'Guideline 2.3.2', url: '/#/review' }, {
    transport: async (url, headers, body) => { calls.push({ url, headers, body: JSON.parse(body) }); return { status: 200, body: '{}' }; },
  });
  assert.deepEqual(r, { ok: true, status: 200 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://ntfy.example-tailnet.ts.net:8443/');
  assert.equal(calls[0].headers.authorization, 'Bearer tk_test');
  assert.equal(calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].body, { topic: 'hopps', title: 'MyApp rejected ❌', message: 'Guideline 2.3.2', priority: 4, tags: ['x', 'rejected'], click: 'https://macbook.example-tailnet.ts.net/#/review' });
});

test('priority mapping: rejections, crashes and QA high; approvals and fixes default; status low', () => {
  const p = (type) => N.ntfyMessage(cfg, { type, title: 't' }).priority;
  assert.equal(p('rejected'), 4);
  assert.equal(p('crash'), 4);
  assert.equal(p('qa'), 4);
  assert.equal(p('approved'), 3);
  assert.equal(p('fix'), 3);
  assert.equal(p('review'), 2);
  assert.equal(p('adhoc'), 2);
  assert.equal(p('something-new'), 3, 'unknown types are default priority');
  for (const t of Object.keys(N.TYPES)) assert.ok(N.NTFY_STYLE[t], `${t} has an ntfy style`);
  const m = N.ntfyMessage(cfg, { type: 'crash', title: 'Only a title' });
  assert.equal(m.message, 'Only a title', 'ntfy needs a message: the title stands in');
  assert.equal(m.click, 'https://macbook.example-tailnet.ts.net/#/crashes', 'default page per type');
  assert.equal(N.ntfyMessage({ ...cfg, ntfy: { ...cfg.ntfy, clickBase: 'https://hopps.example/' } }, { type: 'fix', title: 'x' }).click, 'https://hopps.example/#/jobs');
});

test('dedupe + switches: each alert goes to ntfy once; a muted type never does', async () => {
  const sent = [];
  const ntfyTransport = async (url, headers, body) => { sent.push(JSON.parse(body).title); return { status: 200, body: '' }; };
  N.setPrefs({ review: false });
  N._setSink(() => {}); // record only (no Mac banner); flush below delivers
  N.notify({ type: 'approved', title: 'MyApp approved', key: 'approved:myapp' });
  N.notify({ type: 'approved', title: 'MyApp approved (email)', key: 'approved:myapp' });
  N.notify({ type: 'review', title: 'MyApp in review', key: 'review:myapp' });
  await N.flush({ ntfyTransport, force: true });
  await N.flush({ ntfyTransport, force: true });
  assert.deepEqual(sent, ['MyApp approved']);
  assert.match(db.get(`SELECT pushed_at FROM notifications WHERE key = 'approved:myapp'`).pushed_at, /\(no devices, ntfy ok\)$/);
  assert.equal(db.get(`SELECT pushed_at FROM notifications WHERE key = 'review:myapp'`).pushed_at, 'muted');
});

test('a failing ntfy server never blocks Web Push, and a failing Web Push never blocks ntfy', async () => {
  await N.subscribe({ subscription: sub(1), name: 'iPad' });
  record('crash:1', 'crash', 'MyApp crashed', 'EXC_BAD_ACCESS');
  const pushes = [];
  let r = await N.flush({ force: true, transport: async (e) => { pushes.push(e); return { status: 201, body: '' }; }, ntfyTransport: async () => { throw new Error('connect ECONNREFUSED'); } });
  assert.equal(r, 1, 'the Web Push still went out');
  assert.equal(pushes.length, 1);
  assert.match(db.get(`SELECT pushed_at FROM notifications WHERE key = 'crash:1'`).pushed_at, /\(1\/1, ntfy failed\)$/);

  record('crash:2', 'crash', 'MyApp crashed again');
  const ntfy = [];
  r = await N.flush({ force: true, transport: async () => { throw new Error('push service down'); }, ntfyTransport: async (u, h, b) => { ntfy.push(JSON.parse(b)); return { status: 200, body: '' }; } });
  assert.equal(ntfy.length, 1, 'ntfy still went out');
  assert.equal(ntfy[0].priority, 4);
  assert.match(db.get(`SELECT pushed_at FROM notifications WHERE key = 'crash:2'`).pushed_at, /\(0\/1, ntfy ok\)$/);

  // A rejected publish (bad token) is reported, not thrown.
  const bad = await N.publishNtfy(cfg, { type: 'test', title: 't' }, { transport: async () => ({ status: 401, body: '{"error":"unauthorized"}' }) });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 401);
  N._setNtfyToken(async () => null);
  assert.match((await N.publishNtfy(cfg, { type: 'test', title: 't' })).error, /no ntfy-token/);
  N._setNtfyToken(async () => 'tk_test');
});

test('not configured: no ntfy publish, no error, Web Push unaffected', async () => {
  const off = { ...cfg, ntfy: { url: null, topic: 'hopps' } };
  assert.equal(N.ntfyConfigured(off), false);
  assert.match((await N.publishNtfy(off, { type: 'test', title: 't' })).error, /not set up/);
  assert.deepEqual(N.ntfyInfo(off), { configured: false, url: null, topic: 'hopps', user: 'iphone' });
});
