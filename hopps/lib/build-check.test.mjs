// A build is judged by stored results on its own code, with made-up apps, commits and runs. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-bc-')), SOREN = process.env.SOREN_CONFIG_DIR = join(HOME, 'soren'); mkdirSync(SOREN);
const { open, get } = await import('./db.mjs'); open(':memory:');
const { check, pick } = await import('./build-check.mjs'), { differing } = await import('./same-code.mjs');
const Q = await import('./collectors/github-qa.mjs'), S = await import('./collectors/soren.mjs');
const { addAll, addBuild, addResult, readLog } = await import('../../soren/lib/record.mjs');

const repo = join(HOME, 'Kite'); mkdirSync(repo);
const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const commit = (files) => { for (const [f, t] of Object.entries(files)) { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), t); } git('add', '-A'); git('commit', '-qm', 'x'); return git('rev-parse', 'HEAD'); };
git('init', '-q');
const CONF = "export default { name: 'Kite', suites: { unit: {}, screens: {}, mac: {}, pictures: {} }, release: { requireGreen: ['unit', 'screens', 'mac'] } };";
const old = commit({ 'App/a.swift': '1', 'soren.config.mjs': CONF }), final = commit({ 'App/a.swift': '2' }), later = commit({ 'KiteUITests/t.swift': '1', 'Tools/checks/c.swift': '1' });
const project = { name: 'Kite', root: repo, suites: {} }, log = (n, t) => { const f = join(HOME, n); writeFileSync(f, t); return f; };
const res = (name, state, c, h = 1, o = {}) => ({ name, state, commit: c, endedAt: new Date(Date.parse('2031-05-10T12:00:00Z') - h * 3600_000).toISOString(), ...o });

test('same code: test files, and this app\'s own test tools, may differ; app files and unknown commits may not', async () => {
  assert.deepEqual(await differing(repo, final, later), ['Tools/checks/c.swift']); assert.deepEqual(await differing(repo, final, later, ['Tools/checks']), []);
  assert.deepEqual(await differing(repo, old, final), ['App/a.swift']); assert.equal(await differing(repo, final, 'f'.repeat(40)), null);
});

test('green only when every suite the release needs has a stored pass on the build\'s code; the rest is named', async () => {
  const on = { dir: repo, commit: final, required: ['unit', 'screens', 'mac'], tests: ['Tools/checks'], counts: { mac: ['GitHub: mac'] } }, go = (results) => check({ ...on, results });
  const all = [res('unit', 'pass', final, 5, { host: 'GitHub' }), res('screens', 'pass', later, 2, { host: 'vm-one' }), res('GitHub: mac', 'pass', final)];
  assert.equal((await go(all)).state, 'pass');
  const part = await go([all[0], res('screens', 'pass', old)]);
  assert.equal(part.state, 'missing'); assert.deepEqual(part.checks.map((c) => c.state), ['pass', 'missing', 'missing']);
  assert.deepEqual(part.checks[1].last.differs, { n: 1, files: ['App/a.swift'] }); assert.equal(part.checks[2].last, null);
  assert.equal((await go([...all, res('unit', 'fail', final, 0)])).state, 'fail', 'the newest result on this code speaks');
  assert.equal((await go([...all, res('unit', 'fail', old, 0)])).state, 'pass', 'a failure on other code says nothing about this one');
  assert.equal((await go([all[0], all[1], res('mac', 'pass', null)])).state, 'missing', 'a pass that names no commit proves nothing');
  const extra = await go([...all, res('pictures', 'fail', final)]); assert.equal(extra.state, 'pass'); assert.deepEqual(extra.also.map((x) => x.name), ['pictures']);
});

test('the build with the store is judged, a newer one is only mentioned, an unrecorded one is said', () => {
  const b = (version, build) => ({ version, build, commit: final }), v = (version, build, state) => ({ platform: 'IOS', version, build, state });
  assert.deepEqual(((p) => [p.build.build, p.at, p.next?.build])(pick([b('1.2', '10'), b('1.2', '9')], [v('1.2', '9', 'WAITING_FOR_REVIEW'), v('1.1', '4', 'READY_FOR_SALE')])), ['9', 'store', '10']);
  assert.equal(pick([b('1.2', '9')], [v('1.3', '12', 'IN_REVIEW')]).unknown.build, '12');
  assert.deepEqual(((p) => [p.build.build, p.at, p.unknown])(pick([b('1.2', '9')], [v('1.1', '4', 'READY_FOR_SALE')])), ['9', null, null]); assert.equal(pick([], []).build, null);
});

test('a log decides what it says: counts, failures, retries, and nothing when it holds no result', () => {
  const X = (n, s) => `Test Case '-[KiteTests.A ${n}]' ${s} (0.1 seconds).\n`;
  assert.deepEqual(readLog(`${X('a', 'passed')}${X('b', 'skipped')}** TEST SUCCEEDED **`), { passed: 1, failed: 0, skipped: 1, ok: true });
  assert.equal(readLog(`${X('a', 'failed')}${X('a', 'passed')}** TEST SUCCEEDED **`).ok, true, 'passed on the second try');
  assert.equal(readLog(`${X('a', 'passed')}${X('b', 'failed')}** TEST FAILED **`).ok, false); assert.equal(readLog(`${X('a', 'passed')}** TEST FAILED **`).ok, false, 'it broke off');
  assert.equal(readLog('✔ Test run with 12 tests in 3 suites passed after 1 seconds.').passed, 12); assert.equal(readLog('✘ Test run with 12 tests in 3 suites failed after 1 seconds with 2 issues.').ok, false);
  assert.deepEqual(readLog('test result: ok. 9 passed; 0 failed; 2 ignored;\ntest result: ok. 1 passed; 0 failed; 0 ignored;'), { passed: 10, failed: 0, skipped: 2, ok: true });
  assert.equal(readLog('test result: FAILED. 9 passed; 1 failed; 0 ignored;').ok, false);
  const many = '== Kite-iphone exit=65 passed/failed/skipped 31/1/0\n== Kite-iphone exit=0 passed/failed/skipped 32/0/1\n== Kite-ipad exit=0 passed/failed/skipped 32/0/0\nmac exit=1 commit=abcdef1234\n';
  assert.deepEqual(readLog(many, { line: 'Kite-iphone' }), { passed: 32, failed: 0, skipped: 1, ok: true }); assert.equal(readLog(many, { line: 'mac' }).ok, false); assert.equal(readLog(many, { line: 'Kite' }), null);
  assert.equal(readLog('** BUILD SUCCEEDED **'), null, 'building is not testing'); assert.equal(readLog('** BUILD SUCCEEDED **', { build: true }).ok, true); assert.equal(readLog(''), null); assert.equal(readLog('all tests passed, trust me'), null);
  assert.equal(readLog('Executed 0 tests, with 0 failures (0 unexpected)\n** TEST SUCCEEDED **').ok, false, 'no test ran');
});

