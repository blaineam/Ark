// App Store production crashes from Xcode Organizer's cache, against a synthetic .xccrashpoint
// (lib/fixtures/organizer) and a throwaway database.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-organizer-test-'));
const FX = fileURLToPath(new URL('./fixtures/organizer', import.meta.url));
const ID = 'asc-org:com.example.myapp:SyntheticPoint00000001';
let O, C, col, db;
before(async () => {
  db = await import('./db.mjs');
  db.open();
  O = await import('./organizer.mjs');
  C = await import('./crashes.mjs');
  col = await import('./collectors/organizer.mjs');
});
const appFor = (b) => ({ 'com.example.myapp': 'MyApp', 'com.example.viewer': 'Viewer' })[b.toLowerCase()] || null;

test('folder suffixes map to platforms', () => {
  assert.deepEqual(O.organizerFolder('com.example.myapp'), { bundleId: 'com.example.myapp', platform: 'ios' });
  assert.deepEqual(O.organizerFolder('com.example.Viewer (macOS)'), { bundleId: 'com.example.Viewer', platform: 'macos' });
  assert.deepEqual(O.organizerFolder('com.example.Viewer (tvOS)'), { bundleId: 'com.example.Viewer', platform: 'tvos' });
  assert.equal(O.organizerFolder('com.x.y (visionOS)').platform, 'visionos');
  // The point's own SDK wins over the folder (an iPad app crashing on a Mac sits in the iOS folder).
  assert.equal(O.sdkPlatform('com.apple.platform.macosx'), 'macos');
  assert.equal(O.sdkPlatform('com.apple.platform.iphoneos'), 'ios');
  assert.equal(O.sdkPlatform('com.apple.platform.appletvos'), 'tvos');
});

test('an .xccrashpoint parses into one crash row (both filters merged)', () => {
  const s = O.scanOrganizer(FX, appFor);
  assert.equal(s.rows.length, 1, 'one point, two filters, the same log in both → one row');
  assert.deepEqual(s.unmapped, ['com.unknown.app']);
  const r = s.rows[0];
  assert.equal(r.id, ID);
  assert.equal(r.store, 'appstore');
  assert.equal(r.platform, 'ios');
  assert.equal(r.app, 'MyApp');
  assert.equal(r.kind, 'crash');
  assert.match(r.exception, /^EXC_CRASH \(SIGABRT\) · SIGNAL 6 Abort trap: 6/);
  assert.equal(r.title, 'EXC_CRASH in mynet::socket::peer_map::peer_state::State::open_path', 'Rust hash dropped, runtime frames skipped');
  assert.match(r.top_frame, /^mynet::socket::peer_map::peer_state::State::open_path/);
  assert.equal(r.in_app, 1);
  assert.match(r.cause, /^Organizer: MyApp: _RNvNvNtCsEXAMPLE00000_5alloc5alloc18handle_alloc_error8rt_error \+ 12 \(alloc\.rs:551\)/);
  assert.deepEqual(r.versions, ['2.0.0 (10)', '2.0.0 (12)', '2.0.1 (20)', '2.0.3 (30)']);
  assert.equal(r.last_version, '2.0.3 (30)');
  assert.ok(r.os_versions.includes('iOS 26.5') && r.os_versions.includes('iOS 27.0'));
  assert.deepEqual(r.devices, ['iPhone0,0']);
  assert.equal(r.events, 7, 'the 365-day time series');
  assert.equal(r.users, 6, 'unique devices over 365 days');
  // The log is from 03-11 04:00Z; the daily series has one more event on 03-12.
  assert.equal(r.first_seen, '2026-03-11T00:00:00Z');
  assert.equal(r.last_seen, '2026-03-12T00:00:00Z');
  assert.equal(r.samples.length, 1);
  assert.equal(r.samples[0].version, '2.0.1 (20)');
  assert.equal(r.samples[0].beta, true);
  assert.doesNotMatch(r.samples[0].text, /Incident Identifier|[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}/);
  assert.equal(r.extra.lastRefresh, '2026-03-20T06:10:00Z', 'the newest lastRefresh across filters');
  assert.deepEqual(r.extra.beta, { testflight: 7, appStore: 0 });
  assert.equal(s.cache.MyApp.points, 1);
  assert.equal(s.cache.MyApp.refreshed, '2026-03-20T06:10:00Z');
  assert.ok(s.cache.Viewer.listed, 'an app with no points still has a listing date');
  assert.deepEqual(s.cache.Viewer.platforms, ['macos']);
});

test('log scrubbing: user paths and identifiers go, frames stay', () => {
  const t = O.scrubLog('Incident Identifier: 43D15D4E-5707-4FC2-8129-E796735CF381\nAnonymous UUID: X\nPath: /Users/someone/Applications/Foo.app/Contents/MacOS/Foo\n0   Foo  0x1 Foo.bar() + 4 (Foo.swift:12)\n');
  assert.doesNotMatch(t, /Incident|Anonymous|someone/);
  assert.match(t, /\/Users\/\[user\]\/Applications/);
  assert.match(t, /Foo\.bar\(\) \+ 4 \(Foo\.swift:12\)/);
  assert.equal(O.crashTime('2026-07-10 21:34:19.3027 -0700'), '2026-07-11T04:34:19.302Z');
  assert.equal(O.crashTime('2026-02-26_08-51-05.4068_+0100-0a67.crash'), '2026-02-26T07:51:05.406Z');
});

