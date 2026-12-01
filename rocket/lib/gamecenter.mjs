import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Game Center configuration sync via the App Store Connect API.
//
// Idempotent and CONVERGING: GET-first, create what's missing, and PATCH what
// drifted so ASC ends up matching <app>/AppStore/gamecenter.json. Safe to
// re-run. Reads a per-app spec (leaderboards + achievements + challenges) and
// ensures each exists on the app's GameCenterDetail with a localization.
//
// WHAT ASC ACTUALLY LETS US CHANGE (probed against the live API, not assumed):
//   gameCenterLeaderboards                 defaultFormatter, referenceName,
//     submissionType, scoreSortType, scoreRangeStart/End, recurrence*,
//     archived, visibility          — vendorIdentifier is UPDATE-FORBIDDEN
//   gameCenterLeaderboardLocalizations     name, formatterOverride,
//     formatterSuffix, formatterSuffixSingular, description
//                                   — locale is UPDATE-FORBIDDEN
//   gameCenterAchievements                 referenceName, points,
//     showBeforeEarned, repeatable, archived
//                                   — vendorIdentifier is UPDATE-FORBIDDEN
//   gameCenterAchievementLocalizations     name, beforeEarnedDescription,
//     afterEarnedDescription        — locale is UPDATE-FORBIDDEN
// Sending an immutable attribute (even at its current value) returns
// 409 "The attribute 'x' can not be included in a 'UPDATE' operation".
//
// So `vendorIdentifier` is the stable identity: renaming a leaderboard means
// changing its localized `name` (and usually `referenceName`), never its id.
// Changing the id in gamecenter.json creates a NEW, EMPTY board and orphans
// the old one — the diff reports that as a create, which is the honest read.
//
// CHANGE TIERS. Not every mutable field is equally safe to flip on a live
// game, so drift is classified and the risky half needs an explicit flag:
//   safe     names, descriptions, reference names, suffixes, showBeforeEarned,
//            visibility — cosmetic, no effect on posted scores or progress.
//   risky    formatter/submissionType/sort/score-range/recurrence/points/
//            repeatable — these REINTERPRET data players already posted.
//            Flipping scoreSortType turns a best-time board's leaders into
//            its laggards; changing `points` silently restates every player's
//            earned Game Center score. Needs --allow-risky.
//   archive  archived=true retires an entity from the game (player-visible).
//            Needs --allow-archive.
// Rocket never DELETEs a leaderboard/achievement and never clears scores —
// there is no flag for those. Delete them in the ASC web UI if you mean it.
//
// Note: ASC requires a 512×512 image per leaderboard/achievement/challenge
// before the Game Center config can be *submitted*. Drop PNGs named
// `<vendorIdentifier>.png` in <app>/AppStore/gamecenter-images/ and the image
// sync below uploads them (reserve → PUT → commit, like screenshots).
//
// ---------------------------------------------------------------------------
// RELEASES AND VERSION STATE — why "created + localized + imaged" is NOT
// "visible to players", and how to tell the difference correctly.
//
// Every leaderboard and achievement carries its own VERSION object, which is
// the authoritative publish state. It lives on the **/v2/** API namespace —
// there is no `versions` relationship under /v1/, which is what makes this
// easy to miss:
//
//   GET /v2/gameCenterLeaderboards/{id}/versions   → gameCenterLeaderboardVersions
//   GET /v2/gameCenterAchievements/{id}/versions   → gameCenterAchievementVersions
//        attributes: { version: <int>, state: <STATE> }
//
// Observed states (measured against live ASC):
//   PREPARE_FOR_SUBMISSION   draft — NOT staged, NOT visible
//   READY_FOR_REVIEW         staged, ships with the next app release
//   LIVE                     visible to players right now
//
// Publishing a draft means creating a RELEASE:
//
//   POST /v1/gameCenterLeaderboardReleases
//        relationships: gameCenterDetail + gameCenterLeaderboard  (both REQUIRED)
//   POST /v1/gameCenterAchievementReleases
//        relationships: gameCenterDetail + gameCenterAchievement  (both REQUIRED)
//
// A release can ONLY be created against a version in PREPARE_FOR_SUBMISSION.
// Against a LIVE or READY_FOR_REVIEW version ASC returns 409:
//
//   "You cannot create a LeaderboardRelease because you have an unmodifiable
//    LeaderboardVersion."
//
// That 409 is NOT a failure — it means the entity is already live or already
// staged, i.e. there is nothing left to publish. Rocket therefore reads the
// version state FIRST and only posts a release for a genuine draft, so the
// error should never be provoked in normal operation.
//
// DO NOT use "has a release record" as the liveness test. It is wrong in both
// directions, and getting this wrong produces bad diagnoses:
//   - Long-shipped boards are state=LIVE with ZERO release records. They
//     have been visible since 1.0.0. Counting releases said "not live" and
//     wrongly condemned them.
//   - All 19 achievements have a release record whose own `live` attribute is
//     false. Counting releases said "live"; they are merely staged, and only
//     become live when the app version ships.
// `gameCenterLeaderboardReleases` does expose a `live` boolean, and the detail
// exposes readable collections (`leaderboardReleases`, `achievementReleases`),
// but the VERSION STATE is the signal that answers the actual question.
//
// The failure this caused, correctly stated: new achievements and
// leaderboards sat in PREPARE_FOR_SUBMISSION with no release records,
// so they never entered the submission pipeline and shipped invisible. The
// Classic boards were fine all along.
//
// SEPARATE PRECONDITION (also measured, and a genuinely different 409): a
// release cannot be created at all unless the app has an EDITABLE,
// Game-Center-enabled app version. With every app version READY_FOR_SALE:
//
//   "App with id 'X' has no editable Game Center enabled versions. Thus, no
//    Game Center resources are currently able to be attached to this app."
//
// So the ordering draft → gc → submit is load-bearing, and a version that
// already shipped cannot be retro-published. These two 409s have completely
// different causes and are reported separately below.

