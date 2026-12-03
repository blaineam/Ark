import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildArgs, configError, hankBin, runHank } from '../lib/hank.mjs';
import { RUNNERS } from '../lib/runners.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'soren-hank-'));

test('hank is a registered suite type', () => assert.equal(RUNNERS.hank, runHank));
test('a flow is required and must have steps', () => {
  const d = dir();
  assert.match(configError({}, d), /no `flow`/);
  assert.match(configError({ flow: 'nope.json' }, d), /not found/);
  writeFileSync(join(d, 'f.json'), '{}');
  assert.match(configError({ flow: 'f.json' }, d), /steps/);
  writeFileSync(join(d, 'ok.json'), '{"steps":[]}');
  assert.equal(configError({ flow: 'ok.json' }, d), null);
});
test('a fake hank binary gates on its exit code', async () => {
  const d = dir();
  writeFileSync(join(d, 'ok.json'), '{"steps":[]}');
  for (const [code, want] of [[0, true], [1, false]]) {
    const bin = join(d, `fake${code}.sh`);
    writeFileSync(bin, `#!/bin/sh\necho "ok    0 wait"\nexit ${code}\n`, { mode: 0o755 });
    const r = await runHank({ name: 't', flow: 'ok.json', bin }, { root: d, log() {} });
    assert.equal(r.ok, want);
  }
});
test('an explicit missing binary is a clear failure, not a fallback', async () => {
  const d = dir();
  writeFileSync(join(d, 'ok.json'), '{"steps":[]}');
  const r = await runHank({ name: 't', flow: 'ok.json', bin: join(d, 'nope') }, { root: d, log() {} });
  assert.equal(r.ok, false);
  assert.match(r.summary, /not found/);
});

test('cluster suites build `hank cluster run` arguments', () => {
  assert.deepEqual(buildArgs({ flow: 'f.json' }, '/r', '/o'), ['run', '/r/f.json', '--out', '/o']);
  assert.deepEqual(
    buildArgs({ flow: 'f.json', cluster: { needs: 'sim', labels: { os: 'macos' }, waitSecs: 60 } }, '/r', '/o'),
    ['cluster', 'run', '/r/f.json', '--out', '/o', '--needs', 'sim', '--label', 'os=macos', '--wait', '60']);
  assert.deepEqual(buildArgs({ flow: 'f.json', cluster: true }, '/r', '/o'), ['cluster', 'run', '/r/f.json', '--out', '/o']);
});
test('exit 75 reads as no capacity, not a failure of the app', async () => {
  const d = dir();
  writeFileSync(join(d, 'ok.json'), '{"steps":[]}');
  const bin = join(d, 'busy.sh');
  writeFileSync(bin, '#!/bin/sh\necho "hank cluster run: busy" >&2\nexit 75\n', { mode: 0o755 });
  const r = await runHank({ name: 't', flow: 'ok.json', bin, cluster: true }, { root: d, log() {} });
  assert.equal(r.ok, false);
  assert.match(r.summary, /no capacity/);
});
