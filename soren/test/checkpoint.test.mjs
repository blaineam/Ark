import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SOREN = join(dirname(fileURLToPath(import.meta.url)), '..', 'soren.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// A project with three suites that log every time they run. `slow` hangs while `hang` exists; `last` fails while `red` does.
function makeProject() {
  const dir = mkdtempSync(join(tmpdir(), 'soren-cp-'));
  const app = join(dir, 'Apps', 'Demo'), state = join(dir, 'state'), conf = join(dir, 'conf');
  for (const d of [app, state, conf]) mkdirSync(d, { recursive: true });
  writeFileSync(join(app, 'soren.config.mjs'), `const sh = (n, x) => ({ type: 'cmd', cmd: 'sh', args: ['-c', 'echo ' + n + ' >> ${state}/log; ' + x] });
export default { name: 'Demo', suites: { first: sh('first', 'true'), slow: sh('slow', 'if [ -e ${state}/hang ]; then sleep 60; fi'), last: sh('last', 'test ! -e ${state}/red') } };\n`);
  writeFileSync(join(app, 'code.txt'), 'one\n');
  const git = (...a) => execFileSync('git', ['-C', app, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'ignore' });
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
  const env = { ...process.env, SOREN_APPS_ROOT: join(dir, 'Apps'), SOREN_CONFIG_DIR: conf };
  delete env.SOREN_FRESH;
  const ran = () => { try { return readFileSync(join(state, 'log'), 'utf8').trim().split('\n'); } catch { return []; } };
  const record = () => JSON.parse(readFileSync(join(conf, 'latest', 'demo.json'), 'utf8'));
  const run = (...flags) => { writeFileSync(join(state, 'log'), ''); const r = spawnSync(process.execPath, [SOREN, 'run', 'Demo', '--quiet', ...flags], { env, encoding: 'utf8' }); return { code: r.status, ran: ran().filter(Boolean) }; };
  return { app, state, conf, env, git, ran, run, record };
}
async function interrupted(p) {
  writeFileSync(join(p.state, 'hang'), '');
  const child = spawn(process.execPath, [SOREN, 'run', 'Demo', '--quiet'], { env: p.env, stdio: 'ignore' });
  for (let i = 0; i < 200 && !p.ran().includes('slow'); i++) await wait(50);
  child.kill('SIGKILL');
  await new Promise((r) => child.on('close', r));
  execFileSync('rm', [join(p.state, 'hang')]);
}

test('a killed run picks up after its last passed suite, and says so in the record', async () => {
  const p = makeProject();
  await interrupted(p);
  const r = p.run();
  assert.equal(r.code, 0);
  assert.deepEqual(r.ran, ['slow', 'last']);
  const rec = p.record();
  assert.deepEqual(rec.suites.map((s) => [s.name, s.ok, Boolean(s.carriedFrom)]), [['first', true, true], ['slow', true, false], ['last', true, false]]);
  assert.deepEqual(p.run().ran, ['first', 'slow', 'last'], 'a green run leaves nothing to carry over');
});

test('any change to the code, committed or not, runs everything again', async () => {
  for (const change of [
    (p) => writeFileSync(join(p.app, 'code.txt'), 'two\n'),
    (p) => writeFileSync(join(p.app, 'new.txt'), 'untracked\n'),
    (p) => { writeFileSync(join(p.app, 'code.txt'), 'three\n'); p.git('commit', '-qam', 'three'); },
  ]) {
    const p = makeProject();
    await interrupted(p);
    change(p);
    assert.deepEqual(p.run().ran, ['first', 'slow', 'last']);
  }
});

test('--fresh ignores an interrupted run', async () => {
  const p = makeProject();
  await interrupted(p);
  assert.deepEqual(p.run('--fresh').ran, ['first', 'slow', 'last']);
});

test('a red run is run again in full, unless --resume asks for its passes; the failure always runs again', () => {
  const p = makeProject();
  writeFileSync(join(p.state, 'red'), '');
  assert.equal(p.run().code, 1);
  assert.deepEqual(p.run().ran, ['first', 'slow', 'last']);
  execFileSync('rm', [join(p.state, 'red')]);
  const r = p.run('--resume');
  assert.equal(r.code, 0);
  assert.deepEqual(r.ran, ['last']);
});

test('soren ci never carries anything over', async () => {
  const p = makeProject();
  await interrupted(p);
  writeFileSync(join(p.state, 'log'), '');
  spawnSync(process.execPath, [SOREN, 'ci', 'Demo'], { env: p.env, cwd: p.conf });
  assert.deepEqual(p.ran().filter(Boolean), ['first', 'slow', 'last']);
  const j = JSON.parse(readFileSync(join(p.conf, 'soren-results.json'), 'utf8'));
  assert.equal(j.project, 'Demo');
  assert.match(j.commit, /^[0-9a-f]{40}$/);
});

test('an old pass, or a suite whose settings changed, is not carried over', async () => {
  process.env.SOREN_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'soren-cp-'));
  const m = await import('../lib/checkpoint.mjs');
  m.openCheckpoint('X', 's');
  m.notePass('X', 's', 'a', 'k', { ok: true, output: 'huge log' });
  m.notePass('X', 's', 'b', 'k', { ok: true, skipped: true });
  m.notePass('X', 'other', 'c', 'k', { ok: true });
  assert.deepEqual(Object.keys(m.carriedPasses('X', 's')), ['a']);
  assert.equal(m.carriedPasses('X', 's').a.result.output, undefined);
  assert.deepEqual(m.carriedPasses('X', 'other'), {});
  assert.deepEqual(m.carriedPasses('X', null), {});
  assert.deepEqual(m.carriedPasses('X', 's', { now: Date.now() + m.CHECKPOINT_MAX_AGE_MS + 1000 }), {});
  assert.notEqual(m.suiteState({ args: ['a'] }, '27'), m.suiteState({ args: ['b'] }, '27'));
  assert.notEqual(m.suiteState({ args: ['a'] }, '27'), m.suiteState({ args: ['a'] }, '28'));
});
