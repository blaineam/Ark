import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-growth-'));
const S = await import('./growth-stats.mjs');
const { putFacts, putSnapshot, exec, now } = await import('./db.mjs');
const G = await import('./growth.mjs');

// Repeatable chance, so a failure here is a bug and not bad luck.
let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const draw = (n, p) => { let s = 0; for (let i = 0; i < n; i++) if (rnd() < p) s++; return s; };

test('a change that does nothing is almost never kept, and a big real one mostly is', () => {
  const run = (p0, p1) => { let keep = 0, back = 0; for (let i = 0; i < 400; i++) { const v = S.verdict(S.compare({ before: { n: 1500, s: draw(1500, p0) }, after: { n: 1500, s: draw(1500, p1) } }), { ended: true }).verdict; if (v === 'keep') keep++; if (v === 'put_back') back++; } return { keep: keep / 400, back: back / 400 }; };
  const nothing = run(0.05, 0.05), better = run(0.05, 0.08), worse = run(0.08, 0.05);
  assert.ok(nothing.keep < 0.085 && nothing.back < 0.085, JSON.stringify(nothing));
  assert.ok(better.keep > 0.8 && better.back === 0, JSON.stringify(better));
  assert.ok(worse.back > 0.8 && worse.keep === 0, JSON.stringify(worse));
});

test('what every other app did too is not credited to the change', () => {
  const same = { before: { n: 2000, s: 100 }, after: { n: 2000, s: 160 } };
  assert.equal(S.verdict(S.compare(same), { ended: true }).verdict, 'keep');
  const season = S.compare({ ...same, controlBefore: { n: 9000, s: 450 }, controlAfter: { n: 9000, s: 720 } });
  assert.equal(season.controlled, true);
  assert.equal(S.verdict(season, { ended: true }).verdict, 'no_proof');
});

test('small numbers prove nothing, however good they look', () => {
  const c = S.compare({ before: { n: 60, s: 2 }, after: { n: 60, s: 9 } });
  assert.equal(c.enough, false);
  assert.equal(S.verdict(c, { ended: true }).verdict, 'no_proof');
  assert.equal(S.compare({ before: { n: 0, s: 0 }, after: { n: 5, s: 1 } }).enough, false);
});

test('before the planned end only clear harm ends a test', () => {
  const good = S.compare({ before: { n: 2000, s: 100 }, after: { n: 2000, s: 200 } }), awful = S.compare({ before: { n: 2000, s: 200 }, after: { n: 2000, s: 100 } });
  assert.equal(S.verdict(good, { ended: false }).verdict, 'running');
  assert.equal(S.verdict(awful, { ended: false }).verdict, 'stop');
});

test('length and size: whole weeks, two at least, more traffic is quicker, purchases never pass visitors', () => {
  assert.equal(S.weeksNeeded({ rate: 0.05, lift: 0.3, visitorsPerDay: 1e6 }), 2);
  assert.ok(S.weeksNeeded({ rate: 0.05, lift: 0.2, visitorsPerDay: 100 }) > S.weeksNeeded({ rate: 0.05, lift: 0.2, visitorsPerDay: 1000 }));
  assert.equal(S.weeksNeeded({ rate: 0.05, lift: 0.2, visitorsPerDay: 0 }), Infinity);
  assert.equal(S.detectableLift({ rate: 0.02, visitorsPerDay: 2 }), null);
  assert.ok(Number.isFinite(S.compare({ before: { n: 30, s: 45 }, after: { n: 30, s: 20 } }).z));
  const steady = Array.from({ length: 30 }, () => ({ n: 100, s: 5 })), wild = Array.from({ length: 30 }, (_, i) => ({ n: 100, s: i % 5 ? 1 : 21 }));
  assert.equal(S.dispersion(steady), 1);
  assert.ok(S.dispersion(wild) > 5);
});

