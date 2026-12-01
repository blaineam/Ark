import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { targetsFor, cachedTargets, resolveOnly, parseOnly, organizerUrl, listablePath, normalizePlatform, platformLabel, sweep, formatTable, XCODE_BUNDLE_ID, NOT_IN_ORGANIZER } from './organizer-sweep.mjs';

const ROOT = '/cache/Products';
const cfg = { crashes: { organizerDir: ROOT } };
const folders = ['com.x.Alpha', 'com.x.Alpha (macOS)', 'com.x.Alpha (tvOS)', 'com.x.beta', 'com.x.Old', 'NavigationHistory.json'];
const list = (p) => (p === ROOT ? folders : []);
const listed = new Set(['Alpha', 'Gamma', 'Old']); // apps the appstore-public collector has a listing for
const apps = [
  { name: 'Alpha', bundleId: 'com.x.Alpha', archived: false },
  { name: 'Beta', bundleId: 'com.x.Beta', archived: false }, // cache folder, spelled differently; no listing snapshot
  { name: 'Gamma', bundleId: 'com.x.Gamma', archived: false }, // listed, no folder yet
  { name: 'Delta', bundleId: 'com.x.Delta', archived: false }, // not on the App Store: never a target
  { name: 'Old', bundleId: 'com.x.Old', archived: true },
  { name: 'Archived', bundleId: 'com.x.Placeholder', archived: false },
  { name: 'Web', archived: false },
];
const opts = { list, listed };

test('platform names normalize to the cache folder vocabulary and Organizer URL ids', () => {
  assert.equal(normalizePlatform('iOS'), 'ios');
  assert.equal(normalizePlatform('xros'), 'visionos');
  assert.equal(normalizePlatform(undefined), 'ios');
  assert.equal(platformLabel('macos'), 'macOS');
  assert.equal(organizerUrl({ bundleId: 'com.x.A', platform: 'macos' }), 'xcode://organizer/crashes/view?rootBundleId=com.x.A&platformId=macOS');
  assert.equal(listablePath(ROOT, { bundleId: 'com.x.A', platform: 'ios' }), join(ROOT, 'com.x.A/Crashes/ListablePoints.json'));
  assert.equal(listablePath(ROOT, { bundleId: 'com.x.A', platform: 'tvOS' }), join(ROOT, 'com.x.A (tvOS)/Crashes/ListablePoints.json'));
});

test('cachedTargets maps every Organizer folder back to bundle + platform', () => {
  const m = cachedTargets(ROOT, { list });
  assert.deepEqual(m.get('com.x.alpha').map((t) => t.platform).sort(), ['ios', 'macos', 'tvos']);
  assert.deepEqual(m.get('com.x.beta'), [{ bundleId: 'com.x.beta', platform: 'ios' }]);
});

test('targetsFor: App Store apps or cached bundles only, every cached platform, iOS default, extraTargets/skip', () => {
  const t = targetsFor(apps, cfg, opts);
  assert.deepEqual(t.map((x) => x.label), ['Alpha (iOS)', 'Alpha (macOS)', 'Alpha (tvOS)', 'Beta (iOS)', 'Gamma (iOS)']);
  assert.equal(t.find((x) => x.label === 'Beta (iOS)').bundleId, 'com.x.beta', 'uses the folder spelling for the URL');
  assert.ok(!t.some((x) => /Delta/.test(x.label)), 'an app with no listing and no cache folder is not a target');
  const t2 = targetsFor(apps, { crashes: { organizerDir: ROOT, sweep: { extraTargets: [{ bundleId: 'com.x.Gamma', platform: 'watchOS' }, { bundleId: 'com.y.Z', platform: 'ios', label: 'Zed' }], skip: [{ bundleId: 'COM.X.ALPHA', platform: 'tvos' }] } } }, opts);
  assert.deepEqual(t2.map((x) => x.label), ['Alpha (iOS)', 'Alpha (macOS)', 'Beta (iOS)', 'Gamma (iOS)', 'Gamma (watchOS)', 'Zed (iOS)']);
  assert.deepEqual(targetsFor([], cfg, opts), []);
  assert.deepEqual(targetsFor(apps, cfg, { list, listed: () => new Set() }).map((x) => x.label), ['Alpha (iOS)', 'Alpha (macOS)', 'Alpha (tvOS)', 'Beta (iOS)'], 'no database → cache folders only');
});

