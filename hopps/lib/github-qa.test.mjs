// Test runs from GitHub on the QA cards, with made-up apps and runs. No network, no gh.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-gq-'));
process.env.SOREN_CONFIG_DIR = join(HOME, 'soren'); mkdirSync(process.env.SOREN_CONFIG_DIR);
const { open, get } = await import('./db.mjs'); open(':memory:');
const Q = await import('./collectors/github-qa.mjs'), R = await import('./collectors/github-runs.mjs'), S = await import('./collectors/soren.mjs');
const { movedOn, olderPasses } = await import('./same-code.mjs');

const NOW = Date.parse('2031-05-10T12:00:00Z'), ago = (h) => new Date(NOW - h * 3600_000).toISOString(), REPO = 'example/kite';
const run = (o = {}) => ({ id: 1, name: 'Tests', path: '.github/workflows/tests.yml', event: 'push', status: 'completed', conclusion: 'success', head_branch: 'main', head_sha: 'a'.repeat(40), run_attempt: 1, created_at: ago(2), run_started_at: ago(2), updated_at: ago(1), head_repository: { full_name: REPO }, ...o });
const job = (o = {}) => ({ id: 7, name: 'iPhone', status: 'completed', conclusion: 'success', labels: ['macos-26'], started_at: ago(2), completed_at: ago(1), steps: [], ...o });
const suite = (o = {}) => ({ name: 'unit', ok: true, ms: 10, summary: '12 tests, 0 failed', ...o });
const dir = join(HOME, 'Kite'); mkdirSync(dir); writeFileSync(join(dir, 'soren.config.mjs'), "export default { name: 'Kite', suites: { unit: {} } };");
const apps = [{ name: 'Kite', dir }], repoOf = async () => REPO, clock = () => NOW;

test('only finished test runs of the own code count: no pull request and no try-out; a stopped run counts for what it finished', () => {
  assert.ok(Q.counts(run(), REPO)); assert.ok(Q.counts(run({ path: '.github/workflows/full-run.yml', conclusion: 'failure' }), REPO)); assert.ok(Q.counts(run({ conclusion: 'cancelled' }), REPO));
  for (const o of [{ event: 'pull_request' }, { status: 'in_progress', conclusion: null }, { head_repository: { full_name: 'stranger/kite' } }, { path: '.github/workflows/release.yml' }, { head_branch: 'probe/one' }, { head_branch: 'tests/tmp-repeat' }, { head_branch: 'claude/idea' }]) assert.ok(!Q.counts(run(o), REPO), JSON.stringify(o));
  const named = ['apple.yml'], odd = run({ path: '.github/workflows/apple.yml', head_branch: 'ci/try-7' }); assert.ok(!Q.counts(odd, REPO)); assert.ok(Q.counts(odd, REPO, named)); assert.ok(!Q.counts({ ...odd, event: 'pull_request' }, REPO, named));
});

test('a suite split over several machines passes only when every part is there and passed', () => {
  const part = (i, o) => ({ suites: [suite({ shard: { index: i, of: 2 }, ...o })] });
  assert.equal(Q.fromFiles([part(1), part(2)])[0].ok, true);
  assert.match(Q.fromFiles([part(1), part(2)])[0].summary, /24 tests, 0 failed/);
  assert.equal(Q.fromFiles([part(1)])[0].ok, false);
  assert.equal(Q.fromFiles([part(1), part(2, { ok: false })])[0].ok, false);
  assert.deepEqual(Q.fromFiles([{ suites: [suite({ name: '../x' }), null] }, null]), [], 'odd names are dropped');
});

test('a run started for another branch counts for the commit it tested', () => {
  const c = (o, f) => Q.toRecord('Kite', run(o), [suite()], f).commit;
  assert.equal(c({}), 'a'.repeat(40)); assert.equal(c({ head_branch: 'qa-parallel' }, { commit: 'b'.repeat(40) }), 'b'.repeat(40));
  assert.equal(c({ head_branch: 'qa-parallel' }), null);
});

test('a run is taken once; without result files it counts by job, and only the newest run of a workflow speaks', async () => {
  const runs = [run({ id: 3, updated_at: ago(1) }), run({ id: 2, conclusion: 'failure', updated_at: ago(5) })];
  const api = async (p) => ({ status: 200, body: /\/artifacts/.test(p) ? { artifacts: [] } : /\/jobs/.test(p) ? { jobs: [job(), job({ name: 'Lint', conclusion: 'failure', steps: [{ name: 'run', conclusion: 'failure' }] })] } : { workflow_runs: runs } });
  const o = { cfg: {}, apps, api, repoOf, clock };
  assert.match(await Q.collect(o), /2 new runs/); assert.match(await Q.collect(o), /0 new runs/);
  const files = readdirSync(join(process.env.SOREN_CONFIG_DIR, 'runs/kite')); assert.equal(files.length, 2);
  const rec = JSON.parse(readFileSync(join(process.env.SOREN_CONFIG_DIR, 'latest/kite.json'), 'utf8'));
  assert.deepEqual(rec.suites.map((s) => [s.name, s.ok]), [['GitHub: iPhone', true], ['GitHub: Lint', false]]); assert.match(rec.suites[1].summary, /failed at "run"/);
  assert.match(await Q.collect({ ...o, cfg: { qa: { github: false } } }), /off/);
});