/// Ensure the app has a GameCenterDetail row; return its id.
export async function ensureGameCenterDetail(api, appId) {
  try {
    const r = await api.get(`/v1/apps/${appId}/gameCenterDetail`);
    if (r?.data?.id) return r.data.id;
  } catch { /* no detail yet — create below */ }
  const created = await api.post('/v1/gameCenterDetails', {
    data: {
      type: 'gameCenterDetails',
      relationships: { app: { data: { type: 'apps', id: appId } } },
    },
  });
  return created.data.id;
}

/// Map vendorIdentifier → full entity ({ id, attributes }) for everything
/// already on the detail. Paginated — an app can outgrow one page.
async function existingEntities(api, detailId, kind) {
  const out = {};
  let path = `/v1/gameCenterDetails/${detailId}/${kind}?limit=200`;
  while (path) {
    const r = await api.get(path);
    for (const o of r.data || []) {
      const vid = o.attributes?.vendorIdentifier;
      if (vid) out[vid] = o;
    }
    const next = r.links?.next;
    path = next ? next.replace('https://api.appstoreconnect.apple.com', '') : null;
  }
  return out;
}

/// Map vendorIdentifier → entity id (the id-only view the image paths want).
async function existingByVendorId(api, detailId, kind) {
  const full = await existingEntities(api, detailId, kind);
  return Object.fromEntries(Object.entries(full).map(([k, v]) => [k, v.id]));
}

// ---- converge: diff declared spec vs ASC, then PATCH what drifted ----------

const SAFE = 'safe', RISKY = 'risky', ARCHIVE = 'archive';

// field → { from(spec), tier }. `from` returning undefined means "the config
// doesn't declare this" → leave whatever ASC has alone. That distinction
// matters: a spec that omits `sort` must not force DESC onto an ASC board.
const LEADERBOARD_FIELDS = {
  referenceName: { from: (s) => s.referenceName, tier: SAFE },
  visibility: { from: (s) => s.visibility, tier: SAFE },
  defaultFormatter: { from: (s) => s.formatter, tier: RISKY },
  submissionType: { from: (s) => s.submissionType, tier: RISKY },
  scoreSortType: { from: (s) => s.sort, tier: RISKY },
  scoreRangeStart: { from: (s) => s.scoreRangeStart, tier: RISKY },
  scoreRangeEnd: { from: (s) => s.scoreRangeEnd, tier: RISKY },
  archived: { from: (s) => s.archived, tier: ARCHIVE },
};

const LEADERBOARD_LOC_FIELDS = {
  name: { from: (s) => s.name, tier: SAFE },
  formatterSuffix: { from: (s) => s.suffix, tier: SAFE },
  formatterSuffixSingular: { from: (s) => s.suffixSingular ?? s.suffix, tier: SAFE },
  description: { from: (s) => s.description, tier: SAFE },
  formatterOverride: { from: (s) => s.formatterOverride, tier: RISKY },
};

const ACHIEVEMENT_FIELDS = {
  referenceName: { from: (s) => s.referenceName, tier: SAFE },
  showBeforeEarned: { from: (s) => s.showBeforeEarned, tier: SAFE },
  points: { from: (s) => s.points, tier: RISKY },
  repeatable: { from: (s) => s.repeatable, tier: RISKY },
  archived: { from: (s) => s.archived, tier: ARCHIVE },
};

const ACHIEVEMENT_LOC_FIELDS = {
  name: { from: (s) => s.name, tier: SAFE },
  beforeEarnedDescription: { from: (s) => s.before ?? s.description, tier: SAFE },
  afterEarnedDescription: { from: (s) => s.after ?? s.description, tier: SAFE },
};

