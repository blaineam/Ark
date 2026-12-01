import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.SOREN_CONFIG_DIR = mkdtempSync(join(tmpdir(), 'soren-nas-cfg-'));
const { createNasRunner, configError, guestOs } = await import('../lib/nas.mjs');
const { RUNNERS, outputTestCounts, outputCoverage, streamMasker } = await import('../lib/runners.mjs');

// A stand-in nas-vm.sh: logs "<owner> <args>" and behaves as the FAKE_* variables say.
const FAKE = `#!/bin/sh
printf '%s\\n' "\${SOREN_VM_OWNER:-none} $*" >> "$FAKE_LOG"
count() { grep -c " $1" "$FAKE_LOG" || true; }
case $1 in
  status) if [ "$(count 'status ')" -le "\${FAKE_BUSY:-0}" ]; then exit 75; fi; exit "\${FAKE_STATUS:-0}" ;;
  up) if [ "$(count 'up ')" -le "\${FAKE_UP_FAILS:-0}" ]; then exit "\${FAKE_UP_CODE:-1}"; fi ;;
  ssh) if [ "$2" = 'exit 0' ]; then exit "\${FAKE_DEAD:-0}"; fi ;;
  put) case $3 in */soren-step.sh) cat "$2" >> "$FAKE_LOG.steps" ;; esac ;;
  session) [ -z "\${FAKE_HANG:-}" ] || sleep 30; printf '%s\\n' "\${FAKE_OUT:-}"; exit "\${FAKE_RC:-0}" ;;
  shot) printf '\\211PNG fake' ;;
esac
exit 0
`;

const root = mkdtempSync(join(tmpdir(), 'soren-nas-root-'));
const script = join(root, 'fake-nas-vm.sh');
writeFileSync(script, FAKE); chmodSync(script, 0o755);
writeFileSync(join(root, 'app.exe'), 'x');

const runner = createNasRunner({ streamMasker, outputTestCounts, outputCoverage, script, pollMs: 5 });
let n = 0;
async function go(suite, env = {}) {
  const log = join(root, `calls-${++n}`);
  writeFileSync(log, '');
  const r = await runner({ name: 'vm', desktop: 'windows11', run: 'app.exe --check', ...suite },
    { root, project: 'Demo', quiet: true, mask: [], env: { PATH: process.env.PATH, FAKE_LOG: log, ...env } });
  const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  return { r, log, lines, verbs: lines.map((l) => l.split(' ')[1]), owners: new Set(lines.map((l) => l.split(' ')[0])) };
}

test('registered as a suite type; desktops come from nas-vm/desktops', () => {
  assert.equal(typeof RUNNERS['nas-desktop'], 'function');
  assert.equal(guestOs('windows11'), 'windows');
  assert.equal(guestOs('debian13-kde'), 'linux');
  assert.equal(guestOs('../desktops/windows11'), null);
});

test('config errors stop before anything touches the NAS', async () => {
  assert.match(configError({ desktop: 'nope', run: 'a' }), /unknown/);
  assert.match(configError({ desktop: 'windows11' }), /no `run`/);
  assert.match(configError({ desktop: 'windows11', run: 'a\nb' }), /one line/);
  assert.match(configError({ desktop: 'windows11', run: 'a', put: { from: 'x', to: 'C:/a"&calc.exe' } }), /destination/);
  assert.match(configError({ desktop: 'debian13-kde', run: 'a', put: { from: 'x', to: "/tmp/a'b" } }), /destination/);
  const { r, lines } = await go({ desktop: 'nope' });
  assert.equal(r.ok, false); assert.equal(lines.length, 0);
});

test('a green run: copy, setup, run, counts, VM deleted, one owner throughout', async () => {
  const { r, verbs, owners, lines } = await go({
    put: { from: 'app.exe', to: 'C:/Users/qa/t/app.exe' }, setup: 'echo ready', run: ['one', 'two'],
  }, { FAKE_OUT: 'test result: ok. 3 passed; 0 failed' });
  assert.equal(r.ok, true, r.output);
  assert.equal(r.summary, '6 tests, 0 failed');
  assert.deepEqual(verbs, ['status', 'up', 'ssh', 'put', 'ssh', 'session', 'session', 'down']);
  assert.equal(owners.size, 1); assert.match([...owners][0], /^soren-\d+-[0-9a-f]{8}$/);
  assert.match(lines[2], /if not exist "C:\\Users\\qa\\t" mkdir/);
});