test('dedupe: re-importing the same cache writes nothing; a point is one row per bundle + id', () => {
  const { rows } = O.scanOrganizer(FX, appFor);
  const live = () => ({ version: '2.0.3', released: '2026-03-19T00:00:00Z' }); // the crash is still in the live version
  const a = col.importRows(rows, { listingFor: live });
  assert.equal(a.new, 1);
  const mu = db.get('SELECT mu FROM crashes WHERE id = ?', ID).mu;
  const b = col.importRows(O.scanOrganizer(FX, appFor).rows, { listingFor: live });
  assert.equal(b.new, 0);
  assert.equal(b.updated, 0);
  assert.equal(db.get('SELECT mu FROM crashes WHERE id = ?', ID).mu, mu, 'unchanged points never re-replicate');
  assert.equal(db.get(`SELECT count(*) n FROM crashes WHERE id LIKE 'asc-org:%'`).n, 1);
  assert.equal(C.getCrash(ID).status, 'new');
  // The same point id under another bundle (two apps can share one) is its own row.
  const other = { ...rows[0], id: 'asc-org:com.example.other:SyntheticPoint00000001', app: 'Other' };
  assert.equal(col.importRows([other]).new, 1);
});

test('old crashes from versions the store moved past are resolved, not new, and never auto-fixed', () => {
  const r = { ...O.scanOrganizer(FX, appFor).rows[0], id: 'asc-org:com.example.myapp:old', app: 'MyApp' };
  const listing = { version: '3.1.0', released: '2026-06-01T12:00:00Z' };
  assert.ok(O.supersededBy(r, listing));
  assert.equal(O.supersededBy(r, { version: '2.0.3', released: '2026-06-01T00:00:00Z' }), null, 'still in the live version');
  assert.equal(O.supersededBy(r, { version: '3.1.0', released: '2026-03-01T00:00:00Z' }), null, 'seen after the live release');
  const c = col.importRows([r], { listingFor: () => listing });
  assert.equal(c.new, 0);
  assert.equal(c.superseded, 1);
  const got = C.getCrash(r.id);
  assert.equal(got.status, 'fixed');
  assert.match(got.status_note, /^resolved \(older version\): last seen 2026-03-12 in 2\.0\.3 \(30\); 3\.1\.0 has been live since 2026-06-01/);
  assert.equal(got.fixed_version, '3.1.0');
  const verdict = { simple: true, confidence: 0.95, deterministic: true };
  assert.equal(C.autoFixDecision(got, verdict, { cfg: {}, todayCount: 0 }).ok, false);
  // More events in old versions: still resolved. The same point in the live version after its release: regressed.
  assert.equal(C.upsertCrash({ ...r, events: 9, last_seen: '2026-10-01T00:00:00Z' }), 'updated');
  assert.equal(C.getCrash(r.id).status, 'fixed');
  assert.equal(C.upsertCrash({ ...r, events: 10, versions: [...r.versions, '3.1.0 (500)'], last_version: '3.1.0 (500)', last_seen: '2026-10-02T00:00:00Z' }), 'regressed');
});

test('stale Organizer cache: a gentle insight once the newest refresh is over a week old, keyed by week', () => {
  const meta = { apps: { MyApp: { refreshed: '2026-07-21T06:10:00Z', points: 1 }, Viewer: { refreshed: '2026-08-02T19:00:00Z', points: 6 } } };
  const at = new Date('2026-10-06T12:00:00Z');
  const i = O.staleInsight(meta, { at });
  assert.equal(i.key, 'organizer-stale:2026-W41');
  assert.equal(i.severity, 'info');
  assert.match(i.title, /64 days old/);
  assert.match(i.detail, /sweeps Organizer every night/);
  assert.match(i.detail, /Sweep now/);
  assert.match(i.detail, /MyApp 77d, Viewer 64d/);
  assert.equal(O.staleInsight(meta, { at: new Date('2026-08-05T00:00:00Z') }), null, 'fresh within a week');
  assert.equal(O.staleInsight(null, { at }), null);
  assert.equal(O.staleInsight(meta, { at: new Date('2026-10-13T12:00:00Z') }).key, 'organizer-stale:2026-W42', 'a new week, a new nudge');
  assert.equal(O.isoWeek(new Date('2027-01-01T00:00:00Z')), '2026-W53');
});

test('bundle mapping: Rocket bundle ids (case-insensitive) plus crashes.organizerBundles; ignored apps skipped', () => {
  const f = col.bundleMap([{ name: 'MyApp', bundleId: 'com.example.myapp' }, { name: 'Old', bundleId: 'com.x.old', ignore: true }], { crashes: { organizerBundles: { 'com.x.mac': 'MyApp' } } });
  assert.equal(f('com.example.MYAPP'), 'MyApp');
  assert.equal(f('com.x.mac'), 'MyApp');
  assert.equal(f('com.x.old'), null);
});

test('prompts label Organizer crashes', () => {
  const r = O.scanOrganizer(FX, appFor).rows[0];
  assert.match(C.crashBlock(r), /^Store: App Store crash reports \(Xcode Organizer, symbolicated\)/);
  assert.match(C.fixContext(r), /reported by App Store crash reports \(Xcode Organizer\)/);
});