/// Loose equality for ASC attribute values: null/undefined/"" are all "unset",
/// and numeric score-range bounds come back as strings often enough to matter.
function same(a, b) {
  const norm = (v) => (v === null || v === undefined || v === '' ? null : v);
  const x = norm(a), y = norm(b);
  if (x === null || y === null) return x === y;
  if (typeof x === 'number' || typeof y === 'number') return Number(x) === Number(y);
  return String(x) === String(y);
}

/// Compare a spec against an entity's current ASC attributes.
/// → [{ key, from, to, tier }] for every declared field that drifted.
function diffAttrs(fields, spec, current) {
  const out = [];
  for (const [key, f] of Object.entries(fields)) {
    const want = f.from(spec);
    if (want === undefined) continue; // not declared → ASC keeps its value
    if (same(current?.[key], want)) continue;
    out.push({ key, from: current?.[key], to: want, tier: f.tier });
  }
  return out;
}

const show = (v) => (v === null || v === undefined || v === '' ? '(unset)' : JSON.stringify(v));

/// Split drift into what this invocation may apply and what it must refuse,
/// log every line either way, and PATCH the allowed set unless dry-running.
/// Returns { applied, blocked } counts.
async function applyChanges(api, type, id, changes, opts, log, label) {
  const allow = (t) => t === SAFE
    || (t === RISKY && opts.allowRisky)
    || (t === ARCHIVE && opts.allowArchive);
  const ok = changes.filter((c) => allow(c.tier));
  const no = changes.filter((c) => !allow(c.tier));
  for (const c of ok) log(`   ↳ ${label}${c.key}: ${show(c.from)} → ${show(c.to)}`);
  for (const c of no) {
    const flag = c.tier === ARCHIVE ? '--allow-archive' : '--allow-risky';
    log(`   ⚠ ${label}${c.key}: ${show(c.from)} → ${show(c.to)}  (${c.tier} — needs ${flag}, skipped)`);
  }
  if (ok.length && !opts.dryRun) {
    const attributes = Object.fromEntries(ok.map((c) => [c.key, c.to]));
    await api.patch(`/v1/${type}/${id}`, { data: { type, id, attributes } });
  }
  return { applied: ok.length, blocked: no.length };
}

/// Tally across a sync run, so the command can print one honest summary and
/// tell the user whether anything was actually withheld.
// `live`/`notLive` are deliberately part of the same tally as created/updated:
// a run that reports "34 already matching" while notLive is 34 is a FAILED run,
// and keeping the two numbers in one struct makes that impossible to print
// separately by accident.
const newTally = () => ({ created: 0, updated: 0, unchanged: 0, changes: 0, blocked: 0, live: 0, staged: 0, notLive: 0 });
function fold(tally, r) {
  tally.changes += r.applied; tally.blocked += r.blocked;
  return tally;
}

/// Report entities that exist on ASC but the spec no longer declares.
///
/// Rocket does NOT touch these — dropping an entry from gamecenter.json is not
/// a delete instruction, and deleting a leaderboard strands player history.
/// But silently ignoring them is how you end up with retired boards still
/// showing in the Game Center overlay, so they're always named. The supported
/// way to retire one is to keep it in the spec with `"archived": true` and run
/// with --allow-archive (archiving stops new submissions but leaves existing
/// entries visible to players who have one).
function reportOrphans(have, specs, label, log) {
  const declared = new Set(specs.map((s) => s.id));
  const orphans = Object.keys(have).filter((v) => !declared.has(v) && !have[v].attributes?.archived);
  if (!orphans.length) return;
  log(`! ${orphans.length} ${label}(s) on ASC but not in gamecenter.json — left untouched:`);
  for (const v of orphans) log(`   ? ${v}`);
  log('   (to retire one: keep it in the spec with "archived": true, run --allow-archive)');
}

/// A header line that prints at most once, and only if something under it
/// actually has something to say. Lets entity drift and localization drift
/// share one `~ leaderboard <id>` heading without printing it for no-ops.
function lazyHeader(log, line) {
  let done = false;
  return () => { if (!done) { done = true; log(line); } };
}