// ---- the loop, on a made-up portfolio ------------------------------------------------------------
const apps = ['Big', 'Small', 'Paid', 'PeerA', 'PeerB'].map((name) => ({ name }));
const on = { growth: { enabled: true, hold: null } };
const T0 = '2027-03-01';
const facts = (app, date, { seen, got, bought = 0, usd = 0 }) => putFacts([
  { source: 'asc-analytics', app, date, metric: 'impression_unique', value: seen },
  { source: 'asc-analytics', app, date, metric: 'store_downloads', value: got + 3 }, // updates and redownloads are in the total
  { source: 'asc-analytics', app, date, metric: 'store_downloads', dim: 'download_type', dval: 'First-time Download', value: got },
  { source: 'asc-sales', app, date, metric: 'iap_units', value: bought }, { source: 'asc-sales', app, date, metric: 'proceeds_usd', value: usd },
]);
const price = (app, date, value) => putFacts([{ source: 'appstore', app, date, metric: 'price', value }]);
before(() => {
  for (let i = -100; i < 70; i++) {
    const date = G.addDays(T0, i);
    facts('Big', date, { seen: 400, got: i > 0 ? 24 : 12, bought: 1, usd: 6 });
    facts('Small', date, { seen: 4, got: i % 3 ? 0 : 1 });
    facts('Paid', date, { seen: 50, got: 1, usd: 5 });
    facts('PeerA', date, { seen: 300, got: 18, bought: 1, usd: 1 }); facts('PeerB', date, { seen: 300, got: 18, bought: 1, usd: 1 });
    for (const a of apps) price(a.name, date, a.name === 'Paid' ? 4.99 : 0);
  }
  for (const a of apps) putSnapshot('appstore', a.name, 'listing', { price: a.name === 'Paid' ? 4.99 : 0, ratingAvg: 4.5, ratingCount: 3, version: '1.0' });
});

test('the baseline counts first downloads only, and a paid app has no second step', () => {
  const b = G.baseline(apps, { today: T0 });
  const big = b.apps.find((x) => x.app === 'Big'), paid = b.apps.find((x) => x.app === 'Paid');
  assert.equal(b.apps[0].app, 'Big');
  assert.equal(b.to, '2027-02-26');
  assert.equal(big.downloads, 90 * 12); assert.equal(big.seen, 90 * 400); assert.ok(Math.abs(big.storeRate - 0.03) < 1e-9);
  assert.equal(paid.purchases, null); assert.equal(paid.payRate, null);
});

test('the ranking starts with the money and says when an app is too small to test', () => {
  const r = G.rank(apps, { today: T0 });
  assert.equal(r[0].app, 'Big'); assert.equal(r[0].step, 'store'); assert.equal(r[0].testable, true);
  assert.equal(r.find((x) => x.app === 'Small' && x.step === 'store').testable, false);
  assert.ok(!r.some((x) => x.app === 'Paid' && x.step === 'pay'));
});

