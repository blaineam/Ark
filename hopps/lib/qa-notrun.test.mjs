import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isGuestSuite } from './qa.mjs';

test('fleet, e2e, VM and device suites are guest suites; unit suites are not', () => {
  for (const n of ['e2e', 'vm-linux', 'fskit', 'screenshots-duo', 'fleet-core']) assert.equal(isGuestSuite(n, {}), true, n);
  assert.equal(isGuestSuite('unit', { tags: ['device'] }), true);
  assert.equal(isGuestSuite('unit', {}), false);
  assert.equal(isGuestSuite('packtests', { tags: [] }), false);
});