export async function syncLeaderboards(api, detailId, specs, locale, log, opts = {}, tally = newTally()) {
  const have = await existingEntities(api, detailId, 'gameCenterLeaderboards');
  for (const s of specs) {
    const cur = have[s.id];
    let id = cur?.id;
    if (!id) {
      if (opts.dryRun) {
        log(`+ leaderboard ${s.id} (would create)`);
        tally.created++;
        continue; // no id yet — nothing to localize against
      }
      const r = await api.post('/v1/gameCenterLeaderboards', {
        data: {
          type: 'gameCenterLeaderboards',
          attributes: {
            referenceName: s.referenceName,
            vendorIdentifier: s.id,
            defaultFormatter: s.formatter || 'INTEGER',
            submissionType: s.submissionType || 'BEST_SCORE',
            scoreSortType: s.sort || 'DESC',
          },
          relationships: { gameCenterDetail: { data: { type: 'gameCenterDetails', id: detailId } } },
        },
      });
      id = r.data.id;
      log(`✓ leaderboard ${s.id} (created)`);
      tally.created++;
    } else {
      const header = lazyHeader(log, `~ leaderboard ${s.id}`);
      const changes = diffAttrs(LEADERBOARD_FIELDS, s, cur.attributes);
      if (changes.length) {
        header();
        fold(tally, await applyChanges(api, 'gameCenterLeaderboards', id, changes, opts, log, ''));
      }
      const locTouched = await convergeLocalization(api, LEADERBOARD_LOC(s), id, s, locale, log, opts, tally, header);
      if (changes.length || locTouched) tally.updated++;
      else { log(`· leaderboard ${s.id} (exists)`); tally.unchanged++; }
      continue;
    }
    await convergeLocalization(api, LEADERBOARD_LOC(s), id, s, locale, log, opts, tally);
  }
  reportOrphans(have, specs, 'leaderboard', log);
  return tally;
}

const LEADERBOARD_LOC = (s) => ({
  plural: 'gameCenterLeaderboards',
  relType: 'gameCenterLeaderboard',
  locType: 'gameCenterLeaderboardLocalizations',
  fields: LEADERBOARD_LOC_FIELDS,
  createAttrs: {
    name: s.name,
    formatterSuffix: s.suffix || '',
    formatterSuffixSingular: s.suffixSingular || s.suffix || '',
  },
});

export async function syncAchievements(api, detailId, specs, locale, log, opts = {}, tally = newTally()) {
  const have = await existingEntities(api, detailId, 'gameCenterAchievements');
  for (const s of specs) {
    const cur = have[s.id];
    let id = cur?.id;
    if (!id) {
      if (opts.dryRun) { log(`+ achievement ${s.id} (would create)`); tally.created++; continue; }
      const r = await api.post('/v1/gameCenterAchievements', {
        data: {
          type: 'gameCenterAchievements',
          attributes: {
            referenceName: s.referenceName,
            vendorIdentifier: s.id,
            points: s.points,
            showBeforeEarned: s.showBeforeEarned ?? true,
            repeatable: s.repeatable ?? false,
          },
          relationships: { gameCenterDetail: { data: { type: 'gameCenterDetails', id: detailId } } },
        },
      });
      id = r.data.id;
      log(`✓ achievement ${s.id} (created)`);
      tally.created++;
    } else {
      const header = lazyHeader(log, `~ achievement ${s.id}`);
      const changes = diffAttrs(ACHIEVEMENT_FIELDS, s, cur.attributes);
      if (changes.length) {
        header();
        fold(tally, await applyChanges(api, 'gameCenterAchievements', id, changes, opts, log, ''));
      }
      const locTouched = await convergeLocalization(api, ACHIEVEMENT_LOC(s), id, s, locale, log, opts, tally, header);
      if (changes.length || locTouched) tally.updated++;
      else { log(`· achievement ${s.id} (exists)`); tally.unchanged++; }
      continue;
    }
    await convergeLocalization(api, ACHIEVEMENT_LOC(s), id, s, locale, log, opts, tally);
  }
  reportOrphans(have, specs, 'achievement', log);
  return tally;
}

const ACHIEVEMENT_LOC = (s) => ({
  plural: 'gameCenterAchievements',
  relType: 'gameCenterAchievement',
  locType: 'gameCenterAchievementLocalizations',
  fields: ACHIEVEMENT_LOC_FIELDS,
  createAttrs: {
    name: s.name,
    beforeEarnedDescription: s.before || s.description,
    afterEarnedDescription: s.after || s.description,
  },
});

// ---- challenges ------------------------------------------------------------
// The iOS 26 Challenges system (GKChallengeDefinition). Each challenge is a
// LEADERBOARD-type definition tied to one of the app's leaderboards, with a
// version + localization (the version ships with the next app submission —
// the standalone release endpoint is deprecated). Spec entry:
//   { id, referenceName, leaderboard: "<leaderboard vendor id>",
//     repeatable?, name, description? }

const CHALLENGE_FIELDS = {
  referenceName: { from: (s) => s.referenceName, tier: SAFE },
  repeatable: { from: (s) => s.repeatable, tier: RISKY },
  archived: { from: (s) => s.archived, tier: ARCHIVE },
};
const CHALLENGE_LOC_FIELDS = {
  name: { from: (s) => s.name, tier: SAFE },
  description: { from: (s) => s.description, tier: SAFE },
};

