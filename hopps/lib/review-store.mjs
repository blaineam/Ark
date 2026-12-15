// One place that writes a store review, so App Store, Google Play and Microsoft Store all behave the same
// when a reviewer EDITS theirs. The old per-store upserts refreshed only the developer reply on a repeat
// fetch, so a reviewer who changed 1★ → 5★ (or rewrote the text) stayed 1★ here, still flagged as an
// unanswered critical review. Now a changed rating, title or body is written through, the old rating is
// kept (prev_rating) and the review is marked edited and unseen again so it surfaces like a new one.
import { exec, get, all, kvGet, kvSet, now } from './db.mjs';

const same = (a, b) => (a ?? null) === (b ?? null);

// Names several different people share — never treat two of these as "the same reviewer".
const GENERIC = /^(anonymous|a google user|google user|a microsoft customer|microsoft customer|app store customer|user|guest|unknown|\s*)$/i;

// Earlier versions of a review live on the current row (JSON array, newest first) so the UI can fold them away.
function pushHistory(prev, history) {
  const list = JSON.parse(history || '[]');
  list.unshift({ rating: prev.rating, title: prev.title, body: prev.body, created: prev.created, version: prev.version ?? null,
    response: prev.response ?? null, responded_at: prev.responded_at ?? null });
  return JSON.stringify(list.slice(0, 20));
}

// r: { id, store, app, rating, title, body, author, territory, version, created, response, responded_at }
// Returns 'added' | 'edited' | 'same'.
export function upsertReview(r) {
  // Apple gives an EDITED review a brand-new id (and a later createdDate), so id alone would list it twice.
  // The first row we saw stays canonical; the new id is remembered as an alias of it.
  const alias = kvGet(`review-alias:${r.id}`);
  if (alias && get('SELECT 1 FROM reviews WHERE id = ?', alias)) r = { ...r, id: alias, _aliased: true };
  else if (!get('SELECT 1 FROM reviews WHERE id = ?', r.id)) {
    const twin = findEarlier(r);
    if (twin) { kvSet(`review-alias:${r.id}`, twin.id); r = { ...r, id: twin.id, _aliased: true }; }
  }
  const row = {
    title: r.title ?? null, body: r.body ?? null, territory: r.territory ?? null, version: r.version ?? null,
    author: r.author ?? null, response: r.response ?? null, responded_at: r.responded_at ?? null,
  };
  const prev = get('SELECT rating, title, body, created, version, response, responded_at, history FROM reviews WHERE id = ?', r.id);
  if (prev && r.created && prev.created && r.created < prev.created) return 'same'; // stale copy of a review since edited
  if (r._aliased) { // keep a reply we already hold when the edited copy arrives without one
    row.response ??= prev.response ?? null; row.responded_at ??= prev.responded_at ?? null;
  }
  if (!prev) {
    exec(`INSERT INTO reviews (id, store, app, rating, title, body, author, territory, version, created, response, responded_at, fetched)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    r.id, r.store, r.app, r.rating ?? null, row.title, row.body, row.author, row.territory, row.version, r.created ?? null, row.response, row.responded_at, now());
    return 'added';
  }
  const edited = !same(prev.rating, r.rating ?? null) || !same(prev.title, row.title) || !same(prev.body, row.body);
  if (edited) {
    exec(`UPDATE reviews SET history = ?, rating = ?, title = ?, body = ?, territory = COALESCE(?, territory), version = COALESCE(?, version),
        created = COALESCE(?, created), prev_rating = CASE WHEN rating IS NOT ? THEN rating ELSE prev_rating END, edited_at = ?, seen = 0,
        response = ?, responded_at = ?, fetched = ? WHERE id = ?`,
    pushHistory(prev, prev.history), r.rating ?? null, row.title, row.body, row.territory, row.version, r._aliased ? r.created ?? null : null, r.rating ?? null, now(), row.response, row.responded_at, now(), r.id);
    return 'edited';
  }
  exec('UPDATE reviews SET response = ?, responded_at = ?, fetched = ?' + (r._aliased && r.created ? ', created = ?' : '') + ' WHERE id = ?', row.response, row.responded_at, now(), ...(r._aliased && r.created ? [r.created] : []), r.id);
  return 'same';
}

// The same reviewer's earlier row for this app: one review per person per app per store, so a later review
// under the same username is that review, updated (whatever the new title/text say). Nearest earlier one wins.
function findEarlier(r) {
  if (!r.author || GENERIC.test(r.author.trim())) return null;
  const rows = all(`SELECT id, created FROM reviews WHERE store = ? AND app = ? AND author = ? AND id != ?`, r.store, r.app, r.author, r.id);
  // Equal timestamps (Apple re-issues an edited review under a new id with the same date) tie-break on id,
  // so exactly one of the pair is "earlier" and the other folds into it.
  return rows.filter((o) => !r.created || !o.created || o.created < r.created || (o.created === r.created && o.id < r.id))
    .sort((x, y) => (y.created || '').localeCompare(x.created || ''))[0] || null;
}

// Rows already split by the old behaviour: fold each newer twin into the review it edited, then drop it.
// Runs on every node (deletes don't replicate), so a peer's copy of the twin goes too.
// keep's own history, then the version being replaced, then anything the newer twin already carried.
function foldHistory(keep, r) {
  const mine = JSON.parse(pushHistory(keep, keep.history));
  return JSON.stringify([...JSON.parse(r.history || '[]'), ...mine].sort((x, y) => (y.created || '').localeCompare(x.created || '')).slice(0, 20));
}

export function mergeEditedDuplicates() {
  let merged = 0;
  for (const r of all(`SELECT * FROM reviews ORDER BY created`)) {
    const gone = !get('SELECT 1 FROM reviews WHERE id = ?', r.id);
    if (gone) continue;
    const twin = findEarlier(r);
    if (!twin) continue;
    const keep = get('SELECT * FROM reviews WHERE id = ?', twin.id);
    kvSet(`review-alias:${r.id}`, keep.id);
    exec(`UPDATE reviews SET history = ?, rating = ?, title = ?, body = ?, created = ?, prev_rating = CASE WHEN rating IS NOT ? THEN rating ELSE prev_rating END,
        edited_at = COALESCE(edited_at, ?), version = COALESCE(?, version), response = COALESCE(?, response), responded_at = COALESCE(?, responded_at),
        draft_reply = COALESCE(draft_reply, ?) WHERE id = ?`,
    foldHistory(keep, r), r.rating, r.title, r.body, r.created, r.rating, r.fetched ?? now(), r.version, r.response, r.responded_at, r.draft_reply, keep.id);
    exec('DELETE FROM reviews WHERE id = ?', r.id);
    merged++;
  }
  return merged;
}