test('parseOnly / resolveOnly accept the CLI form and object form, bypassing the listing filter', () => {
  assert.deepEqual(parseOnly('com.x.Alpha:macOS, com.x.Beta'), [{ bundleId: 'com.x.Alpha', platform: 'macos' }, { bundleId: 'com.x.Beta', platform: 'ios' }]);
  assert.deepEqual(parseOnly([{ bundleId: 'a', platform: 'tvOS' }, { nope: 1 }]), [{ bundleId: 'a', platform: 'tvos' }]);
  const r = resolveOnly('com.x.Alpha:macos,com.x.Beta:ios,com.x.Delta,com.q.New:ios,com.x.Beta', apps, cfg, opts);
  assert.deepEqual(r.map((x) => x.label), ['Alpha (macOS)', 'Beta (iOS)', 'Delta (iOS)', 'com.q.New (iOS)']);
});

// A fake Mac: injected probes with a clock, a navigation history, and a cache whose mtimes move when Xcode
// is shown a URL it accepts (`accepts`) and decides to re-list (`relists`).
function fakeMac({ idle = 1000, screen = { console: true, locked: false }, access = true, modal = null, running = true, front = { name: 'Safari', bundleId: 'com.apple.Safari' }, mtimes = {}, accepts = () => true, relists = () => true } = {}) {
  const state = { now: 1_000_000_000_000, running, front, launched: 0, quit: 0, opened: [], activated: [], mtimes: { ...mtimes }, history: { urls: ['xcode://organizer/archives/view?rootBundleId=com.x.Alpha&platformId=iOS'], index: 0 } };
  const probes = {
    idleSeconds: () => idle, screen: () => screen, accessibility: () => access, modal: () => modal,
    frontApp: () => state.front, xcodePid: () => (state.running ? 123 : null),
    mtime: (p) => state.mtimes[p] ?? null, now: () => state.now,
    history: () => ({ urls: [...state.history.urls], index: state.history.index }),
    sleep: async (ms) => { state.now += ms; },
    launchXcode: async () => { state.launched++; state.running = true; return true; },
    openUrl: async (url) => {
      state.opened.push(url);
      const m = /rootBundleId=([^&]+)&platformId=(\w+)/.exec(url);
      const t = { bundleId: decodeURIComponent(m[1]), platform: m[2] };
      if (!accepts(t)) return true; // Organizer ignores bundles it does not know
      state.history.urls.push(url); state.history.index = state.history.urls.length - 1;
      const path = listablePath(ROOT, t);
      if (relists(t, state)) state.mtimes[path] = state.now + 1500; // the re-list lands 1.5s later
      return true;
    },
    quitXcode: async () => { state.quit++; state.running = false; return true; },
    activate: async (b) => { state.activated.push(b); return true; },
  };
  return { state, probes };
}
const logs = () => { const l = []; const log = (m) => l.push(m); log.lines = l; return log; };
const T = 1_000_000_000_000;

test('sweep defers while the user is active unless forced', async () => {
  const { probes, state } = fakeMac({ idle: 12 });
  const r = await sweep({ cfg, apps, probes, only: 'com.x.Alpha:ios' });
  assert.equal(r.ran, false);
  assert.match(r.reason, /user active \(idle 12s < 300s\)/);
  assert.equal(state.opened.length, 0);
  assert.equal((await sweep({ cfg, apps, probes, only: 'com.x.Alpha:ios', force: true })).ran, true);
  assert.equal((await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { idleSeconds: 10 } } }, apps, probes: fakeMac({ idle: 12 }).probes, only: 'com.x.Alpha:ios' })).ran, true);
});