export async function syncChallenges(api, detailId, specs, locale, log, opts = {}, tally = newTally()) {
  const have = await existingEntities(api, detailId, 'gameCenterChallenges');
  const boards = await existingByVendorId(api, detailId, 'gameCenterLeaderboards');
  for (const s of specs) {
    const cur = have[s.id];
    let id = cur?.id;
    let header = () => {};
    let touched = false;
    if (id) {
      header = lazyHeader(log, `~ challenge ${s.id}`);
      const changes = diffAttrs(CHALLENGE_FIELDS, s, cur.attributes);
      if (changes.length) {
        header();
        fold(tally, await applyChanges(api, 'gameCenterChallenges', id, changes, opts, log, ''));
        touched = true;
      }
      // the exists/updated tally is settled after the localization diff below,
      // since a rename shows up there and not on the challenge itself
    }
    else {
      const boardId = boards[s.leaderboard];
      if (!boardId) { log(`! challenge ${s.id}: leaderboard "${s.leaderboard}" not on ASC — sync leaderboards first`); continue; }
      if (opts.dryRun) { log(`+ challenge ${s.id} (would create)`); tally.created++; continue; }
      const r = await api.post('/v1/gameCenterChallenges', {
        data: {
          type: 'gameCenterChallenges',
          attributes: {
            referenceName: s.referenceName,
            vendorIdentifier: s.id,
            challengeType: 'LEADERBOARD',
            repeatable: s.repeatable ?? true,
          },
          relationships: {
            gameCenterDetail: { data: { type: 'gameCenterDetails', id: detailId } },
            leaderboardV2: { data: { type: 'gameCenterLeaderboards', id: boardId } },
          },
        },
      });
      id = r.data.id;
      log(`✓ challenge ${s.id} (created)`);
      tally.created++;
    }
    // Ensure the challenge has a version (player-facing name/description hang
    // off the version, mirroring how ASC versions challenge content).
    const versions = await api.get(`/v1/gameCenterChallenges/${id}/versions?limit=50`);
    let versionId = (versions.data || []).at(-1)?.id;
    if (!versionId) {
      if (opts.dryRun) { log('   ↳ version (would create)'); continue; }
      const created = await api.post('/v1/gameCenterChallengeVersions', {
        data: {
          type: 'gameCenterChallengeVersions',
          relationships: { challenge: { data: { type: 'gameCenterChallenges', id } } },
        },
      });
      versionId = created.data.id;
      log('   ↳ version');
    }
    const locs = await api.get(`/v1/gameCenterChallengeVersions/${versionId}/localizations?limit=50`);
    const curLoc = (locs.data || []).find((o) => o.attributes?.locale === locale);
    if (!curLoc) {
      if (opts.dryRun) { log(`   ↳ ${locale} localization (would create)`); continue; }
      await api.post('/v1/gameCenterChallengeLocalizations', {
        data: {
          type: 'gameCenterChallengeLocalizations',
          attributes: { locale, name: s.name, description: s.description || null },
          relationships: { version: { data: { type: 'gameCenterChallengeVersions', id: versionId } } },
        },
      });
      log(`   ↳ ${locale} localization`);
      continue;
    }
    // A challenge version that already shipped with a submitted app version can
    // be frozen by ASC. Report the refusal instead of aborting the whole sync.
    const locChanges = diffAttrs(CHALLENGE_LOC_FIELDS, s, curLoc.attributes);
    if (locChanges.length) {
      header();
      touched = true;
      try {
        fold(tally, await applyChanges(api, 'gameCenterChallengeLocalizations', curLoc.id, locChanges, opts, log, `${locale} `));
      } catch (e) {
        log(`   ! ${locale} localization not editable: ${e.message.split('\n')[0]}`);
      }
    }
    if (cur) {
      if (touched) tally.updated++;
      else { log(`· challenge ${s.id} (exists)`); tally.unchanged++; }
    }
  }
  return tally;
}

// ---- releases (publishing) -------------------------------------------------
// See the RELEASES note at the top of this file for the measured contract.

// kind key → the bits the release endpoints need. `rel` is the name of the
// relationship the release resource uses to point back at the entity.
export const RELEASE_KIND = {
  leaderboards: {
    plural: 'gameCenterLeaderboards',
    releaseType: 'gameCenterLeaderboardReleases',
    rel: 'gameCenterLeaderboard',
    label: 'leaderboard',
  },
  achievements: {
    plural: 'gameCenterAchievements',
    releaseType: 'gameCenterAchievementReleases',
    rel: 'gameCenterAchievement',
    label: 'achievement',
  },
};