test('prices, plans, limits, discounts and ads are refused, and unseen public changes wait', () => {
  for (const lever of ['price', 'plan', 'free-limit', 'discount', 'ad-spend']) assert.throws(() => G.propose({ app: 'Big', step: 'pay', lever, idea: 'x' }, apps, { today: T0 }), /owner's decision/);
  assert.throws(() => G.propose({ app: 'Big', step: 'pay', lever: 'plans-order', method: 'page-test', idea: 'x' }, apps, { today: T0 }), /pictures/);
  const t = G.propose({ app: 'PeerA', step: 'store', lever: 'store-text', idea: 'a new subtitle', original: 'the old subtitle' }, apps, { today: T0 });
  assert.match(G.blocked(t, { cfg: { growth: { enabled: false } }, today: T0 }), /off/);
  assert.match(G.blocked(t, { cfg: { growth: { enabled: true, hold: 'release wave' } }, today: T0 }), /release wave/);
  assert.match(G.blocked(t, { cfg: on, today: T0 }), /not seen/);
  assert.deepEqual(G.work(on, { today: T0 }).map((w) => w.do), ['show']);
  assert.throws(() => G.propose({ app: 'PeerA', step: 'store', lever: 'picture-order', idea: 'y' }, apps), /one change at a time/);
  G.seen(t.id); assert.equal(G.blocked(G.test(t.id), { cfg: on, today: T0 }), null);
  G.drop(t.id);
  const small = G.propose({ app: 'Small', step: 'store', lever: 'picture-order', idea: 'z' }, apps, { today: T0 });
  assert.match(G.blocked(small, { cfg: on, today: T0 }), /too few visitors/); G.drop(small.id);
});

test('a test runs from the day its version is live to a date fixed then, and a real gain is kept', () => {
  const t = G.propose({ app: 'Big', step: 'store', lever: 'picture-order', idea: 'the storage list first', original: 'the welcome screen first' }, apps, { today: T0 });
  assert.deepEqual(G.tick({ growth: { enabled: false } }, apps, { today: T0 }), []);
  G.tick(on, apps, { today: T0 }); assert.equal(G.test(t.id).state, 'ready');
  assert.equal(G.work(on, { today: T0 })[0].do, 'build');
  G.ride(t.id, '2.0'); G.tick(on, apps, { today: T0 }); assert.equal(G.test(t.id).state, 'ready', 'not live yet');
  putSnapshot('asc', 'Big', 'versions', { platforms: { IOS: [{ version: '2.0', state: 'READY_FOR_SALE' }] } });
  G.tick(on, apps, { today: T0 });
  const r = G.test(t.id); assert.equal(r.state, 'running'); assert.equal(r.started, G.addDays(T0, 2));
  const mid = G.addDays(r.started, 6);
  G.tick(on, apps, { today: mid }); assert.equal(G.test(t.id).state, 'running', 'a good first week is no verdict');
  G.tick(on, apps, { today: r.ends }); assert.equal(G.test(t.id).state, 'running', 'the last days are not complete yet');
  G.tick(on, apps, { today: G.addDays(r.ends, 3) });
  const done = G.test(t.id);
  assert.equal(done.state, 'kept', done.learned); assert.ok(done.result.controlled); assert.ok(Math.abs(done.result.lift - 1) < 0.15); assert.match(done.learned, /^Kept: \+/);
  assert.deepEqual(G.work(on, { today: mid }), []);
});

test('a price change voids the test, unhappy reviews stop it, and both ask for the original back', () => {
  const start = (app) => { const t = G.propose({ app, step: 'store', lever: 'picture-order', idea: 'n', original: 'o' }, apps, { today: T0 }); G.ride(t.id, '9'); return G.begin(t.id, { today: T0 }); };
  const a = start('PeerA'); price('PeerA', '2027-03-10', 1.99);
  G.tick(on, apps, { today: G.addDays(a.ends, 3) });
  assert.equal(G.test(a.id).state, 'void'); assert.match(G.test(a.id).learned, /price changed on 2027-03-10/);
  const b = start('PeerB');
  for (const i of [1, 2, 3]) exec(`INSERT INTO reviews (id, store, app, rating, created, fetched) VALUES (?, 'appstore', 'PeerB', 1, '2027-03-05T00:00:00Z', ?)`, `r${i}`, now());
  G.tick(on, apps, { today: '2027-03-06' });
  assert.equal(G.test(b.id).state, 'stopped');
  assert.deepEqual(G.work(on).filter((w) => w.do === 'put back').map((w) => w.change), ['o', 'o']);
  G.restored(a.id); assert.equal(G.work(on).filter((w) => w.do === 'put back').length, 1);
});

test("Apple's own page test: half the visitors, its result is typed in, and 90% is the bar", () => {
  exec(`DELETE FROM growth_tests`);
  const t = G.propose({ app: 'Big', step: 'store', lever: 'picture-order', method: 'page-test', idea: 'n' }, apps, { today: T0 });
  G.tick(on, apps, { today: T0 }); const r = G.begin(t.id, { today: T0 });
  G.tick(on, apps, { today: G.addDays(r.ends, 5) }); assert.equal(G.test(t.id).state, 'running');
  assert.ok(G.work(on, { today: r.ends }).some((w) => w.do === 'read'));
  assert.throws(() => G.record(t.id, { outcome: 'better', confidence: 71 }), /90%/);
  assert.equal(G.record(t.id, { outcome: 'better', lift: 18, confidence: 93 }).state, 'kept');
  assert.equal(G.work(on)[0].do, 'apply');
});

test('the report is private and names every app', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hopps-growth-out-'));
  const f = await G.writeReport({ ...on, reports: { dir } }, apps, { today: T0 });
  assert.equal(statSync(f).mode & 0o777, 0o600);
  const text = readFileSync(f, 'utf8'); for (const a of apps) assert.ok(text.includes(a.name)); assert.ok(!/NaN|undefined|Infinity/.test(text), text);
});