test('sweep defers on a locked screen, a missing GUI session, a modal Xcode sheet, and no targets', async () => {
  assert.equal((await sweep({ cfg, apps, probes: fakeMac({ screen: { console: true, locked: true } }).probes, only: 'a' })).reason, 'screen locked');
  assert.equal((await sweep({ cfg, apps, probes: fakeMac({ screen: { console: false, locked: false } }).probes, only: 'a' })).reason, 'no GUI session');
  const busy = fakeMac({ modal: 'sheet on Organizer' });
  const r = await sweep({ cfg, apps, probes: busy.probes, only: 'a' });
  assert.equal(r.reason, 'Xcode busy: sheet on Organizer');
  assert.equal(busy.state.opened.length, 0);
  // Without Accessibility the modal probe is never consulted and the sweep proceeds.
  const blind = fakeMac({ modal: 'sheet on Organizer', access: false });
  const log = logs();
  assert.equal((await sweep({ cfg, apps, probes: blind.probes, only: 'a', log })).ran, true);
  assert.ok(log.lines.some((m) => /no Accessibility for .*node/.test(m)), log.lines.join('\n'));
  assert.equal((await sweep({ cfg, apps: [], probes: fakeMac().probes, list, listed })).reason, 'no targets');
});

test('sweep opens one URL per target, waits for the listing mtime to move, skips fresh ones, reports unknown bundles fast, never quits a running Xcode', async () => {
  const stale = { [listablePath(ROOT, { bundleId: 'com.x.Alpha', platform: 'ios' })]: T - 3_600_000 };
  const fresh = { [listablePath(ROOT, { bundleId: 'com.x.Alpha', platform: 'macos' })]: T - 60_000 };
  const { probes, state } = fakeMac({ mtimes: { ...stale, ...fresh }, accepts: (t) => t.bundleId !== 'com.x.Gamma' });
  const log = logs();
  const r = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { pollMs: 500, acceptSeconds: 4 } } }, apps, probes, log, timeoutMs: 5000, list, listed });
  assert.equal(r.ran, true);
  const by = Object.fromEntries(r.targets.map((t) => [t.label, t]));
  assert.equal(by['Alpha (iOS)'].refreshed, true);
  assert.equal(by['Alpha (iOS)'].before, new Date(T - 3_600_000).toISOString());
  assert.ok(by['Alpha (iOS)'].after > by['Alpha (iOS)'].before);
  assert.equal(by['Alpha (macOS)'].refreshed, false);
  assert.match(by['Alpha (macOS)'].skipped, /^fresh/);
  assert.equal(by['Alpha (tvOS)'].refreshed, true, 'a listing created from nothing counts');
  assert.equal(by['Alpha (tvOS)'].before, null);
  assert.equal(by['Beta (iOS)'].refreshed, true);
  assert.equal(by['Gamma (iOS)'].refreshed, false);
  assert.equal(by['Gamma (iOS)'].error, NOT_IN_ORGANIZER);
  assert.equal(state.opened.length, 4, 'fresh target not opened, unknown one not retried');
  assert.ok(state.opened.every((u) => u.startsWith('xcode://organizer/crashes/view?rootBundleId=')));
  assert.equal(state.launched, 0);
  assert.equal(state.quit, 0, 'Xcode that was already running is never quit');
  assert.deepEqual(r.xcode, { wasRunning: true, launched: false, quit: false });
  assert.equal(r.refreshed, 3);
  assert.ok(r.durationMs < 5000 + 3 * 2000, `the unknown bundle gave up after acceptSeconds, not timeoutMs (${r.durationMs}ms)`);
  assert.ok(log.lines.at(-1).startsWith('3/5 targets refreshed'), log.lines.at(-1));
});

test('a target Organizer accepted but did not re-list is retried once after the others, nudging away from its own view first', async () => {
  const path = listablePath(ROOT, { bundleId: 'com.x.Alpha', platform: 'ios' });
  let shown = 0;
  const a = fakeMac({ mtimes: { [path]: T - 3_600_000 }, relists: (t) => (t.bundleId === 'com.x.Alpha' && t.platform === 'iOS' ? ++shown > 1 : true) });
  const r = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { pollMs: 500 } } }, apps, probes: a.probes, timeoutMs: 3000, only: 'com.x.Alpha:ios,com.x.Beta:ios' });
  assert.equal(r.targets[0].refreshed, true);
  assert.equal(r.targets[0].error, undefined);
  assert.equal(r.targets[1].refreshed, true);
  // Alpha, Beta, then the retry: Organizer was showing Beta, so no nudge was needed.
  assert.equal(a.state.opened.length, 3);
  // Single target still stuck on its own view: the retry cannot nudge, and says so.
  let n = 0;
  const b = fakeMac({ mtimes: { [path]: T - 3_600_000 }, relists: () => (++n, false) });
  const r2 = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { pollMs: 500 } } }, apps, probes: b.probes, timeoutMs: 2000, only: 'com.x.Alpha:ios' });
  assert.equal(r2.targets[0].refreshed, false);
  assert.match(r2.targets[0].error, /^still no re-list within 2s/);
  assert.equal(r2.refreshed, 0);
});