// Publish state, in the only vocabulary that matters downstream.
export const LIVE = 'live';         // visible to players now
export const STAGED = 'staged';     // will go live when the app version ships
export const UNSTAGED = 'unstaged'; // draft — the actual bug condition
export const UNKNOWN = 'unknown';   // could not read — never counts as OK

/// Read an entity's publish state from its VERSION (on /v2/), falling back to
/// its release records for the one ambiguous case.
///
/// PREPARE_FOR_SUBMISSION is ambiguous on its own: a draft with a release
/// record is already staged (creating the release does not immediately flip
/// the version state), a draft without one is not. So that case, and only that
/// case, also reads `releases`.
///
/// A read failure returns UNKNOWN, never LIVE/STAGED — the audit must not go
/// green on a network hiccup.
async function publishState(api, plural, entityId) {
  let state;
  try {
    const v = await api.get(`/v2/${plural}/${entityId}/versions?limit=20`);
    // Newest version wins; an entity re-versioned for an edit reports the edit.
    state = (v.data || []).at(-1)?.attributes?.state;
  } catch {
    return UNKNOWN;
  }
  if (!state) return UNKNOWN;
  if (state === 'LIVE') return LIVE;
  if (state !== 'PREPARE_FOR_SUBMISSION') return STAGED; // READY_FOR_REVIEW et al
  try {
    const r = await api.get(`/v1/${plural}/${entityId}/releases?limit=1`);
    return (r.data || []).length > 0 ? STAGED : UNSTAGED;
  } catch {
    return UNKNOWN;
  }
}

// The two 409s that mean completely different things. Keep them apart: the
// first is "you are too late, ship a new version"; the second is "there was
// nothing to do". Conflating them sent one investigation down a dead end.
const NO_EDITABLE_APP_VERSION = /no editable Game Center enabled versions/i;
const VERSION_NOT_MODIFIABLE = /unmodifiable (Leaderboard|Achievement)Version/i;
const RELEASE_ALREADY_EXISTS = /Release already exists/i;

/// Audit the publish state of every declared entity. Read-only — safe to call
/// from any command, including submit. Archived entities are excluded: they are
/// retired on purpose and publishing one would put a dead board back in front
/// of players.
///
/// → { live: [id], staged: [id], unstaged: [id], missing: [id], unknown: [id] }
/// Only `unstaged`, `missing` and `unknown` are problems. `staged` is the
/// correct state for content shipping with the next app version.
export async function auditReleases(api, detailId, which, specs) {
  const k = RELEASE_KIND[which];
  const have = await existingEntities(api, detailId, k.plural);
  const out = { live: [], staged: [], unstaged: [], missing: [], unknown: [] };
  for (const s of specs) {
    if (s.archived) continue;
    const cur = have[s.id];
    if (!cur) { out.missing.push(s.id); continue; }
    out[await publishState(api, k.plural, cur.id)].push(s.id);
  }
  return out;
}

/// Publish every declared, non-archived entity that is still a draft.
///
/// Version state is read FIRST, so entities that are already LIVE or already
/// STAGED are left alone rather than being POSTed at and 409'd. Each entity is
/// attempted independently: an earlier failure must never suppress later ones
/// (an earlier version of this function short-circuited on the first error and
/// reported five untried boards as failures).
///
/// Returns { published, live, staged, unstaged, blocked }. `blocked` is set
/// only for the app-version precondition — the one condition that is genuinely
/// fatal for the whole run and needs explaining rather than retrying.
export async function syncReleases(api, detailId, which, specs, log, opts = {}, tally = newTally()) {
  const k = RELEASE_KIND[which];
  const have = await existingEntities(api, detailId, k.plural);
  let published = 0, blocked = null;
  const count = (state) => {
    if (state === LIVE) tally.live++;
    else if (state === STAGED) tally.staged++;
    else tally.notLive++;
  };
  for (const s of specs) {
    if (s.archived) continue; // retired on purpose — never republish
    const cur = have[s.id];
    if (!cur) { log(`· ${k.label} ${s.id} (no entity yet — nothing to publish)`); tally.notLive++; continue; }

    const state = await publishState(api, k.plural, cur.id);
    if (state === LIVE) { log(`· ${k.label} ${s.id} (already live)`); tally.live++; continue; }
    if (state === STAGED) { log(`· ${k.label} ${s.id} (staged — ships with the next app release)`); tally.staged++; continue; }
    if (state === UNKNOWN) { log(`? ${k.label} ${s.id} (publish state unreadable — treating as NOT published)`); tally.notLive++; continue; }

    if (opts.dryRun) { log(`+ ${k.label} ${s.id} (draft, not staged — would publish)`); tally.notLive++; continue; }
    if (blocked) { tally.notLive++; continue; } // app-version door is shut for everything

    try {
      await api.post(`/v1/${k.releaseType}`, {
        data: {
          type: k.releaseType,
          relationships: {
            gameCenterDetail: { data: { type: 'gameCenterDetails', id: detailId } },
            [k.rel]: { data: { type: k.plural, id: cur.id } },
          },
        },
      });
      log(`✓ ${k.label} ${s.id} (published — staged for the next app release)`);
      published++; tally.staged++;
    } catch (e) {
      const msg = e.message.split('\n')[0];
      if (NO_EDITABLE_APP_VERSION.test(msg)) {
        // Fatal for the whole run: nothing can be released without an editable
        // app version. Record it once and stop attempting.
        blocked = msg; tally.notLive++;
      } else if (RELEASE_ALREADY_EXISTS.test(msg) || VERSION_NOT_MODIFIABLE.test(msg)) {
        // Benign: something already staged/released it between our read and
        // our write, or the version moved on. Re-read rather than guess.
        const now = await publishState(api, k.plural, cur.id);
        log(`· ${k.label} ${s.id} (already ${now})`);
        count(now);
      } else {
        log(`! ${k.label} ${s.id} not published: ${msg}`);
        tally.notLive++;
      }
    }
  }
  return { published, live: tally.live, staged: tally.staged, unstaged: tally.notLive, blocked };
}