test('progress: waiting for a Mac, running, passed, failed and stopped, with the last finished run of each workflow', async () => {
  const live = run({ id: 9, status: 'in_progress', conclusion: null, created_at: ago(0.1) }), done = run({ id: 8 }), old = run({ id: 5, path: '.github/workflows/qa.yml', updated_at: ago(80) });
  const jobs = [job({ id: 1 }), job({ id: 2, name: 'iPad', status: 'queued', conclusion: null }), job({ id: 3, name: 'Watch', conclusion: 'failure' }), job({ id: 4, name: 'Mac', conclusion: 'cancelled' }), job({ id: 5, name: 'Skipped', conclusion: 'skipped' })];
  const x = R.shape(live, jobs, REPO);
  assert.equal(x.state, 'waiting', 'nothing runs at the moment'); assert.deepEqual(x.groups.map((g) => g.state), ['passed', 'waiting', 'failed', 'stopped']);
  assert.equal(x.url, 'https://github.com/example/kite/actions/runs/9');
  assert.equal(R.shape(live, [job({ status: 'in_progress', conclusion: null })], REPO).state, 'running');
  assert.equal(R.stateOf(run({ conclusion: 'cancelled' })), 'stopped');
  assert.deepEqual(R.pick([done, live, old, run({ id: 4, created_at: ago(9) })], REPO, NOW).map((r) => r.id), [9]);
  let asked = 0;
  const api = async (p) => { asked++; return { status: 200, body: /\/jobs/.test(p) ? { jobs } : { workflow_runs: [done] } }; };
  await R.collect({ cfg: {}, apps, api, repoOf, clock }); await R.collect({ cfg: {}, apps, api, repoOf, clock });
  assert.equal(asked, 3, 'the groups of a finished run are read once');
  const snap = () => JSON.parse(get("SELECT json FROM snapshots WHERE app = '_qa' AND key = 'github'").json).apps.Kite;
  assert.equal(snap().runs[0].id, 8);
  await R.collect({ cfg: {}, apps, api: async () => { throw new Error('offline'); }, repoOf, clock });
  assert.equal(snap().runs[0].id, 8, 'a failed reading keeps the last one');
});

test('a run that was stopped does not stay "running"', () => {
  const r = { host: 'Alexs-MacBook-Pro.local', pid: 4, startedAt: ago(1) }, alive = () => true, dead = () => false;
  assert.equal(S.stillRunning(r, 0, NOW, 'alexs.macbook.pro.lan', dead), false, 'the same Mac on another network');
  assert.equal(S.stillRunning(r, 0, NOW, 'alexs.macbook.pro.lan', alive), true);
  assert.equal(S.stillRunning({ ...r, host: 'a-vm' }, 0, NOW, 'mac', dead), true);
  assert.equal(S.stillRunning({ ...r, host: 'a-vm', startedAt: ago(3) }, 0, NOW, 'mac', dead), false);
  assert.equal(S.stillRunning({ ...r, host: 'a-vm', startedAt: ago(9), beat: true }, NOW - 60_000, NOW, 'mac', dead), true);
  assert.equal(S.stillRunning({ ...r, host: 'a-vm', beat: true }, NOW - 600_000, NOW, 'mac', dead), false);
});

test('a pass on older code is told apart; notes and tests do not make code older', async () => {
  const repo = mkdtempSync(join(tmpdir(), 'hopps-code-')), git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: when } }).trim();
  let when = '2031-01-01T00:00:00Z';
  const commit = (f) => { mkdirSync(join(repo, f, '..'), { recursive: true }); writeFileSync(join(repo, f), when); git('add', '.'); git('commit', '-qm', f); return git('rev-parse', 'HEAD'); };
  execFileSync('git', ['init', '-q', repo]);
  const a = commit('App/main.swift'); when = '2031-01-02T00:00:00Z'; const b = commit('App/other.swift'); when = '2031-01-03T00:00:00Z'; const c = commit('KiteTests/one.swift');
  const s = (name, commit, state = 'pass') => ({ name, commit, state, endedAt: ago(1) });
  // Failures: an older result once the code went on, or while other code waits for its run.
  const fail = (commit) => ({ name: 'ui', commit, state: 'fail', endedAt: ago(5) }), live = (commit, o = {}) => [{ commit, branch: 'final', startedAt: ago(1), ...o }];
  assert.deepEqual(await movedOn(repo, fail(c)), { older: false, waiting: false }, 'the newest code failed');
  assert.deepEqual(await movedOn(repo, fail(b)), { older: false, waiting: false }, 'only tests changed since');
  assert.deepEqual(await movedOn(repo, fail(a)), { older: true, waiting: false });
  assert.equal((await movedOn(repo, fail(c), live(c))).older, false, 'the same code run again');
  assert.deepEqual(await movedOn(repo, fail(c), live('f'.repeat(40))), { older: true, waiting: true });
  assert.equal((await movedOn(repo, fail(c), live('f'.repeat(40), { startedAt: ago(9) }))).older, false, 'a run from before the failure');
  assert.equal((await movedOn(repo, fail(c), live(c, { branch: 'qa-parallel' }))).older, true, 'a run that names no commit');
  git('checkout', '-q', '-b', 'dependabot/x'); commit('App/lib.swift'); git('checkout', '-q', '-'); assert.equal((await movedOn(repo, fail(c))).older, false, 'a tool\'s branch is not the app going on');
  assert.deepEqual(await olderPasses(repo, [s('unit', b), s('ui', c)]), { commit: c, older: [] }, 'only tests changed');
  assert.deepEqual(await olderPasses(repo, [s('unit', a), s('ui', c), s('mac', a, 'fail')]), { commit: c, older: ['unit'] });
  assert.deepEqual((await olderPasses(repo, [s('unit', 'f'.repeat(40)), s('ui', c)])).older, ['unit'], 'a commit nobody knows');
  assert.deepEqual((await olderPasses(repo, [s('unit', null), s('ui', c)])).older, []);
});
