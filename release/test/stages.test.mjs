import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { main, verdict, waitForStages } from '../stages.mjs';

const stages = {
  lint: [{ workflow: 'ci.yml', jobs: 'lint*', always: true }], build: [{ workflow: 'ci.yml', jobs: 'build*', always: true }], unit: [{ workflow: 'ci.yml', jobs: 'unit*', always: true }],
  qa: [{ workflow: 'qa.yml', jobs: 'qa*' }], e2e: [{ workflow: 'qa.yml', jobs: 'e2e*' }], 'cross-device': [{ workflow: 'qa.yml', jobs: 'cross-device*' }],
};
const job = (name, conclusion = 'success') => ({ name, status: conclusion ? 'completed' : 'in_progress', conclusion });
let n = 0;
const run = (path, title, jobs, conclusion = 'success') => ({ id: ++n, run_number: n, run_attempt: 1, path: `.github/workflows/${path}`, display_title: title, status: jobs.some((j) => !j.conclusion) ? 'in_progress' : 'completed', conclusion, jobs, html_url: `https://run/${n}` });
const ci = () => run('ci.yml', 'Some commit', [job('lint'), job('build / mac'), job('build / linux'), job('unit')]);
const QA = ['qa / iphone', 'qa / mac', 'e2e', 'cross-device / 1'];
const qa = (title = 'Full run v1.2.3', change = {}) => run('qa.yml', title, QA.map((j) => job(j, j in change ? change[j] : 'success')));

/** Plays one release: `history` are the runs GitHub shows at each look; a started workflow adds what `onStart` returns. */
async function release(history, { onStart, stages: s = stages, ...o } = {}) {
  const started = []; let look = 0, extra = [];
  const result = await waitForStages({ stages: s, minutes: 5, ...o, sleep: async () => { look++; },
    runsOf: async () => [...history[Math.min(look, history.length - 1)], ...extra], start: async (w, inputs) => { started.push([w, inputs]); extra.push(...(onStart?.(w) ?? [])); } })
    .then((r) => ({ released: true, ...r }), (e) => ({ released: false, why: e.message }));
  return { ...result, started };
}

test('every stage passed in full: it goes out', async () => {
  assert.deepEqual(await release([[ci(), qa()]]), { released: true, passed: ['lint', 'build', 'unit', 'qa', 'e2e', 'cross-device'], absent: [], inside: [], started: [] });
});

test('one stage failed, was cancelled, timed out or skipped: nothing goes out', async () => {
  for (const stage of QA) for (const c of ['failure', 'cancelled', 'timed_out', 'action_required', 'skipped']) {
    const r = await release([[ci(), qa(undefined, { [stage]: c })]]);
    assert.equal(r.released, false, `${stage} ${c}`); assert.match(r.why, /^Not released: /);
  }
  assert.equal((await release([[run('ci.yml', 'x', [job('lint', 'failure'), job('build'), job('unit')]), qa()]])).released, false);
});

test('a partial run never counts, even when it is green', async () => {
  const r = await release([[ci(), qa('Changed parts main')]]);
  assert.equal(r.released, false); assert.deepEqual(r.started, [['qa.yml', { scope: 'full' }]]); assert.match(r.why, /still waiting for qa, e2e, cross-device/);
  for (const t of ['main', 'Merge a full run fix', '']) assert.equal((await release([[ci(), qa(t)]])).released, false, t);
});

test('no full run yet: it is started once, in full, and waited for', async () => {
  const going = qa(undefined, { e2e: null }), done = { ...qa(), id: going.id };
  assert.deepEqual((({ released, started }) => ({ released, started }))(await release([[ci(), qa('Changed parts x')]], { onStart: () => [done] })), { released: true, started: [['qa.yml', { scope: 'full' }]] });
  assert.equal((await release([[ci(), going], [ci(), going], [ci(), done]])).released, true);
  assert.equal((await release([[]], { onStart: (w) => (w === 'ci.yml' ? [ci()] : [qa(undefined, { 'qa / mac': 'failure' })]) })).released, false);
});

