// Web Push: RFC 8291 encryption (its own test vector), RFC 8292 VAPID JWTs, subscription storage,
// per-type switches, dedupe and expired-subscription handling — no network.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createECDH, createHmac, createDecipheriv, verify } from 'node:crypto';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-push-test-'));
const wp = await import('./webpush.mjs');

// RFC 8291 §5 / Appendix A.
const V = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg', // gitleaks:allow (published RFC 8291 test vector)
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
};

test('aes128gcm encryption matches the RFC 8291 test vector byte for byte', () => {
  const out = wp.encrypt(V.plaintext, { p256dh: V.uaPublic, auth: V.auth }, { asPrivateKey: V.asPrivate, salt: V.salt });
  assert.equal(wp.b64u(out), V.body);
});

// The receiving side, written independently from the RFC, to check fresh (random) messages too.
function decrypt(body, uaPrivate, auth) {
  const salt = body.subarray(0, 16), rs = body.readUInt32BE(16), idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen), ct = body.subarray(21 + idlen);
  assert.equal(rs, 4096);
  const ua = createECDH('prime256v1'); ua.setPrivateKey(wp.unb64u(uaPrivate));
  const h = (k, d) => createHmac('sha256', k).update(d).digest();
  const ikm = h(h(wp.unb64u(auth), ua.computeSecret(asPublic)), Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = h(salt, ikm);
  const cek = h(prk, Buffer.from('Content-Encoding: aes128gcm\0\x01')).subarray(0, 16);
  const nonce = h(prk, Buffer.from('Content-Encoding: nonce\0\x01')).subarray(0, 12);
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(-16));
  const plain = Buffer.concat([d.update(ct.subarray(0, -16)), d.final()]);
  assert.equal(plain.at(-1), 2, 'last-record delimiter');
  return plain.subarray(0, -1).toString();
}

test('fresh messages use a new key + salt each time and decrypt on the device side', () => {
  const a = wp.encrypt('{"title":"hi"}', { p256dh: V.uaPublic, auth: V.auth });
  const b = wp.encrypt('{"title":"hi"}', { p256dh: V.uaPublic, auth: V.auth });
  assert.notEqual(wp.b64u(a), wp.b64u(b));
  assert.equal(decrypt(a, V.uaPrivate, V.auth), '{"title":"hi"}');
  assert.throws(() => wp.encrypt('x', { p256dh: 'AAAA', auth: V.auth }), /p256dh/);
  assert.throws(() => wp.encrypt('x'.repeat(4000), { p256dh: V.uaPublic, auth: V.auth }), /too large/);
});

