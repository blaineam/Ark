import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execArgs, remoteCapture, remoteOptions } from '../lib/remote.mjs';
import { RUNNERS } from '../lib/runners.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'soren-remote-'));

// A fake `hank` that prints to stdout/stderr and exits with a chosen code.
function fakeHank(dir, { out = '', err = '', code = 0 }) {
  const p = join(dir, `hank-${code}-${Math.random().toString(36).slice(2, 6)}`);
  writeFileSync(p, `#!/bin/sh\nprintf '%s' '${out}'\nprintf '%s' '${err}' >&2\nexit ${code}\n`, { mode: 0o755 });
  return p;
}
function setup({ configured = true } = {}) {
  const home = tmp();
  if (configured) { mkdirSync(join(home, '.hank')); writeFileSync(join(home, '.hank', 'cluster.json'), '{"nodes":[]}'); }
  process.env.HOME = home;
  const root = join(tmp(), 'proj');
  mkdirSync(join(root, 'core'), { recursive: true });
  return root;
}
const ctxFor = (root, bin, extra = {}) => ({ root, project: 'Demo App', env: { HANK_BIN: bin }, log() {}, ...extra });

test('remote is opt-in per suite and can be switched off globally', () => {
  assert.equal(remoteOptions({}), null);
  assert.deepEqual(remoteOptions({ remote: true }, {}, {}), {});
  assert.equal(remoteOptions({ remote: true }, {}, { SOREN_NO_REMOTE: '1' }), null);
  assert.deepEqual(remoteOptions({ remote: { labels: { os: 'linux' } } }, {}, {}), { labels: { os: 'linux' } });
});

test('execArgs builds the hank command line', () => {
  const a = execArgs({ project: 'demo', root: '/r', cwd: '/r/core', cmd: 'cargo', args: ['test', '-p', 'x'],
    opts: { labels: { os: 'linux' }, collect: ['target/report'], exclude: ['out'], include: ['scripts'], maxFileKb: 512, waitSecs: 60 }, env: { FOO: 'bar' }, timeoutMs: 120000, outDir: '/o' });
  assert.deepEqual(a.slice(0, 8), ['cluster', 'exec', '--project', 'demo', '--root', '/r', '--cwd', 'core']);
  for (const pair of [['--timeout', '120'], ['--wait', '60'], ['--tool', 'cargo'], ['--label', 'os=linux'], ['--collect', 'target/report'], ['--exclude', 'out'], ['--include', 'scripts'], ['--max-file-kb', '512'], ['--env', 'FOO=bar'], ['--out', '/o']]) {
    const i = a.indexOf(pair[0]); assert.ok(i >= 0 && a[i + 1] === pair[1], pair.join(' '));
  }
  assert.deepEqual(a.slice(a.indexOf('--') + 1), ['cargo', 'test', '-p', 'x']);
  assert.ok(!execArgs({ project: 'd', root: '/r', cwd: '/r', cmd: './run.sh', opts: {}, env: {}, outDir: '/o' }).includes('--tool'), 'unknown commands do not require a tool');
});

test('a remote run returns the output and the node that ran it', async () => {
  const root = setup(); const d = tmp();
  const bin = fakeHank(d, { out: 'test result: ok. 3 passed; 0 failed\n', err: '[hank] ran on buildnode in 2.0s, exit 0; synced 4 file(s)\n', code: 0 });
  const r = await remoteCapture('cargo', ['test'], { cwd: join(root, 'core') }, ctxFor(root, bin), { name: 'core', remote: true }, async () => assert.fail('must not run locally'));
  assert.equal(r.code, 0); assert.match(r.out, /3 passed/); assert.equal(r.remoteNode, 'buildnode');
});

test('a failing job is a failure, not a reason to fall back', async () => {
  const root = setup(); const d = tmp();
  const bin = fakeHank(d, { out: 'boom\n', err: '[hank] ran on buildnode in 1.0s, exit 3\n', code: 3 });
  const r = await remoteCapture('node', ['t.js'], { cwd: root }, ctxFor(root, bin), { name: 't', remote: true }, async () => assert.fail('a real failure must not be retried locally'));
  assert.equal(r.code, 3); assert.equal(r.remoteNode, 'buildnode');
});