test('a targeted `only` run ignores the freshness skip', async () => {
  const path = listablePath(ROOT, { bundleId: 'com.x.Alpha', platform: 'ios' });
  const { probes, state } = fakeMac({ mtimes: { [path]: T - 1000 } });
  const r = await sweep({ cfg, apps, probes, only: [{ bundleId: 'com.x.Alpha', platform: 'ios' }] });
  assert.equal(r.targets[0].refreshed, true);
  assert.equal(state.opened.length, 1);
});

test('sweep launches Xcode when needed, quits it afterwards (configurable) and restores the front app', async () => {
  const mk = () => fakeMac({ running: false, front: { name: 'Mail', bundleId: 'com.apple.mail' } });
  const a = mk();
  const origOpen = a.probes.openUrl;
  a.probes.openUrl = async (u) => { a.state.front = { name: 'Xcode', bundleId: XCODE_BUNDLE_ID }; return origOpen(u); }; // Xcode stole focus
  const r = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { launchSettleSeconds: 1 } } }, apps, probes: a.probes, only: 'com.x.Alpha' });
  assert.equal(r.ran, true);
  assert.deepEqual(r.xcode, { wasRunning: false, launched: true, quit: true });
  assert.equal(a.state.launched, 1);
  assert.deepEqual(a.state.activated, ['com.apple.mail']);
  const b = mk();
  const r2 = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { launchSettleSeconds: 1, quitXcodeIfLaunched: false } } }, apps, probes: b.probes, only: 'com.x.Alpha' });
  assert.deepEqual(r2.xcode, { wasRunning: false, launched: true, quit: false });
  assert.deepEqual(b.state.activated, [], 'front app untouched when Xcode did not take focus');
  // A freshly launched Xcode that shows a sheet (license, components) is reported, not dismissed, and left running.
  const c = fakeMac({ running: false, modal: 'sheet on Welcome to Xcode' });
  const r3 = await sweep({ cfg: { crashes: { organizerDir: ROOT, sweep: { launchSettleSeconds: 1 } } }, apps, probes: c.probes, only: 'com.x.Alpha' });
  assert.equal(r3.ran, false);
  assert.equal(r3.reason, 'Xcode busy: sheet on Welcome to Xcode');
  assert.equal(c.state.quit, 0);
  const d = fakeMac({ running: false });
  d.probes.launchXcode = async () => false;
  assert.equal((await sweep({ cfg, apps, probes: d.probes, only: 'com.x.Alpha' })).reason, 'Xcode launch failed');
});

test('formatTable renders a per-target table and the deferral reason', () => {
  const r = { ran: true, refreshed: 1, durationMs: 4200, xcode: { wasRunning: true }, targets: [
    { label: 'Alpha (iOS)', before: '2026-05-30T21:19:55.000Z', refreshed: true },
    { label: 'Beta (iOS)', before: null, refreshed: false, error: NOT_IN_ORGANIZER },
    { label: 'Alpha (macOS)', before: '2026-10-23T07:46:30.000Z', refreshed: false, skipped: 'fresh (listed 3m ago)' },
  ] };
  const out = formatTable(r);
  assert.match(out, /^target\s+listed before \(UTC\)\s+result\n-+/);
  assert.match(out, /Alpha \(iOS\)\s+2026-05-30 21:19\s+refreshed/);
  assert.match(out, /Beta \(iOS\)\s+never\s+not in Organizer/);
  assert.match(out, /1\/3 refreshed in 4s · Xcode was already running$/);
  assert.equal(formatTable({ ran: false, reason: 'screen locked' }), 'not run: screen locked');
});
