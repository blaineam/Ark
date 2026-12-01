// Standard Web Push, built on node:crypto with no dependencies.
//   RFC 8030  the push protocol: POST the encrypted body to the subscription's endpoint
//   RFC 8291  message encryption: ECDH (P-256) + HKDF-SHA-256 → AES-128-GCM, "aes128gcm" coding (RFC 8188)
//   RFC 8292  VAPID: an ES256 JWT that identifies this server to the push service
// Works with Apple (web.push.apple.com, for home-screen web apps on iOS 16.4+), Mozilla and Google.
import { createECDH, createHmac, createCipheriv, createPrivateKey, createPublicKey, randomBytes, sign } from 'node:crypto';
import { request } from 'node:https';

export const b64u = (buf) => Buffer.from(buf).toString('base64url');
export const unb64u = (s) => Buffer.from(String(s), 'base64url');

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();
// HKDF-Expand for one block (every output here is ≤ 32 bytes): T(1) = HMAC(PRK, info || 0x01).
const expand = (prk, info, len) => hmac(prk, Buffer.concat([info, Buffer.from([1])])).subarray(0, len);

// ---- VAPID keys ------------------------------------------------------------------------------
// Stored as { publicKey, privateKey }: the uncompressed P-256 point (65 bytes) and the private
// scalar (32 bytes), both base64url. The public key is the browser's applicationServerKey.
export function generateVapidKeys() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

function vapidPrivateKey({ publicKey, privateKey }) {
  const pub = unb64u(publicKey);
  return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: privateKey, x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
}
export function vapidPublicKeyObject(publicKey) {
  const pub = unb64u(publicKey);
  return createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)) }, format: 'jwk' });
}

// RFC 8292 §2: aud = the push service's origin, exp ≤ 24 h ahead (Apple rejects more), sub = a
// contact URL or mailto:. ES256 signatures are the raw r || s pair (JOSE), not DER.
export function vapidJwt(keys, endpoint, { subject, ttlSeconds = 12 * 3600, nowSeconds = Math.floor(Date.now() / 1000) } = {}) {
  const header = b64u(JSON.stringify({ typ: 'JWT', alg: 'ES256' }));
  const claims = b64u(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowSeconds + ttlSeconds, sub: subject }));
  const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key: vapidPrivateKey(keys), dsaEncoding: 'ieee-p1363' });
  return `${header}.${claims}.${b64u(sig)}`;
}
export const vapidAuthorization = (keys, endpoint, opts) => `vapid t=${vapidJwt(keys, endpoint, opts)}, k=${keys.publicKey}`;

// ---- RFC 8291 encryption ---------------------------------------------------------------------
// One record, rs = 4096: header (salt 16 | rs 4 | idlen 1 | keyid = our ephemeral public key 65)
// followed by AES-128-GCM(plaintext || 0x02). `asPrivateKey` and `salt` exist for the RFC test
// vectors; in use both are fresh per message.
export function encrypt(payload, { p256dh, auth }, { asPrivateKey, salt } = {}) {
  const uaPublic = unb64u(p256dh);
  const authSecret = unb64u(auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh key');
  if (authSecret.length !== 16) throw new Error('bad auth secret');
  const as = createECDH('prime256v1');
  if (asPrivateKey) as.setPrivateKey(unb64u(asPrivateKey)); else as.generateKeys();
  const asPublic = as.getPublicKey();
  const ecdhSecret = as.computeSecret(uaPublic);
  const s = salt ? unb64u(salt) : randomBytes(16);

  const prkKey = hmac(authSecret, ecdhSecret);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = expand(prkKey, keyInfo, 32);
  const prk = hmac(s, ikm);
  const cek = expand(prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16);
  const nonce = expand(prk, Buffer.from('Content-Encoding: nonce\0'), 12);

  const plain = Buffer.concat([Buffer.from(payload), Buffer.from([2])]);
  if (plain.length + 16 + 86 > 4096) throw new Error('push payload too large (max ~3990 bytes)');
  const c = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  const header = Buffer.alloc(21);
  s.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, body]);
}

// ---- delivery --------------------------------------------------------------------------------
// Resolves { status, body }. 201 = accepted. 404/410 = the subscription is gone (delete it).
// payload null = a push with no body (no encryption at all): the service worker shows a generic
// alert. Useful to tell "the device never gets pushes" from "it can't decrypt them".
export function sendPush(sub, payload, { keys, subject, ttl = 24 * 3600, urgency = 'normal', topic, transport } = {}) {
  const body = payload == null ? Buffer.alloc(0) : encrypt(typeof payload === 'string' ? payload : JSON.stringify(payload), sub.keys || sub);
  const headers = {
    authorization: vapidAuthorization(keys, sub.endpoint, { subject }),
    ...(body.length ? { 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream' } : {}),
    'content-length': body.length, ttl: String(ttl), urgency,
    ...(topic ? { topic: String(topic).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) } : {}),
  };
  if (transport) return transport(sub.endpoint, headers, body);
  const url = new URL(sub.endpoint);
  if (url.protocol !== 'https:') return Promise.reject(new Error('push endpoint must be https'));
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers, timeout: 15_000, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 500) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('push service timed out')));
    req.on('error', reject);
    req.end(body);
  });
}

// Only real push services: a subscription endpoint is attacker-influenced input (any signed-in
// browser could post one), so Hopps never POSTs to arbitrary hosts.
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /^fcm\.googleapis\.com$/, /(^|\.)notify\.windows\.com$/, /^updates\.push\.services\.mozilla\.com$/];
export function endpointAllowed(endpoint) {
  try { const u = new URL(endpoint); return u.protocol === 'https:' && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname)); } catch { return false; }
}
