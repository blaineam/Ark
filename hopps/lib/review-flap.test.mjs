// App Review alerts fire once per real transition. Reproduces a flap: App Store Connect can reuse
// one version record (renamed 3.2.0 → 3.2.1) across several submissions. The older ones keep
// reporting its IN_REVIEW state, the supersede rule marks them SUPERSEDED, and without the fix the
// next poll flips them back and alerts "is in review" every 15 minutes.
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-review-test-'));
const fixture = JSON.parse(readFileSync(new URL('./fixtures/asc-review-reused-version.json', import.meta.url), 'utf8'));
const APP = { name: 'MyApp', bundleId: 'com.example.myapp' };
const NEWEST = 'asc:aaaaaaaa-0000-4000-8000-000000000004';
const OLDER = ['asc:aaaaaaaa-0000-4000-8000-000000000001', 'asc:aaaaaaaa-0000-4000-8000-000000000002', 'asc:aaaaaaaa-0000-4000-8000-000000000003'];

let db, collector, review, notifier;
const sent = [];
before(async () => {
  db = await import('./db.mjs');
  db.open();
  notifier = await import('./notify.mjs');
  notifier._setSink((n) => sent.push(n));
  collector = await import('./collectors/review.mjs');
  review = await import('./review.mjs');
});
beforeEach(() => {
  sent.length = 0;
  db.exec('DELETE FROM review_cycles'); db.exec('DELETE FROM notifications'); db.exec('DELETE FROM insights');
  db.exec(`INSERT INTO kv (k, v) VALUES ('migration:review-siblings-v1', 'test') ON CONFLICT (k) DO NOTHING`);
});

// A fake App Store Connect API answering with the given reviewSubmissions response.
const fakeAsc = (resp) => ({ get: async (path) => (path.startsWith('/v1/apps?') ? { data: [{ id: 'app1' }] } : structuredClone(resp)) });
const withVersionState = (state) => ({ ...fixture, included: fixture.included.map((v) => ({ ...v, attributes: { ...v.attributes, appStoreState: state } })) });
const withNewestState = (subState, versionState) => ({
  data: fixture.data.map((s) => (`asc:${s.id}` === NEWEST ? { ...s, attributes: { ...s.attributes, state: subState } } : s)),
  included: withVersionState(versionState).included,
});
const poll = (resp) => collector.collect({ cfg: {}, apps: [APP], log: () => {}, asc: fakeAsc(resp) });
const row = (id) => db.get('SELECT * FROM review_cycles WHERE id = ?', id);
const titles = () => sent.map((n) => n.title);

test('a reused version record: older submissions are superseded once and never alert', async () => {
  for (let i = 0; i < 4; i++) await poll(fixture); // an hour of polls
  assert.deepEqual(titles(), ['MyApp (macOS) is in review'], 'one alert, for the newest submission only');
  for (const id of OLDER) assert.equal(row(id).state, 'SUPERSEDED');
  assert.equal(row(NEWEST).state, 'IN_REVIEW');
  assert.equal(row(NEWEST).outcome, 'pending');
  assert.equal(row(NEWEST).version, '3.2.1');
});

test('rows already flapping in the database stay put and stay quiet', async () => {
  const t = '2026-10-09T00:00:00.000Z';
  for (const id of OLDER) {
    const s = fixture.data.find((x) => `asc:${x.id}` === id);
    db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, first_seen, updated)
      VALUES (?, 'appstore', 'MyApp', 'MAC_OS', '3.2.0', '99999999-0000-4000-8000-000000000001', 'SUPERSEDED', 'canceled', ?, ?, ?)`, id, s.attributes.submittedDate, t, t);
  }
  db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, first_seen, notified_state, updated)
    VALUES (?, 'appstore', 'MyApp', 'MAC_OS', '3.2.1', '99999999-0000-4000-8000-000000000001', 'IN_REVIEW', 'pending', '2026-10-08T09:00:00.000Z', ?, 'in_review', ?)`, NEWEST, t, t);
  await poll(fixture);
  await poll(fixture);
  assert.deepEqual(sent, []);
  for (const id of OLDER) assert.equal(row(id).state, 'SUPERSEDED');
});

test('approval alerts once — API poll and both App Store Connect emails report it', async () => {
  await poll(fixture);
  await poll(withNewestState('COMPLETE', 'PENDING_DEVELOPER_RELEASE'));
  await poll(withNewestState('COMPLETE', 'PENDING_DEVELOPER_RELEASE'));
  const date = new Date().toISOString();
  await review.applyAppleEmail({ subject: 'The status of your (macOS) app, MyApp, is now "Pending Developer Release"', text: '', date }, [APP]);
  await review.applyAppleEmail({ subject: 'Review of your MyApp (macOS) submission is complete.', text: `Submission ID: ${NEWEST.slice(4)}`, date }, [APP]);
  assert.deepEqual(titles(), ['MyApp (macOS) is in review', 'MyApp (macOS) approved ✅']);
  // Released later: going live is its own alert, once.
  await poll(withNewestState('COMPLETE', 'READY_FOR_SALE'));
  await review.applyAppleEmail({ subject: 'The status of your (macOS) app, MyApp, is now "Ready for Distribution"', text: '', date }, [APP]);
  await poll(withNewestState('COMPLETE', 'READY_FOR_SALE'));
  assert.deepEqual(titles(), ['MyApp (macOS) is in review', 'MyApp (macOS) approved ✅', 'MyApp (macOS) is live ✅']);
  for (const id of OLDER) assert.equal(row(id).state, 'SUPERSEDED', 'older submissions never follow the approval');
});

