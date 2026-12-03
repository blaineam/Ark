import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { leaseArgs, acquireLease, withHankLease } from '../lib/hanklease.mjs';

// A fake hank: `lease` prints the marker, then runs the holder like the real one does.
function fakeHank(body) {
  const p = join(mkdtempSync(join(tmpdir(), 'hl-')), 'hank');
  writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p;
}

test('lease args wrap the holder', () => {
  assert.deepEqual(leaseArgs('sim', 30.7).slice(0, 5), ['lease', 'sim', '--wait', '30', '--']);
});

test('no hank or SOREN_NO_HANK means no lease and the suite still runs', async () => {
  assert.equal(await acquireLease('sim', { bin: null, env: {} }), null);
  assert.equal(await acquireLease('sim', { bin: '/bin/true', env: { SOREN_NO_HANK: '1' } }), null);
  assert.equal(await withHankLease('sim', { bin: null, env: {} }, async () => 42), 42);
});

test('slot is held while fn runs and freed afterwards', async () => {
  const marker = join(mkdtempSync(join(tmpdir(), 'hl-')), 'held');
  const bin = fakeHank(`touch ${marker}; shift 5; "$@"; rm -f ${marker}`);
  const seen = await withHankLease('sim', { bin, env: {} }, async () => existsSync(marker));
  assert.equal(seen, true);
  assert.equal(existsSync(marker), false);
});

test('a busy hank (exit 75) lets the suite run unleased', async () => {
  const bin = fakeHank('echo "all 2 slots in use" >&2; exit 75');
  const logs = [];
  assert.equal(await withHankLease('sim', { bin, env: {}, log: (l) => logs.push(l) }, async () => 'ran'), 'ran');
  assert.ok(logs.some((l) => /running without one/.test(l)));
});