// ---- images ----------------------------------------------------------------
// ASC needs a 512×512 image per leaderboard/achievement (attached to its
// localization) before the Game Center config can be submitted. Same
// reserve → PUT upload-operations → commit(uploaded:true) flow as screenshots.

const KIND = {
  leaderboards: {
    plural: 'gameCenterLeaderboards',
    locType: 'gameCenterLeaderboardLocalizations',
    imagesType: 'gameCenterLeaderboardImages',
    relType: 'gameCenterLeaderboardLocalization',
    imageRel: 'gameCenterLeaderboardImage',
  },
  achievements: {
    plural: 'gameCenterAchievements',
    locType: 'gameCenterAchievementLocalizations',
    imagesType: 'gameCenterAchievementImages',
    relType: 'gameCenterAchievementLocalization',
    imageRel: 'gameCenterAchievementImage',
  },
};

/// Upload a `<id>.png` from `imagesDir` for each spec entry that doesn't already
/// have an image. `which` is 'leaderboards' | 'achievements'.
export async function syncImages(api, detailId, specs, locale, imagesDir, which, log, opts = {}) {
  const k = KIND[which];
  const have = await existingByVendorId(api, detailId, k.plural);
  for (const s of specs) {
    const entityId = have[s.id];
    if (!entityId) { log(`· image ${s.id} (no entity yet)`); continue; }
    const file = join(imagesDir, `${s.id}.png`);
    if (!existsSync(file)) { log(`· image ${s.id} (no file)`); continue; }

    const loc = await api.get(`/v1/${k.plural}/${entityId}/localizations`);
    const locId = (loc.data || []).find((o) => o.attributes?.locale === locale)?.id;
    if (!locId) { log(`· image ${s.id} (no ${locale} localization)`); continue; }

    // Idempotent: skip if a COMPLETE image is already attached. A dangling
    // record from an interrupted upload (not COMPLETE) is deleted + redone.
    try {
      const cur = await api.get(`/v1/${k.locType}/${locId}/${k.imageRel}`);
      if (cur?.data?.id) {
        const state = cur.data.attributes?.assetDeliveryState?.state;
        // Already uploaded (COMPLETE) or still processing on Apple's side
        // (UPLOAD_COMPLETE) → leave it. Only a stuck/failed reservation is redone.
        if (state === 'COMPLETE' || state === 'UPLOAD_COMPLETE') { log(`· image ${s.id} (exists)`); continue; }
        await api.del(`/v1/${k.imagesType}/${cur.data.id}`);
        log(`· image ${s.id} (replacing incomplete)`);
      }
    } catch { /* none yet */ }

    if (opts.dryRun) { log(`+ image ${s.id} (would upload)`); continue; }
    const buf = await readFile(file);
    const reservation = await api.post(`/v1/${k.imagesType}`, {
      data: {
        type: k.imagesType,
        attributes: { fileName: `${s.id}.png`, fileSize: buf.length },
        relationships: { [k.relType]: { data: { type: k.locType, id: locId } } },
      },
    });
    const imageId = reservation.data.id;
    for (const op of reservation.data.attributes.uploadOperations || []) {
      const headers = {};
      for (const h of op.requestHeaders || []) headers[h.name] = h.value;
      const slice = buf.subarray(op.offset, op.offset + op.length);
      const res = await fetch(op.url, { method: op.method, headers, body: slice });
      if (!res.ok) throw new Error(`upload PUT ${s.id}.png → ${res.status}`);
    }
    // GC images commit with just `uploaded: true` (no sourceFileChecksum,
    // unlike app screenshots).
    await api.patch(`/v1/${k.imagesType}/${imageId}`, {
      data: { type: k.imagesType, id: imageId, attributes: { uploaded: true } },
    });
    log(`✓ image ${s.id} (uploaded)`);
  }
}