test('a rerun that passes replaces the one that failed; a newer failure replaces a pass', async () => {
  const bad = qa(undefined, { e2e: 'failure' }), good = qa();
  assert.equal((await release([[ci(), good, bad]])).released, true);
  const worse = qa(undefined, { e2e: 'failure' });
  assert.equal((await release([[ci(), good, worse]])).released, false);
  assert.equal(verdict({ workflow: 'qa.yml', jobs: 'e2e*' }, [{ ...bad, run_attempt: 1 }, { ...good, run_number: bad.run_number, run_attempt: 2 }]).state, 'pass');
});

test('a stage that does not exist yet is said out loud, and a forgotten one stops the release', async () => {
  const r = await release([[ci(), qa()]], { stages: { ...stages, 'cross-device': 'one device only' } });
  assert.deepEqual([r.released, r.absent], [true, [{ stage: 'cross-device', why: 'one device only' }]]);
  const { e2e, ...rest } = stages;
  assert.match((await release([[ci(), qa()]], { stages: rest })).why, /says nothing about e2e/);
  assert.match((await release([[]], { stages: { ...stages, e2ee: [] } })).why, /unknown stage e2ee/);
  assert.match((await release([[]], { stages: null })).why, /no "stages"/);
  assert.match((await release([[ci(), run('qa.yml', 'Full run', [job('qa / mac'), job('e2e')])]])).why, /no job like "cross-device\*" ran/);
});

test('a stage inside the release run is left to that run', async () => {
  const r = await release([[ci()]], { stages: { ...stages, qa: [{ inside: 'release/build' }], e2e: [{ inside: 'release/build' }], 'cross-device': 'none' } });
  assert.deepEqual([r.released, r.passed, r.inside], [true, ['lint', 'build', 'unit'], ['qa', 'e2e']]);
});

test('several pipelines of one tag start the missing run once', async () => {
  const second = await release([[ci()]], { place: () => 1, minutes: 1 });
  assert.deepEqual(second.started, []);
  assert.deepEqual((await release([[ci()]], { place: () => 1, minutes: 3 })).started, [['qa.yml', { scope: 'full' }]]);
});

test('against GitHub\'s own answers: the tagged commit, all pages, full scope at the tag', async () => {
  const calls = []; let begun = false;
  const jobs = [...Array.from({ length: 100 }, (_, i) => job(`qa / ${i}`)), job('e2e'), job('cross-device')];
  const answer = (url, init) => {
    calls.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`.trim());
    if (url.endsWith('/commits/tags%2Fv1.2.3-rc.1')) return { sha: 'abc' };
    if (url.includes('/contents/')) return { content: Buffer.from(JSON.stringify({ stages })).toString('base64') };
    if (url.includes('/dispatches')) { begun = true; return null; }
    if (url.includes('/runs?')) return { workflow_runs: [{ ...ci(), id: 1 }, { ...qa('Full run v1.2.3-rc.1'), id: 5, path: '.github/workflows/release.yml', head_branch: 'v1.2.3-rc.1', status: 'in_progress' }, ...(begun ? [{ ...qa(), id: 2 }] : [])] };
    if (url.includes('/runs/1/')) return { jobs: ci().jobs };
    return { jobs: jobs.slice(url.includes('page=2') ? 100 : 0, url.includes('page=2') ? 200 : 100) };
  };
  const fetch = async (url, init) => { const b = answer(url, init); return { ok: true, status: b ? 200 : 204, json: async () => b, text: async () => '' }; };
  const env = { GITHUB_REPOSITORY: 'o/r', GITHUB_SHA: 'main-commit', GITHUB_TOKEN: 't', GITHUB_RUN_ID: '5', TAG: 'v1.2.3-rc.1', PREFIX: 'v' };
  await main(env, fetch, async () => {});
  assert.ok(calls.some((c) => c.includes('/contents/.release.json?ref=abc')) && calls.some((c) => c.includes('head_sha=abc')));
  assert.deepEqual(calls.filter((c) => c.startsWith('POST')), ['POST https://api.github.com/repos/o/r/actions/workflows/qa.yml/dispatches {"ref":"refs/tags/v1.2.3-rc.1","inputs":{"scope":"full"}}']);
});

test('the gate is part of the shared rule, on by default, for tags only', () => {
  const y = readFileSync(new URL('../action.yml', import.meta.url), 'utf8');
  assert.match(y, /stages:[\s\S]*?default: 'true'/);
  assert.match(y, /if: steps\.c\.outputs\.release == 'true' && inputs\.stages == 'true'/);
});
