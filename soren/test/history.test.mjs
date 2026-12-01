import test from 'node:test';
import assert from 'node:assert/strict';
import { hostKey, sameHost, MARKER_MAX_AGE_MS } from '../lib/history.mjs';

// A dead run's marker, written while a Mac called itself "Alexs-MacBook-Pro.local", read while it
// calls itself "alexs.macbook.pro.lan": compared verbatim the names differ, so the marker would
// count as another machine's live run and every later run would wait on it.
test('the same Mac under its network-dependent names is one host', () => {
  assert.ok(sameHost('Alexs-MacBook-Pro.local', 'alexs.macbook.pro.lan'));
  assert.ok(sameHost('Alexs-MacBook-Pro', 'Alexs-MacBook-Pro.local.'));
  assert.equal(hostKey('Alexs-MacBook-Pro.local'), 'alexsmacbookpro');
});

test('different machines stay different, and a missing host matches nothing real', () => {
  assert.ok(!sameHost('Alexs-MacBook-Pro.local', 'Sorens-Virtual-Machine.local'));
  assert.ok(!sameHost(undefined, 'alexs.macbook.pro.lan'));
});

test('a marker nobody can check expires within a day', () => {
  assert.ok(MARKER_MAX_AGE_MS > 6 * 60 * 60_000 && MARKER_MAX_AGE_MS <= 24 * 60 * 60_000);
});