test('a failing step stops the run, keeps a screenshot, deletes the VM', async () => {
  const { r, verbs } = await go({ run: ['one', 'two'] }, { FAKE_RC: '3' });
  assert.equal(r.ok, false); assert.ok(!r.vmUnreachable);
  assert.equal(r.summary, 'step 1/2 failed (exit 3)');
  assert.deepEqual(verbs, ['status', 'up', 'session', 'ssh', 'shot', 'down']);
  const path = /guest screenshot: (.+)/.exec(r.output)[1];
  assert.ok(existsSync(path) && path.startsWith(process.env.SOREN_CONFIG_DIR));
});

test('a guest that stops answering is infrastructure, not a red test', async () => {
  const { r, verbs } = await go({}, { FAKE_RC: '255', FAKE_DEAD: '255' });
  assert.equal(r.ok, false); assert.equal(r.vmUnreachable, true);
  assert.equal(verbs.at(-1), 'down');
});

test('soren-skip from the guest is a skip, never a pass', async () => {
  const { r } = await go({}, { FAKE_OUT: 'soren-skip: no GPU here\r' });
  assert.equal(r.ok, false); assert.equal(r.skipped, true);
});

test('waits for a busy VM, and never deletes one it did not boot', async () => {
  const waited = await go({}, { FAKE_BUSY: '2' });
  assert.equal(waited.r.ok, true, waited.r.output);
  assert.deepEqual(waited.verbs.slice(0, 4), ['status', 'status', 'status', 'up']);

  const gaveUp = await go({ lockTimeoutMs: 20 }, { FAKE_BUSY: '100000' });
  assert.equal(gaveUp.r.vmUnreachable, true);
  assert.ok(!gaveUp.verbs.includes('up') && !gaveUp.verbs.includes('down'));

  // `up` answering 75 means someone else got there first.
  const race = await go({}, { FAKE_UP_FAILS: '1', FAKE_UP_CODE: '75' });
  assert.equal(race.r.ok, true, race.r.output);
  assert.deepEqual(race.verbs, ['status', 'up', 'status', 'up', 'session', 'down']);
});

test('a failed boot is retried once, then reported as infrastructure', async () => {
  const once = await go({}, { FAKE_UP_FAILS: '1' });
  assert.equal(once.r.ok, true, once.r.output);
  assert.deepEqual(once.verbs, ['status', 'up', 'down', 'status', 'up', 'session', 'down']);
  const never = await go({}, { FAKE_UP_FAILS: '9' });
  assert.equal(never.r.vmUnreachable, true);
  assert.equal(never.verbs.filter((v) => v === 'up').length, 2);
  assert.equal(never.verbs.at(-1), 'down');
});

test('unbuilt and unreachable are infrastructure and boot nothing', async () => {
  for (const code of ['3', '69']) {
    const { r, verbs } = await go({}, { FAKE_STATUS: code });
    assert.equal(r.vmUnreachable, true); assert.deepEqual(verbs, ['status']);
  }
});

test('prepare runs first on the Mac; its failure, skip or missing output never boots a VM', async () => {
  const fail = await go({ prepare: 'exit 4' });
  assert.equal(fail.r.summary, 'prepare failed (exit 4)'); assert.equal(fail.lines.length, 0);
  const skip = await go({ prepare: 'echo "soren-skip: no cross toolchain"' });
  assert.equal(skip.r.skipped, true); assert.equal(skip.lines.length, 0);
  const none = await go({ put: { from: 'absent.exe', to: 'C:/Users/qa/a.exe' } });
  assert.match(none.r.summary, /nothing to copy/); assert.equal(none.lines.length, 0);
});

test('a hung step times out on the Mac and the VM is deleted', async () => {
  // The Mac-side limit is the step timeout plus a minute for the guest to report; use a negative
  // step timeout to bring that to half a second.
  const { r, verbs } = await go({ timeoutMs: 500 - 60_000 }, { FAKE_HANG: '1' });
  assert.equal(r.ok, false); assert.match(r.summary, /timed out/);
  assert.equal(verbs.at(-1), 'down');
});

