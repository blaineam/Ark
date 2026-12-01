#!/usr/bin/env node
// Levi — lint unit tests. No network, no provider: run with `npm run test:lint`.
//
// The format-argument check is the only lint rule whose failure mode is a
// crash rather than a bad reading, so it is the one that has to be exactly
// right in both directions: silent about spellings that mean the same thing,
// loud about every argument that changed, moved type, or went missing.

import assert from 'node:assert/strict';
import { formatArgs, lintUnit, isUntranslatable } from './lib/lint.mjs';

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; }
  catch (e) { failed++; console.error(`✗ ${name}\n  ${e.message}`); }
}
const specProblems = (src, tr) =>
  lintUnit(src, tr).problems.filter((p) => p.startsWith('format arguments differ'));
const clean = (name, src, tr) =>
  test(name, () => assert.deepEqual(specProblems(src, tr), [], `expected no complaint for ${JSON.stringify(tr)}`));
const flagged = (name, src, tr) =>
  test(name, () => assert.equal(specProblems(src, tr).length, 1, `expected a complaint for ${JSON.stringify(tr)}`));

// --- signatures -----------------------------------------------------------
test('sequential specifiers get printf positions', () => {
  assert.deepEqual(formatArgs('%lld of %@'), ['1:lld', '2:@']);
});
test('explicit positions are honoured', () => {
  assert.deepEqual(formatArgs('%2$@ then %1$lld'), ['1:lld', '2:@']);
});
test('%% reads no argument', () => {
  assert.deepEqual(formatArgs('%lld%%'), ['1:lld']);
});
test('an argument read twice at one type is one argument', () => {
  assert.deepEqual(formatArgs('%1$@ and %1$@ again'), ['1:@']);
});
test('an argument read at two types is preserved as a conflict', () => {
  assert.deepEqual(formatArgs('%1$@ %1$lld'), ['1:@|lld']);
});
test('${var} interpolation is compared as a set', () => {
  assert.deepEqual(formatArgs('${count} of ${total}'), ['${count}', '${total}']);
});

// --- spellings that mean the same thing must stay quiet -------------------
clean('positional translation of a sequential source', '%@ %@', '%1$@ %2$@');
clean('sequential translation of a positional source', '%1$lld %2$@', '%lld %@');
clean('reordering with explicit positions is the point of positions',
      'Move %@ to %@', 'Nach %2$@ %1$@ verschieben');
clean('a literal percent the source spelled as a word',
      'Downloading, %lld percent', '正在下载，%lld%%');
clean('repeating a name the source used once', '%1$@ failed', '%1$@ ist fehlgeschlagen — %1$@ erneut starten');

// --- real defects must stay loud ------------------------------------------
flagged('a dropped argument', '%@ %@ and %@', '%1$@ and %3$@');
flagged('swapped types across positions', '%lld %@', '%@ %lld');
flagged('a changed conversion type', '%lld files', '%@ files');
flagged('an added argument the caller never passes', '%@ done', '%@ %@ done');
flagged('a lost argument entirely', '%@ items', 'Elemente');

// --- neighbours still work ------------------------------------------------
test('empty translation is still a problem', () => {
  assert.ok(lintUnit('Save', '').problems.some((p) => p.includes('empty')));
});
test('placeholder-only strings are untranslatable', () => {
  assert.ok(isUntranslatable('%@ · %lld'));
  assert.ok(!isUntranslatable('%lld files'));
});

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