test('soren add refuses what the log does not show, keeps a failure as a failure, and adds a log once', () => {
  const good = log('good.log', "Test Case '-[T a]' passed (1 seconds).\n** TEST SUCCEEDED **"), o = { suite: 'unit', commit: final, log: good, host: 'vm-one' }, dir = mkdtempSync(join(tmpdir(), 'soren-add-'));
  assert.throws(() => addResult(project, { ...o, expect: '35/0/0' }, { dir }), /says 1\/0\/0, not 35/); assert.throws(() => addResult(project, { ...o, commit: undefined }, { dir }), /which commit/); assert.throws(() => addResult(project, { ...o, log: join(HOME, 'none.log') }, { dir }), /no log/);
  assert.throws(() => addResult(project, { suite: 'mac', commit: final, line: 'mac', log: log('s.txt', 'mac exit=0 commit=abcdef1234') }, { dir }), /says it tested/);
  assert.deepEqual(((r) => [r.ok, r.seen, r.summary])(addResult(project, o, { dir })), [true, false, '1 tests, 0 failed (in vm-one)']); assert.equal(addResult(project, o, { dir }).seen, true);
  assert.equal(addResult(project, { ...o, log: log('bad.log', "Test Case '-[T a]' failed (1 seconds).\n** TEST FAILED **") }, { dir }).ok, false);
});

test('from the logs and GitHub to the card, also for a run that was stopped after some jobs had passed', async () => {
  const at = Date.now(), iso = (h) => new Date(at - h * 3600_000).toISOString();
  const run = { id: 5, name: 'full', path: '.github/workflows/full.yml', event: 'push', status: 'completed', conclusion: 'cancelled', head_branch: 'final', head_sha: final, run_attempt: 1, created_at: iso(4), run_started_at: iso(4), updated_at: iso(1), head_repository: { full_name: 'example/kite' } };
  const job = (name, conclusion) => ({ name, conclusion, started_at: iso(4), completed_at: iso(3), steps: [] });
  const api = async (p) => ({ status: 200, body: /artifacts/.test(p) ? { artifacts: [{ name: 'soren-results-unit', created_at: iso(3) }] } : /jobs/.test(p) ? { jobs: [job('app / unit', 'success'), job('mac', 'success'), job('screens', 'cancelled')] } : { workflow_runs: [run] } });
  const apps = [{ name: 'Kite', dir: repo, repoDir: repo }], stores = () => ({ kite: { versions: [{ platform: 'IOS', version: '1.2', build: '9', state: 'WAITING_FOR_REVIEW' }] } });
  await Q.collect({ cfg: {}, apps, api, repoOf: async () => 'example/kite', fetchFiles: async () => [{ at: iso(3), suites: [{ name: 'unit', ok: true, ms: 5, summary: '12 tests, 0 failed' }, { name: 'pictures', ok: false, summary: 'killed' }] }] });
  const list = log('wave.json', JSON.stringify({ builds: [{ app: 'Kite', version: '1.2', build: '9', commit: final, tests: ['Tools/checks/'], counts: { mac: ['GitHub: mac'] } }], results: [{ app: 'Kite', suite: 'screens', commit: later, host: 'vm-one', log: join(HOME, 'e2e*.txt'), line: 'Kite-ipad', expect: '32/0/0' }, { app: 'Kite', suite: 'mac', commit: final, log: '/nowhere.log' }] }));
  const card = async () => { await S.collect({ cfg: {}, apps, stores }); return JSON.parse(get("SELECT json FROM snapshots WHERE source = 'soren' AND key = 'status'").json).projects[0]; }, find = async () => project;
  addBuild(project, { version: '1.2', build: '9', commit: final, tests: ['Tools/checks/'], counts: { mac: ['GitHub: mac'] } });
  const before = await card(); assert.equal(before.state, 'missing'); assert.deepEqual(before.build.checks.map((c) => [c.name, c.state]), [['unit', 'pass'], ['screens', 'missing'], ['mac', 'pass']]);
  log('e2e.txt', '== Kite-ipad exit=0 passed/failed/skipped 32/0/0\n');
  const said = []; assert.deepEqual(await addAll(list, { find, say: (m) => said.push(m) }), { added: 2, left: 1 }); assert.match(said.join('\n'), /mac: NOT added, no log/);
  const after = await card(); assert.equal(after.state, 'pass'); assert.equal(after.build.at, 'store'); assert.equal(after.build.checks[1].host, 'vm-one'); assert.ok(!after.suites.some((x) => x.name === 'pictures' && x.state !== 'notrun'), 'a suite the stop cut off says nothing');
});