test('VAPID JWT: ES256 over header.claims, audience = push service origin, ≤ 24 h, verifiable with the public key', () => {
  const keys = wp.generateVapidKeys();
  assert.equal(wp.unb64u(keys.publicKey).length, 65);
  const jwt = wp.vapidJwt(keys, 'https://web.push.apple.com/EXAMPLE-ENDPOINT', { subject: 'https://hopps.example.ts.net', nowSeconds: 1_700_000_000 });
  const [h, c, s] = jwt.split('.');
  assert.deepEqual(JSON.parse(wp.unb64u(h)), { typ: 'JWT', alg: 'ES256' });
  assert.deepEqual(JSON.parse(wp.unb64u(c)), { aud: 'https://web.push.apple.com', exp: 1_700_000_000 + 12 * 3600, sub: 'https://hopps.example.ts.net' });
  assert.equal(wp.unb64u(s).length, 64, 'raw r||s, not DER');
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key: wp.vapidPublicKeyObject(keys.publicKey), dsaEncoding: 'ieee-p1363' }, wp.unb64u(s)));
  const other = wp.generateVapidKeys();
  assert.ok(!verify('sha256', Buffer.from(`${h}.${c}`), { key: wp.vapidPublicKeyObject(other.publicKey), dsaEncoding: 'ieee-p1363' }, wp.unb64u(s)));
  assert.match(wp.vapidAuthorization(keys, 'https://fcm.googleapis.com/fcm/send/x', { subject: 'mailto:a@b.c' }), new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${keys.publicKey}$`));
});

test('only real push services are accepted as endpoints', () => {
  assert.ok(wp.endpointAllowed('https://web.push.apple.com/EXAMPLE-ENDPOINT'));
  assert.ok(wp.endpointAllowed('https://fcm.googleapis.com/fcm/send/abc'));
  assert.ok(wp.endpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/abc'));
  for (const bad of ['http://web.push.apple.com/x', 'https://evil.example/x', 'https://web.push.apple.com.evil.example/x', 'https://web.push.apple.com:8443/x', 'nope'])
    assert.ok(!wp.endpointAllowed(bad), bad);
});

// ---- storage, switches, dedupe, delivery ----------------------------------------------------
let db, N;
const ua = createECDH('prime256v1'); ua.generateKeys();
const sub = (n) => ({ endpoint: `https://web.push.apple.com/device-${n}`, keys: { p256dh: wp.b64u(ua.getPublicKey()), auth: wp.b64u(Buffer.alloc(16, n)) } });
before(async () => {
  db = await import('./db.mjs');
  db.open();
  N = await import('./notify.mjs');
  // A VAPID key without touching the keychain.
  process.env.HOPPS_VAPID_KEYS = JSON.stringify(wp.generateVapidKeys());
});
beforeEach(() => { db.exec('DELETE FROM push_subs'); db.exec('DELETE FROM notifications'); db.exec(`DELETE FROM snapshots WHERE key = 'notify-prefs'`); N._setSink(null); });

test('subscriptions: stored, listed without the endpoint, re-subscribe revives, remove is a soft delete', async () => {
  const { id } = await N.subscribe({ subscription: sub(1), name: 'iPhone', ua: 'Safari' });
  await N.subscribe({ subscription: sub(2), name: 'iPad' });
  const list = N.devices();
  assert.deepEqual(list.map((d) => d.name), ['iPhone', 'iPad']);
  assert.ok(!('endpoint' in list[0]) && list[0].service === 'web.push.apple.com' && list[0].id === id);
  assert.ok(N.removeDevice(id));
  assert.deepEqual(N.devices().map((d) => d.name), ['iPad']);
  assert.equal(db.get('SELECT removed FROM push_subs WHERE endpoint = ?', sub(1).endpoint).removed, 1, 'kept as a tombstone so the removal replicates');
  await N.subscribe({ subscription: sub(1), name: 'iPhone again' });
  assert.equal(N.devices().length, 2);
  await assert.rejects(N.subscribe({ subscription: { ...sub(3), endpoint: 'https://evil.example/x' } }), /not supported/);
  await assert.rejects(N.subscribe({ subscription: { ...sub(3), keys: { p256dh: 'short', auth: 'x' } } }), /bad subscription keys/);
});

test('per-type switches: a muted type is recorded (for dedupe) but not delivered', () => {
  const got = [];
  N._setSink((n) => got.push(n.type));
  assert.equal(N.prefs().crash, true, 'everything is on by default');
  N.setPrefs({ crash: false, nonsense: true });
  assert.equal(N.prefs().crash, false);
  assert.ok(!('nonsense' in N.prefs()));
  N.notify({ type: 'crash', title: 'a', key: 'c1' });
  N.notify({ type: 'approved', title: 'b', key: 'a1' });
  N.notify({ type: 'approved', title: 'b again', key: 'a1' });
  assert.deepEqual(got, ['approved']);
  assert.equal(db.get(`SELECT pushed_at FROM notifications WHERE key = 'c1'`).pushed_at, 'muted');
});

test('flush sends each pending alert once to every device, retires 404/410 subscriptions', async () => {
  await N.subscribe({ subscription: sub(1), name: 'iPhone' });
  await N.subscribe({ subscription: sub(2), name: 'Old phone' });
  db.exec(`INSERT INTO notifications (key, type, title, body, url, created) VALUES ('approved:x', 'approved', 'MyApp approved ✅', 'MAC_OS 7.1.0', '/#/review', ?)`, new Date().toISOString());
  const calls = [];
  const transport = async (endpoint, headers, body) => {
    calls.push({ endpoint, headers, body });
    return { status: endpoint.endsWith('device-2') ? 410 : 201, body: '' };
  };
  assert.equal(await N.flush({ transport, force: true }), 1);
  assert.equal(await N.flush({ transport, force: true }), 0, 'never twice');
  assert.equal(calls.length, 2);
  const h = calls[0].headers;
  assert.equal(h['content-encoding'], 'aes128gcm');
  assert.equal(h.ttl, '86400');
  assert.match(h.authorization, /^vapid t=.+, k=.+/);
  const payload = JSON.parse(decrypt(calls.find((c) => c.endpoint.endsWith('device-1')).body, wp.b64u(ua.getPrivateKey()), wp.b64u(Buffer.alloc(16, 1))));
  assert.deepEqual(payload, { title: '🐰 MyApp approved ✅', body: 'MAC_OS 7.1.0', url: '/#/review', tag: 'approvedx', type: 'approved' });
  assert.deepEqual(N.devices().map((d) => d.name), ['iPhone'], 'the 410 one is gone');
  assert.match(db.get(`SELECT pushed_at FROM notifications WHERE key = 'approved:x'`).pushed_at, /\(1\/2\)$/);
});

test('a device that was registered with another node\'s key gets its alerts with that key, or is told to renew', async () => {
  const mine = wp.generateVapidKeys(), theirs = wp.generateVapidKeys(), lost = wp.generateVapidKeys();
  for (const r of db.all('SELECT endpoint FROM push_subs')) db.exec('UPDATE push_subs SET removed = 1 WHERE endpoint = ?', r.endpoint);
  await N.subscribe({ subscription: sub(1), name: 'iPhone' }); await N.subscribe({ subscription: sub(2), name: 'Mac' });
  let asked = 0, used = []; N._setPeerKeys(async () => { asked++; return [theirs, {}]; });
  const made = { 'device-1': theirs, 'device-2': lost };
  const transport = async (endpoint, headers) => {
    const k = headers.authorization.split('k=')[1]; used.push(k);
    return k === made[endpoint.split('/').pop()]?.publicKey ? { status: 201, body: '' } : { status: 400, body: '{"reason":"VapidPkHashMismatch"}' };
  };
  const rows = () => db.all('SELECT * FROM push_subs WHERE removed = 0 ORDER BY endpoint'), note = { title: 'x', type: 'qa' };
  assert.equal((await N.pushTo(rows()[0], note, { keys: mine, transport })).ok, true); assert.deepEqual(used, [mine.publicKey, theirs.publicKey]);
  used = []; await N.pushTo(rows()[0], note, { keys: mine, transport }); assert.deepEqual(used, [theirs.publicKey], 'remembered');
  assert.equal(asked, 1);
  const r = await N.pushTo(rows()[1], note, { keys: mine, transport });
  assert.equal(r.ok, false); assert.match(r.error, /open Hopps once/);
  assert.equal(rows()[1].last_error, 'made with an earlier key'); assert.equal(rows().length, 2, 'it stays listed until the device renews it');
  N._setPeerKeys(null);
});

test('a slow or failing keychain read never blocks: the key loads in the background, push waits for it', async () => {
  const keys = wp.generateVapidKeys();
  let release;
  N._setSecretStore(() => new Promise((r) => { release = () => r(JSON.stringify(keys)); }), async () => {});
  const t0 = performance.now();
  assert.equal(N.vapidKeysNow(), null, 'a request gets "not ready" at once instead of waiting');
  await new Promise((r) => setImmediate(r));
  assert.ok(performance.now() - t0 < 50, 'the event loop keeps turning while the read is pending');
  const p = N.warmVapid();
  release();
  assert.deepEqual(await p, keys);
  assert.deepEqual(N.vapidKeysNow(), keys, 'cached after the first read');

  N._setSecretStore(async () => { throw new Error('keychain locked'); }, async () => { throw new Error('keychain locked'); });
  assert.equal(N.vapidKeysNow(), null);
  assert.equal(await N.warmVapid(), null, 'a failure disables push instead of throwing');
  await N.subscribe({ subscription: sub(1), name: 'iPhone' });
  await assert.rejects(N.sendTest({}), /not available yet/);
  N._setSecretStore(null, null);
});

test('a key that exists but cannot be read is never replaced', async () => {
  const writes = [];
  for (const unread of [null, '', 'damaged']) {
    N._setSecretStore(async () => unread, async (...a) => { writes.push(a); }, async () => false);
    assert.equal(await N.vapidKeys({ create: true }), null, String(unread));
  }
  assert.deepEqual(writes, []);
  // The next call reads again, and gets the saved key once the store answers.
  const keys = wp.generateVapidKeys();
  let ok = false;
  N._setSecretStore(async () => (ok ? JSON.stringify(keys) : null), async (...a) => { writes.push(a); }, async () => false);
  assert.equal(await N.vapidKeys({ create: true }), null);
  ok = true;
  assert.deepEqual(await N.vapidKeys({ create: true }), keys);
  assert.deepEqual(writes, []);
  N._setSecretStore(null, null);
});

test('secretAbsent: only a definite "not there" counts', async () => {
  const { secretAbsent } = await import('./config.mjs');
  const exits = (code) => ({ keychain: true, exec: async () => { if (code !== 0) throw Object.assign(new Error('x'), { code }); return {}; } });
  assert.equal(await secretAbsent('a', exits(44)), true);
  for (const code of [0, 36, 51, 128, null, 'ENOENT']) assert.equal(await secretAbsent('a', exits(code)), false, String(code));
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(`${tmpdir()}/hopps-secret-`);
  const file = `${dir}/secrets.json`;
  const inFile = () => secretAbsent('a', { keychain: false, file });
  assert.equal(await inFile(), true, 'no file yet');
  await writeFile(file, '{"b":"1"}'); assert.equal(await inFile(), true);
  await writeFile(file, '{"a":"1"}'); assert.equal(await inFile(), false);
  await writeFile(file, '{"a":'); assert.equal(await inFile(), false, 'a damaged file is not an empty one');
  await rm(dir, { recursive: true, force: true });
});
