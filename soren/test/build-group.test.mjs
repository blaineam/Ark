import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOnlyArgs, genericSimulator, groupBuildKey, reusableBuild, runOnlyArgs } from '../lib/runners.mjs';

const where = { projPath: '/a/App.xcodeproj', destination: 'generic/platform=iOS Simulator', dd: '/tmp/dd' };
const suite = (o) => ({ name: 'x', scheme: 'App', buildGroup: 'ios', ...o });
const key = (o, w = where) => groupBuildKey(suite(o), { root: '/a', env: {} }, w);

test('which tests run, and how, is left out of the shared build; build settings stay', () => {
  assert.deepEqual(buildOnlyArgs(['-only-testing:AppTests', '-skip-testing', 'AppUITests/Slow', '-parallel-testing-enabled', 'NO', '-retry-tests-on-failure', 'OTHER_FLAGS=-D X', '-testPlan', 'Full']),
    ['OTHER_FLAGS=-D X', '-testPlan', 'Full']);
});

test('building first and testing after splits the arguments without losing any', () => {
  const all = ['-only-testing:AppTests', 'OTHER_FLAGS=-D X', '-parallel-testing-enabled', 'NO', '-testPlan', 'Full'];
  assert.deepEqual(runOnlyArgs(all), ['-only-testing:AppTests', '-parallel-testing-enabled', 'NO', '-testPlan', 'Full']);
  assert.deepEqual(runOnlyArgs(), []);
  assert.equal(genericSimulator('platform=watchOS Simulator,id=1'), 'generic/platform=watchOS Simulator');
  assert.equal(genericSimulator('platform=macOS'), null);
});

test('iPhone unit, iPhone UI and iPad UI suites of one group ask for the same build', () => {
  const a = key({ name: 'unit', extraArgs: ['-only-testing:AppTests'] });
  assert.equal(a, key({ name: 'ui', extraArgs: ['-only-testing:AppUITests', '-parallel-testing-enabled', 'NO'] }));
});

test('anything that changes the build changes the key', () => {
  const a = key({});
  for (const o of [{ scheme: 'Other' }, { signing: { team: 'T' } }, { env: { DEVELOPER_DIR: '/x' } }, { coverage: false }, { buildGroup: 'tv' }, { extraArgs: ['SWIFT_VERSION=6'] }]) assert.notEqual(a, key(o));
  assert.notEqual(a, key({}, { ...where, destination: 'platform=macOS' }));
  assert.equal(key({ buildGroup: undefined }), null);
});

test('a build is reused only for the same sources, and only while its products exist', () => {
  const f = join(mkdtempSync(join(tmpdir(), 'soren-bg-')), 'App.xctestrun');
  const builds = new Map([['k', { suite: 'unit', xctestrun: f, state: 's1' }]]);
  assert.equal(reusableBuild('k', 's1', { builds }), null);
  writeFileSync(f, '');
  assert.equal(reusableBuild('k', 's1', { builds }).suite, 'unit');
  assert.equal(reusableBuild('k', 's2', { builds }), null);
  assert.equal(reusableBuild('k', null, { builds }), null);
  assert.equal(reusableBuild(null, 's1', { builds }), null);
});
