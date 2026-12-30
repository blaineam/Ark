import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOwnRun, pull, toRecord } from '../lib/pull.mjs';

const defs = { unit: { type: 'xcodebuild-test', description: 'units' }, ui: { type: 'xcodebuild-test' } };
const run = { id: 7, event: 'push', head_sha: 'a'.repeat(40), head_repository: { full_name: 'me/App' }, created_at: '2026-01-01T10:00:00Z', updated_at: '2026-01-01T11:00:00Z' };
const file = (...suites) => ({ project: 'App', xcode: '27.0 27A1', suites });

test('only runs of the repository\'s own code count, never a pull request', () => {
  assert.ok(isOwnRun(run, 'me/App'));
  assert.ok(!isOwnRun({ ...run, event: 'pull_request' }, 'me/App'));
  assert.ok(!isOwnRun({ ...run, head_repository: { full_name: 'stranger/App' } }, 'me/App'));
  assert.ok(!isOwnRun({ ...run, head_repository: null }, 'me/App'));
});

test('jobs join into one record, with unknown suites and fields dropped', () => {
  const r = toRecord({ project: 'App', defs, run, files: [file({ name: 'unit', ok: true, ms: 5, summary: '3 tests, 0 failed', evil: 1 }, { name: 'constructor', ok: false }), file({ name: 'ui', ok: false, summary: '2 tests, 1 failed', tail: 'x'.repeat(9000) })] });
  assert.equal(r.ok, false);
  assert.deepEqual(r.suites.map((s) => s.name), ['unit', 'ui']);
  assert.equal(r.suites[0].evil, undefined);
  assert.equal(r.suites[0].summary, '3 tests, 0 failed (on GitHub)');
  assert.equal(r.suites[1].tail.length, 2000);
  assert.equal(toRecord({ project: 'App', defs, run, files: [file({ name: 'nope', ok: true })] }), null);
});

test('a split suite passes only when every part passed and none is missing', () => {
  const part = (index, ok = true) => file({ name: 'ui', ok, ms: 10, summary: `4 tests, ${ok ? 0 : 1} failed`, shard: { index, of: 3 } });
  const one = (files) => toRecord({ project: 'App', defs, run, files }).suites[0];
  assert.deepEqual([one([part(1), part(2), part(3)]).ok, one([part(1), part(2), part(3)]).summary], [true, '12 tests, 0 failed (on GitHub)']);
  assert.equal(one([part(1), part(3)]).ok, false);
  assert.match(one([part(1), part(3)]).summary, /1 of 3 parts/);
  assert.equal(one([part(1), part(2, false), part(3)]).ok, false);
});

test('a download that fails is tried again later and never prints its signed address', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soren-pull-test-'));
  const said = [];
  const fake = (args) => { if (args[0] === 'api') return JSON.stringify({ workflow_runs: [run] }); throw new Error('Get "https://store.example/x?sig=SECRET": timeout'); };
  const project = { name: 'App', suites: defs, github: { repo: 'me/App' } };
  for (let i = 0; i < 2; i++) assert.deepEqual(pull(project, { run: fake, dir, log: (m) => said.push(m) }), { imported: 0, failed: 1 });
  assert.equal(said.length, 2);
  assert.ok(!said.join().includes('SECRET'));
});

test('pull writes the run once and keeps the newest as latest', () => {
  const dir = mkdtempSync(join(tmpdir(), 'soren-pull-test-'));
  const calls = [];
  const fake = (args) => {
    calls.push(args[0]);
    if (args[0] === 'api') return JSON.stringify({ workflow_runs: [run, { ...run, id: 8, event: 'pull_request' }] });
    const to = join(args[args.indexOf('-D') + 1], 'soren-results-unit');
    mkdirSync(to); writeFileSync(join(to, 'soren-results.json'), JSON.stringify(file({ name: 'unit', ok: true, summary: 'ok' })));
    return '';
  };
  const project = { name: 'My App', suites: defs, github: { repo: 'me/App' } };
  assert.equal(pull(project, { run: fake, dir }).imported, 1);
  assert.equal(pull(project, { run: fake, dir }).imported, 0);
  assert.deepEqual(calls, ['api', 'run', 'api']);
  assert.equal(readdirSync(join(dir, 'runs', 'my-app')).length, 1);
  assert.equal(JSON.parse(readFileSync(join(dir, 'latest', 'my-app.json'), 'utf8')).kind, 'github');
  assert.throws(() => pull({ ...project, github: { repo: '--bad' } }, { run: fake, dir }));
  assert.equal(pull({ ...project, github: null }, { run: fake, dir }).imported, 0);
});
