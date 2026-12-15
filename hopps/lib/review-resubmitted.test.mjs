// A rejection stops asking for attention once the app is resubmitted (waiting or in review).
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-resub-test-'));
let db, review, collector;
before(async () => { db = await import('./db.mjs'); db.open(); review = await import('./review.mjs'); collector = await import('./collectors/review.mjs'); });
beforeEach(() => { db.exec('DELETE FROM review_cycles'); db.exec('DELETE FROM insights'); });

const cycle = (id, outcome, state, at) => db.exec(`INSERT INTO review_cycles (id, store, app, platform, version, state, outcome, submitted_at, first_seen, updated)
  VALUES (?, 'appstore', 'App', 'IOS', '1.0', ?, ?, ?, ?, ?)`, id, state, outcome, at, at, at);
const openInsight = () => db.exec(`INSERT INTO insights (key, app, severity, title, detail, action, status, source, created, updated) VALUES ('rejection:r1', 'App', 'critical', 't', 'd', '{}', 'open', 'rule', 'x', 'x')`);

for (const [outcome, state] of [['pending', 'WAITING_FOR_REVIEW'], ['pending', 'IN_REVIEW'], ['approved', 'READY_FOR_SALE']]) {
  test(`a resubmission that is ${state} clears the rejection`, () => {
    cycle('r1', 'rejected', 'REJECTED', '2026-12-01T00:00:00Z'); openInsight();
    assert.equal(review.reviewOverview().rejections.length, 1);
    cycle('r2', outcome, state, '2026-12-02T00:00:00Z');
    assert.equal(review.reviewOverview().rejections.length, 0);
    assert.equal(review.closeAnsweredRejections(), 1);
    assert.equal(db.get(`SELECT status FROM insights WHERE key = 'rejection:r1'`).status, 'done');
  });
}
test('a superseded or canceled later submission does not clear it', () => {
  cycle('r1', 'rejected', 'REJECTED', '2026-12-01T00:00:00Z'); openInsight();
  cycle('r2', 'canceled', 'SUPERSEDED', '2026-12-02T00:00:00Z');
  assert.equal(review.reviewOverview().rejections.length, 1);
  assert.equal(review.closeAnsweredRejections(), 0);
});