test('no capacity (75) and infrastructure errors (74) fall back to running locally', async () => {
  for (const code of [75, 74]) {
    const root = setup(); const d = tmp();
    const bin = fakeHank(d, { err: 'hank cluster exec: busy\n', code });
    const r = await remoteCapture('cargo', ['test'], { cwd: root }, ctxFor(root, bin), { name: 'c', remote: true }, async () => ({ code: 0, out: 'ran locally\n' }));
    assert.equal(r.out, 'ran locally\n', `exit ${code}`);
  }
});

test('fallback: "fail" reports the infrastructure problem instead of running locally', async () => {
  const root = setup(); const d = tmp();
  const bin = fakeHank(d, { err: 'hank cluster exec: no node available\n', code: 75 });
  const r = await remoteCapture('cargo', ['test'], { cwd: root }, ctxFor(root, bin), { name: 'c', remote: { fallback: 'fail' } }, async () => assert.fail('must not run locally'));
  assert.equal(r.code, -1); assert.ok(r.infra);
});

test('missing cluster config, missing binary and out-of-project cwd all run locally', async () => {
  const d = tmp();
  const local = async () => ({ code: 0, out: 'local\n' });
  let root = setup({ configured: false });
  assert.equal((await remoteCapture('cargo', [], { cwd: root }, ctxFor(root, fakeHank(d, { code: 0 })), { name: 'c', remote: true }, local)).out, 'local\n');
  root = setup();
  assert.equal((await remoteCapture('cargo', [], { cwd: root }, ctxFor(root, join(d, 'nope')), { name: 'c', remote: true }, local)).out, 'local\n');
  assert.equal((await remoteCapture('cargo', [], { cwd: '/elsewhere' }, ctxFor(root, fakeHank(d, { code: 0 })), { name: 'c', remote: true }, local)).out, 'local\n');
});

test('the cmd runner shows where a remote suite ran', async () => {
  const root = setup(); const d = tmp();
  const bin = fakeHank(d, { out: 'ok\n', err: '[hank] ran on buildnode in 1.0s, exit 0\n', code: 0 });
  const r = await RUNNERS.cmd({ name: 'x', cmd: 'node', args: ['-e', '1'], remote: true }, ctxFor(root, bin, { quiet: true }));
  assert.equal(r.ok, true); assert.match(r.summary, /\(on buildnode\)/);
});

test('~/.soren/remote.json enables suites per project without touching the project', () => {
  const home = tmp(); mkdirSync(join(home, '.soren'));
  writeFileSync(join(home, '.soren', 'remote.json'), JSON.stringify({ projects: { 'Demo App': { worker: true, core: { labels: { os: 'linux' } } }, Other: { l10n: true } } }));
  const o = (suite, project) => remoteOptions(suite, { project }, {}, home);
  assert.deepEqual(o({ name: 'worker' }, 'Demo App'), {});
  assert.deepEqual(o({ name: 'core' }, 'demo-app'), { labels: { os: 'linux' } });
  assert.deepEqual(o({ name: 'l10n' }, 'Other'), {});
  assert.equal(o({ name: 'l10n' }, 'Third'), null, 'other projects are untouched');
  assert.equal(o({ name: 'unit' }, 'Other'), null, 'other suites are untouched');
  assert.equal(o({ name: 'l10n', remote: false }, 'Other'), null, 'a suite can force itself local');
  assert.deepEqual(o({ name: 'l10n', remote: { fallback: 'fail' } }, 'Other'), { fallback: 'fail' }, 'the suite config wins');
  writeFileSync(join(home, '.soren', 'remote.json'), '{not json');
  assert.equal(o({ name: 'l10n' }, 'Other'), null, 'a broken file means nothing is remote');
});
