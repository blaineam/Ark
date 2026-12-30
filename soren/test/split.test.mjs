import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseShard, shares, sharded } from '../lib/split.mjs';

const pieces = { 'a,b': 6, c: 12, d: 3, e: 9, f: 1 };

test('every piece is in exactly one share, whatever the number of machines', () => {
  for (const of of [1, 2, 3, 5, 9]) {
    const all = shares(pieces, of).flatMap((s) => s.names);
    assert.deepEqual([...all].sort(), Object.keys(pieces).sort());
  }
});
test('shares are about the same length and keep the order of the config', () => {
  const [x, y] = shares(pieces, 2);
  assert.ok(Math.abs(x.minutes - y.minutes) <= 3, `${x.minutes} / ${y.minutes}`);
  for (const s of [x, y]) assert.deepEqual(s.names, Object.keys(pieces).filter((n) => s.names.includes(n)));
});
test('a bad share is refused, not read as "everything"', () => {
  for (const bad of ['0/2', '3/2', '2', 'x/y', '1/0']) assert.throws(() => parseShard(bad));
  assert.equal(parseShard(undefined), null);
});
test('a suite without pieces runs whole once; one with too few pieces leaves a machine idle instead of repeating them', () => {
  const plain = { name: 'p', type: 'cmd' };
  assert.equal(sharded(plain, { index: 1, of: 3 }).suite, plain);
  assert.match(sharded(plain, { index: 2, of: 3 }).skip, /share 1 of 3/);
  const two = { name: 's', type: 'cmd', split: { env: 'X', pieces: { a: 1, b: 1 } } };
  assert.equal(sharded(two, { index: 3, of: 3 }).empty, true);
});
test('what every share needs is in every share, once', () => {
  const s = { name: 's', type: 'cmd', split: { env: 'X', always: 'a', pieces: { 'a,b': 2, c: 2 } } };
  assert.deepEqual([1, 2].map((index) => sharded(s, { index, of: 2 }).suite.env.X), ['a,b', 'a,c']);
});
test('arguments for a test runner', () => {
  const ui = { name: 'ui', type: 'xcodebuild-test', extraArgs: ['-quiet'], split: { arg: '-only-testing:', pieces: { 'UI/A,UI/B': 2, 'UI/C': 2 } } };
  assert.deepEqual(sharded(ui, { index: 1, of: 2 }).suite.extraArgs, ['-quiet', '-only-testing:UI/A', '-only-testing:UI/B']);
});
test('the shares of a run through the command line add up to the whole', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soren-split-'));
  try {
    writeFileSync(join(dir, 'soren.config.mjs'), `export default { name: 'S', suites: { s: { type: 'cmd', cmd: 'node', args: ['-e', 'console.log("ran:" + (process.env.STEPS || "all"))'],
      split: { env: 'STEPS', pieces: ${JSON.stringify(pieces)} } } } };`);
    const run = (...a) => {
      const json = join(dir, 'out.json');
      const r = spawnSync(process.execPath, [fileURLToPath(new URL('../soren.mjs', import.meta.url)), 'ci', dir, ...a], { cwd: dir, encoding: 'utf8',
        env: { ...process.env, SOREN_CONFIG_DIR: join(dir, 'cfg'), SOREN_JSON: json, SOREN_JUNIT: join(dir, 'j.xml'), GITHUB_STEP_SUMMARY: '' } });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      return { ran: /ran:(\S+)/.exec(r.stdout)[1], suite: JSON.parse(readFileSync(json, 'utf8')).suites[0] };
    };
    assert.equal(run().ran, 'all');
    const parts = [run('--shard', '1/2'), run('--shard', '2/2')];
    assert.deepEqual(parts.flatMap((p) => p.ran.split(',')).sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
    assert.deepEqual(parts.map((p) => [p.suite.shard.index, p.suite.shard.of]), [[1, 2], [2, 2]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
