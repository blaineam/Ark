// Answering a store review by hand: what you type is what the store gets, Claude never runs, and text
// that's too long or fails to post is never lost. Every store is a stub: nothing here can reach a real one.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { generateKeyPairSync } from 'node:crypto';
import { REPLY_LIMIT, replyLength, savedReply, saveReply, forgetReply } from '../web/replies.js';

const home = process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-review-reply-'));
process.env.ROCKET_CONFIG_DIR = join(home, 'rocket');
for (const k of Object.keys(process.env)) if (/^HOPPS_(PORT|HOST|PUBLIC_URL|TRUST|TAILNET|ALLOW|PEERS|MESH|NODE|PRIORITY|NTFY)/.test(k)) delete process.env[k];
process.env.HOPPS_PORT = '0';
const pem = (k) => k.export({ type: 'pkcs8', format: 'pem' });
process.env.HOPPS_PLAY_SERVICE_ACCOUNT = JSON.stringify({ client_email: 'a@example.com', private_key: pem(generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey) });
process.env.HOPPS_MS_CLIENT_SECRET = 'made-up';
mkdirSync(process.env.ROCKET_CONFIG_DIR);
const p8 = join(process.env.ROCKET_CONFIG_DIR, 'key.p8');
writeFileSync(p8, pem(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey), { mode: 0o600 });
writeFileSync(join(process.env.ROCKET_CONFIG_DIR, 'config.json'), JSON.stringify({ ascKeyId: 'KEY', ascIssuerId: 'ISSUER', ascKeyPath: p8, apps: [] }));
writeFileSync(join(home, 'config.json'), JSON.stringify({
  ms: { tenantId: 't', clientId: 'c' },
  apps: { Demo: { dir: home, bundleId: 'com.example.demo', play: { packageName: 'com.example.demo' }, ms: { appId: '9DEMO' }, supportEmail: 'demo@example.com' } },
}));

// The stores. `sent` is every reply one of them received; `refuse` makes the next posts fail.
const sent = [];
let refuse = null;
const answer = (status, body) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (/oauth2/.test(u)) return answer(200, { access_token: 'made-up' });
  const post = (opts.method || 'GET') === 'POST';
  if (post && /androidpublisher.*:reply$|\/reviews\/responses$|\/customerReviewResponses$/.test(u)) {
    if (refuse) return answer(refuse, { error: { message: 'the store said no' }, errors: [{ status: String(refuse), code: 'NO', title: 'the store said no', detail: 'the store said no' }] });
    const b = JSON.parse(opts.body);
    sent.push(b.replyText ?? b.Responses?.[0].ResponseText ?? b.data.attributes.responseBody);
    return answer(200, {});
  }
  throw new Error(`unexpected request in a test: ${opts.method || 'GET'} ${u}`);
};

const db = await import('./db.mjs');
db.open();
const { upsertReview } = await import('./review-store.mjs');
const { serve } = await import('./server.mjs');
const server = await serve();
after(() => server.close());
const post = (id, text) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port: server.address().port, path: `/api/reviews/${encodeURIComponent(id)}/post`, method: 'POST', agent: false,
    headers: { host: 'localhost', 'x-hopps': '1', 'content-type': 'application/json' } }, (res) => {
    let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, ...JSON.parse(t) }));
  });
  r.on('error', reject);
  r.end(JSON.stringify({ text }));
});
let n = 0;
const review = (store) => {
  const id = `${{ appstore: 'asc', play: 'play', msstore: 'ms' }[store]}:${++n}`;
  upsertReview({ id, store, app: 'Demo', rating: 2, title: 'Hm', body: 'It lost my place', author: `reader-${n}`, created: '2026-11-01T00:00:00Z' });
  return id;
};
const row = (id) => db.get('SELECT response, draft_reply FROM reviews WHERE id = ?', id);

for (const store of ['appstore', 'play', 'msstore']) {
  test(`${store}: a typed reply is posted word for word, and no Claude job is made`, async () => {
    const id = review(store), text = 'Hi — "sorry" about that!\n\nIt\'s fixed in 2.1 <3 & thanks 🐰';
    sent.length = 0;
    assert.equal((await post(id, text)).ok, true);
    assert.deepEqual(sent, [text]);
    assert.equal(row(id).response, text);
    assert.equal(db.get('SELECT count(*) n FROM jobs').n, 0);
  });

  test(`${store}: a refused post reports the error and records no reply`, async () => {
    const id = review(store);
    db.exec("UPDATE reviews SET draft_reply = 'Claude wrote this' WHERE id = ?", id);
    sent.length = 0; refuse = 403;
    const r = await post(id, 'My own words'); refuse = null;
    assert.notEqual(r.status, 200);
    assert.match(r.error, /the store said no/);
    assert.deepEqual({ ...row(id) }, { response: null, draft_reply: 'Claude wrote this' });
  });
}

test('a reply over the store limit is refused before it is sent, never cut short', async () => {
  for (const [store, max] of Object.entries(REPLY_LIMIT)) {
    const id = review(store);
    sent.length = 0;
    const r = await post(id, 'x'.repeat(max + 1));
    assert.equal(r.status, 400);
    assert.match(r.error, /1 too many/);
    assert.deepEqual(sent, []);
    assert.equal((await post(id, 'x'.repeat(max))).ok, true, `${store} takes exactly ${max}`);
    assert.equal(sent[0].length, max);
  }
});

test('the counter: limits where the store has one, a plain count where it does not', () => {
  assert.deepEqual(replyLength('play', 'abc'), { text: '3 of 350 characters', over: false });
  assert.deepEqual(replyLength('play', 'x'.repeat(352)), { text: '352 of 350 characters, 2 too many', over: true });
  assert.deepEqual(replyLength('msstore', ''), { text: '0 of 1,000 characters', over: false });
  assert.deepEqual(replyLength('appstore', 'x'.repeat(6000)), { text: '6,000 characters', over: false });
  assert.deepEqual(replyLength('appstore', ' a '), { text: '1 character', over: false }, 'counted as it will be posted');
});

test('typed text is kept until it is posted, cancelled, or overtaken by a new public reply', () => {
  const m = new Map(), at = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
  assert.equal(savedReply('play:1', '', at), null);
  saveReply('play:1', '', 'half a repl', at);
  assert.equal(savedReply('play:1', null, at), 'half a repl');
  assert.equal(savedReply('play:2', '', at), null, 'another review');
  assert.equal(savedReply('play:1', 'posted since', at), null, 'the public reply changed');
  forgetReply('play:1', at);
  assert.equal(savedReply('play:1', '', at), null);
  saveReply('play:1', 'Thanks!', 'Thanks!', at);
  assert.equal(m.size, 0, 'an untouched edit leaves nothing behind');
  const broken = { getItem() { throw new Error('blocked'); }, setItem() { throw new Error('full'); }, removeItem() { throw new Error('blocked'); } };
  saveReply('play:1', '', 'x', broken); forgetReply('play:1', broken);
  assert.equal(savedReply('play:1', '', broken), null, 'no storage: nothing kept, nothing thrown');
});
