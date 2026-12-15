// A reviewer who edits their review must be re-read, not frozen at what we first saw.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HOPPS_HOME = mkdtempSync(join(tmpdir(), 'hopps-review-store-'));
let db, S;
before(async () => { db = await import('./db.mjs'); db.open(); S = await import('./review-store.mjs'); });

const base = { id: 'asc:1', store: 'appstore', app: 'Demo', rating: 1, title: 'Broken', body: 'It crashes', author: 'a', territory: 'USA', created: '2026-11-01T00:00:00Z' };

test('first sight inserts; an identical re-fetch changes nothing', () => {
  assert.equal(S.upsertReview(base), 'added');
  assert.equal(S.upsertReview(base), 'same');
  const r = db.get("SELECT * FROM reviews WHERE id = 'asc:1'");
  assert.equal(r.edited_at, null);
  assert.equal(r.prev_rating, null);
});

test('a changed rating and text are written through, flagged edited and unseen, old rating kept', () => {
  db.exec("UPDATE reviews SET seen = 1 WHERE id = 'asc:1'");
  assert.equal(S.upsertReview({ ...base, rating: 5, title: 'Fixed!', body: 'Works now' }), 'edited');
  const r = db.get("SELECT * FROM reviews WHERE id = 'asc:1'");
  assert.equal(r.rating, 5);
  assert.equal(r.title, 'Fixed!');
  assert.equal(r.body, 'Works now');
  assert.equal(r.prev_rating, 1);
  assert.ok(r.edited_at);
  assert.equal(r.seen, 0);
});

test('a re-fetch after the edit is quiet again, and keeps the reply that was posted', () => {
  db.exec("UPDATE reviews SET seen = 1 WHERE id = 'asc:1'");
  assert.equal(S.upsertReview({ ...base, rating: 5, title: 'Fixed!', body: 'Works now', response: 'Thanks!', responded_at: '2026-11-16T00:00:00Z' }), 'same');
  const r = db.get("SELECT * FROM reviews WHERE id = 'asc:1'");
  assert.equal(r.response, 'Thanks!');
  assert.equal(r.seen, 1);
  assert.equal(r.prev_rating, 1);
});

test('Apple re-issues an edited review under a new id: it stays ONE review, rating updated, old id kept', () => {
  const a = { id: 'asc:A', store: 'appstore', app: 'Demo2', rating: 3, title: 'Example title one', body: 'Example review text asking for one more export option', author: 'example-reviewer', territory: 'USA', created: '2026-11-12T00:00:00Z' };
  assert.equal(S.upsertReview(a), 'added');
  assert.equal(S.upsertReview({ ...a, id: 'asc:B', rating: 4, created: '2026-11-14T00:00:00Z' }), 'edited');
  const rows = db.all("SELECT * FROM reviews WHERE app = 'Demo2'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'asc:A');
  assert.equal(rows[0].rating, 4);
  assert.equal(rows[0].prev_rating, 3);
  assert.equal(rows[0].created, '2026-11-14T00:00:00Z');
  // both ids keep arriving from the store: still one row, no flapping
  assert.equal(S.upsertReview(a), 'same');
  assert.equal(S.upsertReview({ ...a, id: 'asc:B', rating: 4, created: '2026-11-14T00:00:00Z' }), 'same');
  assert.equal(db.get("SELECT rating FROM reviews WHERE app = 'Demo2'").rating, 4);
});

test('a newer review by the same username takes over the older one, whatever its text; the old one is kept as history', () => {
  const x = { store: 'appstore', app: 'Demo3', author: 'example-reviewer', territory: 'USA' };
  S.upsertReview({ ...x, id: 'asc:X1', rating: 1, title: 'Example title two', body: 'a long enough opening line about one thing', created: '2026-01-01T00:00:00Z' });
  S.upsertReview({ ...x, id: 'asc:X2', rating: 5, title: 'Example title three', body: 'something else entirely, written another day', created: '2026-02-01T00:00:00Z' });
  const rows = db.all("SELECT * FROM reviews WHERE app = 'Demo3'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].rating, 5);
  assert.equal(rows[0].title, 'Example title three');
  const h = JSON.parse(rows[0].history);
  assert.equal(h.length, 1);
  assert.equal(h[0].rating, 1);
  assert.equal(h[0].title, 'Example title two');
});

test('generic names (Anonymous, A Google user) are never treated as one reviewer', () => {
  const x = { store: 'play', app: 'Demo5', rating: 4, author: 'A Google user' };
  S.upsertReview({ ...x, id: 'g1', body: 'one', created: '2026-01-01T00:00:00Z' });
  S.upsertReview({ ...x, id: 'g2', body: 'two', created: '2026-02-01T00:00:00Z' });
  assert.equal(db.all("SELECT 1 FROM reviews WHERE app = 'Demo5'").length, 2);
});

test('mergeEditedDuplicates folds rows the old behaviour already split', () => {
  const ins = (id, rating, created) => db.exec(`INSERT INTO reviews (id, store, app, rating, title, body, author, territory, created, fetched) VALUES (?, 'appstore', 'Demo4', ?, 'Same title', 'b', 'z', 'USA', ?, 'x')`, id, rating, created);
  ins('asc:P', 3, '2026-11-12T00:00:00Z'); ins('asc:Q', 4, '2026-11-14T00:00:00Z');
  assert.equal(S.mergeEditedDuplicates(), 1);
  const rows = db.all("SELECT * FROM reviews WHERE app = 'Demo4'");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, 'asc:P'); assert.equal(rows[0].rating, 4); assert.equal(rows[0].prev_rating, 3);
  assert.equal(JSON.parse(rows[0].history).length, 1);
  assert.equal(S.mergeEditedDuplicates(), 0);
});

test('two copies with the identical timestamp fold into one (the lower id wins)', async () => {
  const base = { store: 'appstore', app: 'DupApp', rating: 4, title: 'Same', body: 'Same body text that is long enough', author: 'Twin', territory: 'CAN', created: '2026-11-14T20:07:03-08:00' };
  db.exec("DELETE FROM reviews WHERE app = 'DupApp'");
  S.upsertReview({ ...base, id: 'asc:b' }); S.upsertReview({ ...base, id: 'asc:a' });
  S.mergeEditedDuplicates();
  assert.equal(db.get("SELECT count(*) n FROM reviews WHERE app = 'DupApp'").n, 1);
});