test('Linux steps travel as a script, so shell operators stay inside the desktop session', async () => {
  const { r, log, lines } = await go({ desktop: 'debian13-kde', run: 'cd /tmp && ./app | tee out' });
  assert.equal(r.ok, true, r.output);
  assert.equal(readFileSync(`${log}.steps`, 'utf8'), 'cd /tmp && ./app | tee out\n');
  assert.ok(lines.some((l) => l.endsWith('session bash -e -o pipefail /tmp/soren-step.sh')));
});

test('doctor readiness follows nas-vm.sh status', () => {
  const ctx = { root };
  const ready = (code) => {
    process.env.FAKE_STATUS = code; process.env.FAKE_LOG = join(root, 'ready-log'); writeFileSync(process.env.FAKE_LOG, '');
    return runner.ready({ desktop: 'windows11', run: 'x' }, ctx);
  };
  assert.equal(ready('0').ok, true);
  assert.equal(ready('75').ok, true);
  assert.match(ready('3').detail, /build windows11/);
  assert.equal(ready('69').ok, false);
  delete process.env.FAKE_STATUS; delete process.env.FAKE_LOG;
});

test('a secret split across two writes never reaches the log, from either stream', async () => {
  const lines = [];
  const r = await runner({ name: 'vm', desktop: 'windows11', run: 'app.exe', prepare: "printf 'token SPLIT-SEC'; sleep 0.2; printf 'RET-VALUE done\\n'; printf 'err SPLIT-SEC' >&2; sleep 0.2; printf 'RET-VALUE\\n' >&2" },
    { root, project: 'Demo', quiet: false, log: (l) => lines.push(l), mask: ['SPLIT-SECRET-VALUE'], env: { PATH: process.env.PATH, FAKE_LOG: join(root, 'calls-mask') } });
  assert.equal(r.ok, true, r.output);
  // The echoed command line itself spells out the two halves, so only what the command printed counts.
  const shown = [...lines, ...r.output.split('\n')].filter((l) => !l.startsWith('prepare:')).join('\n');
  assert.doesNotMatch(shown, /SPLIT-SEC|RET-VALUE/);
  assert.match(shown, /token •+ done/);
});

test('a status exit for a missing Docker host says what to set', async () => {
  const { r } = await go({}, { FAKE_STATUS: '2' });
  assert.equal(r.ok, false);
  assert.match(r.summary, /SOREN_VM_DOCKER_HOST/);
});

for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
  test(`${signal} during a run deletes the VM`, async () => {
    const log = join(root, `calls-${signal}`);
    writeFileSync(log, '');
    const driver = join(root, `driver-${signal}.mjs`);
    writeFileSync(driver, `import { createNasRunner } from ${JSON.stringify(new URL('../lib/nas.mjs', import.meta.url).href)};
import { streamMasker, outputTestCounts, outputCoverage } from ${JSON.stringify(new URL('../lib/runners.mjs', import.meta.url).href)};
const run = createNasRunner({ streamMasker, outputTestCounts, outputCoverage, script: ${JSON.stringify(script)}, pollMs: 5 });
await run({ name: 'vm', desktop: 'windows11', run: 'app.exe' }, { root: ${JSON.stringify(root)}, project: 'Demo', quiet: true, mask: [], env: { PATH: process.env.PATH, FAKE_LOG: ${JSON.stringify(log)}, FAKE_HANG: '1' } });
`);
    const child = spawn(process.execPath, [driver], { stdio: 'ignore' });
    const exited = new Promise((res) => child.on('exit', (c, s) => res({ c, s })));
    for (let i = 0; i < 400 && !/ session /.test(readFileSync(log, 'utf8')); i++) await new Promise((ok) => setTimeout(ok, 25));
    assert.match(readFileSync(log, 'utf8'), / session /, 'the run reached the VM');
    child.kill(signal);
    const { c } = await exited;
    assert.equal(c, code);
    assert.match(readFileSync(log, 'utf8'), / down\n$/);
  });
}
