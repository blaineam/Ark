import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { channelOf, outputs, compareVersions } from '../channel.mjs';

const CLI = fileURLToPath(new URL('../channel.mjs', import.meta.url));
const run = (...args) => spawnSync('node', [CLI, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH } });

test('a plain version is for everyone', () => {
  for (const t of ['v1.0.2', 'refs/tags/v1.0.2', 'v0.1.0', 'v10.20.30']) assert.equal(channelOf(t).channel, 'production', t);
});

test('rc and beta are for testers only', () => {
  for (const t of ['v1.0.2-rc.1', 'refs/tags/v1.0.2-rc.12', 'v1.0.2-beta.3']) {
    const o = outputs(channelOf(t));
    assert.deepEqual([o.channel, o.production, o.prerelease, o.latest], ['testers', 'false', 'true', 'false'], t);
    assert.equal(o.core, '1.0.2');
  }
});

test('a branch or no ref releases nothing', () => {
  for (const r of ['refs/heads/main', 'refs/heads/v1.2.3', 'refs/pull/4/merge', '', undefined, null]) {
    const o = outputs(channelOf(r));
    assert.deepEqual([o.channel, o.production, o.release], ['none', 'false', 'false'], String(r));
  }
});

test('anything that is not exactly a release tag is refused, never guessed', () => {
  for (const t of ['v1.0', 'v1.0.2-rc', 'v1.0.2-rc1', 'v1.0.2rc.1', 'v1.0.2-RC.1', 'v1.0.2-rc.0', 'v1.0.2-rc.01', 'v1.0.2-alpha.1',
    'v1.0.2-rc.1.2', 'v1.0.2-rc.1-hotfix', 'v01.0.2', 'v1.0.2 ', 'v1.0.2\n', 'v1.0.2-finish.1', 'V1.0.2', '1.0.2', 'vv1.0.2', 'release-1', 'v1.0.2+rc.1', 'main']) {
    assert.throws(() => channelOf(t), /not a release tag/, JSON.stringify(t));
  }
});

test('several prefixes: the longest match wins, unknown ones are refused', () => {
  const o = { prefix: 'v,android-v,android-direct-v' };
  assert.equal(channelOf('android-direct-v1.2.3-rc.1', o).prefix, 'android-direct-v');
  assert.equal(channelOf('android-v1.2.3', o).version, '1.2.3');
  assert.throws(() => channelOf('ios-v1.2.3', o));
});

test('counted tags', () => {
  const o = { prefix: 'web-v', counter: true };
  assert.deepEqual([channelOf('web-v2.4.4-3', o).channel, channelOf('web-v2.4.4-3-rc.1', o).channel], ['production', 'testers']);
  assert.throws(() => channelOf('web-v2.4.4', o));
  assert.throws(() => channelOf('web-v2.4.4-3', { prefix: 'web-v' }));
});

test('stores see beta < rc < final < next', () => {
  const order = ['1.0.0-beta.1', '1.0.0-beta.10', '1.0.0-rc.1', '1.0.0-rc.2', '1.0.0-rc.10', '1.0.0', '1.0.1-rc.1', '1.0.1', '1.10.0'];
  assert.deepEqual([...order].reverse().sort(compareVersions), order);
});

test('command line: outputs, version check, requirement', () => {
  const out = execFileSync('node', [CLI, '--ref', 'refs/tags/v1.2.3-rc.4', '--version', '1.2.3'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.match(out, /^channel=testers$/m); assert.match(out, /^version=1\.2\.3-rc\.4$/m);
  assert.equal(run('--ref', 'refs/tags/v1.2.3', '--version', '1.2.4').status, 1);
  assert.equal(run('--ref', 'refs/heads/main', '--version', '1.2.4').status, 0);
  assert.equal(run('--ref', 'refs/tags/v1.2.3-rc.1', '--require', 'production').status, 1);
  assert.equal(run('--ref', 'refs/tags/v1.2.3', '--require', 'production').status, 0);
  assert.equal(run('--reff', 'x').status, 1);
});
