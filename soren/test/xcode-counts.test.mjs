// node --test soren/test/xcode-counts.test.mjs   (no deps)
// xcodeTestCounts reads the totals out of xcodebuild output: XCTest's `Executed N tests` line and
// Swift Testing's `Test run with N tests` line, which are summed (each prints a 0 for the other's half).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { xcodeTestCounts } from '../lib/runners.mjs';

const XC = (n, f, skipped = '') => `Test Suite 'All tests' passed.\n\t Executed ${n} tests, with ${skipped}${f} failures (0 unexpected) in 1.0 (1.0) seconds\n`;
const ST = (n, tail = 'passed after 0.1 seconds.') => `◇ Test run started.\n✔ Test run with ${n} tests in 2 suites ${tail}\n`;

test('Swift Testing alone: the run line is the count, not the empty XCTest half', () => {
  assert.deepEqual(xcodeTestCounts(XC(0, 0) + ST(9)), { total: 9, failed: 0 });
});

test('XCTest alone', () => {
  assert.deepEqual(xcodeTestCounts(XC(1583, 2)), { total: 1583, failed: 2 });
});

test('a mixed bundle sums both frameworks', () => {
  assert.deepEqual(xcodeTestCounts(XC(40, 1) + ST(9, 'failed after 0.1 seconds with 3 issues.')), { total: 49, failed: 4 });
});

test('skipped XCTests still parse', () => {
  assert.deepEqual(xcodeTestCounts(XC(10, 1, '2 tests skipped and ')), { total: 10, failed: 1 });
});

test('known issues do not count as failures, alone or folded into the total', () => {
  assert.deepEqual(xcodeTestCounts(ST(5, 'passed after 0.1 seconds with 2 known issues.')), { total: 5, failed: 0 });
  assert.deepEqual(xcodeTestCounts(ST(5, 'failed after 0.1 seconds with 4 issues (including 1 known issue).')), { total: 5, failed: 3 });
});

test('no summary at all (crash, interruption) is null', () => {
  assert.equal(xcodeTestCounts(''), null);
  assert.equal(xcodeTestCounts('** BUILD FAILED **\n'), null);
});