/// Upload a `<id>.png` from `imagesDir` as each challenge's *default image*
/// (attached to the latest gameCenterChallengeVersion — ASC also allows
/// per-localization images, but the version default covers every locale).
/// Same reserve → PUT → commit(uploaded:true) flow as syncImages above.
/// NOTE: challenge images are NOT 512×512 — ASC requires 3840×2160 (16:9),
/// RGB, no transparency (512² uploads "succeed" then FAIL asset processing
/// with IMAGE_INCORRECT_DIMENSIONS).
export async function syncChallengeImages(api, detailId, specs, imagesDir, log, opts = {}) {
  const have = await existingByVendorId(api, detailId, 'gameCenterChallenges');
  for (const s of specs) {
    const challengeId = have[s.id];
    if (!challengeId) { log(`· image ${s.id} (no challenge yet)`); continue; }
    const file = join(imagesDir, `${s.id}.png`);
    if (!existsSync(file)) { log(`· image ${s.id} (no file)`); continue; }

    const versions = await api.get(`/v1/gameCenterChallenges/${challengeId}/versions?limit=50`);
    const versionId = (versions.data || []).at(-1)?.id;
    if (!versionId) { log(`· image ${s.id} (no version — sync challenges first)`); continue; }

    // Idempotent: keep a COMPLETE/processing default image; redo a stuck one.
    try {
      const cur = await api.get(`/v1/gameCenterChallengeVersions/${versionId}/defaultImage`);
      if (cur?.data?.id) {
        const state = cur.data.attributes?.assetDeliveryState?.state;
        if (state === 'COMPLETE' || state === 'UPLOAD_COMPLETE') { log(`· image ${s.id} (exists)`); continue; }
        await api.del(`/v1/gameCenterChallengeImages/${cur.data.id}`);
        log(`· image ${s.id} (replacing incomplete)`);
      }
    } catch { /* none yet */ }

    if (opts.dryRun) { log(`+ image ${s.id} (would upload)`); continue; }
    const buf = await readFile(file);
    const reservation = await api.post('/v1/gameCenterChallengeImages', {
      data: {
        type: 'gameCenterChallengeImages',
        attributes: { fileName: `${s.id}.png`, fileSize: buf.length },
        relationships: { version: { data: { type: 'gameCenterChallengeVersions', id: versionId } } },
      },
    });
    const imageId = reservation.data.id;
    for (const op of reservation.data.attributes.uploadOperations || []) {
      const headers = {};
      for (const h of op.requestHeaders || []) headers[h.name] = h.value;
      const slice = buf.subarray(op.offset, op.offset + op.length);
      const res = await fetch(op.url, { method: op.method, headers, body: slice });
      if (!res.ok) throw new Error(`upload PUT ${s.id}.png → ${res.status}`);
    }
    await api.patch(`/v1/gameCenterChallengeImages/${imageId}`, {
      data: { type: 'gameCenterChallengeImages', id: imageId, attributes: { uploaded: true } },
    });
    log(`✓ image ${s.id} (uploaded)`);
  }
}

/// Create the declared locale's localization if it's missing, else PATCH it
/// toward the spec. This is where a RENAME happens: display names are per
/// locale, so `name` lives here, not on the entity.
///
/// ONLY the declared locale is touched. Any other locale already in ASC (a
/// translation added by hand, or by a localization vendor) is left exactly as
/// it is — the spec declares one locale, which is not a claim that every other
/// locale should be deleted or overwritten.
async function convergeLocalization(api, kind, entityId, spec, locale, log, opts, tally, header = () => {}) {
  if (!entityId) return false; // dry-run create — the entity doesn't exist yet
  const existing = await api.get(`/v1/${kind.plural}/${entityId}/localizations?limit=50`);
  const cur = (existing.data || []).find((o) => o.attributes?.locale === locale);
  if (!cur) {
    if (opts.dryRun) { log(`   ↳ ${locale} localization (would create)`); return true; }
    await api.post(`/v1/${kind.locType}`, {
      data: {
        type: kind.locType,
        attributes: { locale, ...kind.createAttrs },
        relationships: { [kind.relType]: { data: { type: kind.plural, id: entityId } } },
      },
    });
    log(`   ↳ ${locale} localization`);
    return true;
  }
  const changes = diffAttrs(kind.fields, spec, cur.attributes);
  if (!changes.length) return false;
  header();
  const r = await applyChanges(api, kind.locType, cur.id, changes, opts, log, `${locale} `);
  if (tally) fold(tally, r);
  return r.applied > 0 || r.blocked > 0;
}