test('email first, then the API poll: still one approval alert (auto-release → approved and live)', async () => {
  await poll(fixture);
  sent.length = 0;
  await review.applyAppleEmail({ subject: 'The status of your (macOS) app, MyApp, is now "Ready for Distribution"', text: '', date: new Date().toISOString() }, [APP]);
  await poll(withNewestState('COMPLETE', 'READY_FOR_SALE'));
  await poll(withNewestState('COMPLETE', 'READY_FOR_SALE'));
  assert.deepEqual(titles(), ['MyApp (macOS) approved and live ✅']);
});

test('a rejection alerts once; the resubmitted submission alerts in review again', async () => {
  await poll(fixture);
  sent.length = 0;
  const rejected = { data: fixture.data.map((s) => (`asc:${s.id}` === NEWEST ? { ...s, attributes: { ...s.attributes, state: 'UNRESOLVED_ISSUES' } } : s)), included: withVersionState('REJECTED').included };
  await poll(rejected);
  await poll(rejected);
  assert.deepEqual(titles(), ['MyApp (macOS) was rejected']);
  // Resubmitted: a new submission of the same version record.
  const resub = { data: [{ ...fixture.data[0], id: 'bbbbbbbb-0000-4000-8000-000000000001', attributes: { ...fixture.data[0].attributes, submittedDate: '2026-10-09T20:00:00.000Z', state: 'WAITING_FOR_REVIEW' } }, ...rejected.data], included: withVersionState('IN_REVIEW').included };
  await poll(resub);
  await poll(resub);
  assert.deepEqual(titles(), ['MyApp (macOS) was rejected', 'MyApp (macOS) is in review']);
  assert.equal(row(NEWEST).outcome, 'rejected', 'the rejected submission keeps its history');
});

test('the supersede rule never marks the current newest submission', () => {
  const ins = (id, at, state = 'IN_REVIEW', outcome = 'pending') => db.exec(`INSERT INTO review_cycles (id, store, app, platform, state, outcome, submitted_at, first_seen, updated)
    VALUES (?, 'play', 'X', 'ANDROID', ?, ?, ?, ?, ?)`, id, state, outcome, at, at, at);
  ins('play:old', '2026-10-04T22:23:26.1Z');
  ins('play:new', '2026-10-04T22:23:26.20Z'); // fewer/more fraction digits: compare as times, not text
  ins('play:pulled', '2026-10-05T00:00:00Z', 'SUPERSEDED', 'canceled'); // a superseded newer row
  collector.supersede();
  assert.equal(row('play:old').state, 'SUPERSEDED');
  assert.equal(row('play:new').state, 'IN_REVIEW');
  assert.equal(row('play:new').outcome, 'pending');
});

test('Microsoft Store: certification → passed → published alert once each; Play live once', () => {
  const t = new Date().toISOString();
  db.exec(`INSERT INTO review_cycles (id, store, app, platform, state, outcome, submitted_at, first_seen, updated) VALUES ('ms:1', 'msstore', 'MyApp', 'WINDOWS', 'Certification', 'pending', ?, ?, ?)`, t, t, t);
  db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, state, outcome, submitted_at, first_seen, updated) VALUES ('play:p:21', 'play', 'MyApp', 'ANDROID', '2.0.1', 'LIVE', 'approved', ?, ?, ?)`, t, t, t);
  for (const k of ['in_review', 'in_review', 'approved', 'approved', 'live', 'live']) review.alertCycle('ms:1', k);
  review.alertCycle('play:p:21', 'live'); review.alertCycle('play:p:21', 'live');
  assert.deepEqual(titles(), ['MyApp (Windows) is in review', 'MyApp (Windows) approved ✅', 'MyApp (Windows) is live ✅', 'MyApp (Android) approved and live ✅']);
});

test('one-time repair supersedes older siblings of a version record, keeping rejections and the newest', () => {
  db.exec(`DELETE FROM kv WHERE k = 'migration:review-siblings-v1'`);
  const ins = (id, at, outcome) => db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, version_id, state, outcome, submitted_at, first_seen, updated)
    VALUES (?, 'appstore', 'MyApp', 'TV_OS', '3.2.1', 'v-tv', 'READY_FOR_SALE', ?, ?, ?, ?)`, id, outcome, at, at, at);
  ins('asc:a', '2026-10-07T16:39:48.034Z', 'approved');
  ins('asc:b', '2026-10-07T17:44:15.762Z', 'rejected');
  ins('asc:c', '2026-10-07T20:06:38.314Z', 'approved');
  ins('asc:d', '2026-10-08T09:00:33.929Z', 'approved');
  assert.equal(collector.repairSiblings(), 2);
  assert.equal(collector.repairSiblings(), 0, 'runs once');
  assert.deepEqual(['asc:a', 'asc:b', 'asc:c', 'asc:d'].map((id) => row(id).state), ['SUPERSEDED', 'READY_FOR_SALE', 'SUPERSEDED', 'READY_FOR_SALE']);
});

test('platformLabel gives friendly names for every store platform', async () => {
  const { platformLabel } = await import('./review.mjs');
  const L = (platform, store = 'appstore') => platformLabel({ platform, store });
  assert.deepEqual([L('IOS'), L('MAC_OS'), L('TV_OS'), L('VISION_OS'), L('ANDROID', 'play'), L('WINDOWS', 'msstore'), L(null, 'play')], ['iOS', 'macOS', 'tvOS', 'visionOS', 'Android', 'Windows', 'Android']);
});
