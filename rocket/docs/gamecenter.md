# Game Center — `rocket gamecenter <app>` (alias `gc`)

> Source of truth: `lib/gamecenter.mjs`, `rocket.mjs` `cmdGameCenter`.

Drop an `AppStore/gamecenter.json` in the app repo and Rocket creates every
leaderboard, achievement, and challenge (with localizations) on the app's
GameCenterDetail via the ASC API, then uploads their images from
`AppStore/gamecenter-images/`.

**Idempotent and converging**: every sync is GET-first. Missing entities are
created; entities that already exist are **diffed against the JSON and PATCHed
where they drifted**, so `gamecenter.json` is the source of truth rather than
just a seed. Entities are matched by `vendorIdentifier` (your `id`).

This is how you **rename** a leaderboard or achievement: edit `name` in the
JSON and re-run. The player-facing display name is a localized field, so a
rename is a PATCH of the localization — see [Renaming](#renaming) below.

```
rocket gc <app> --dry-run          # print the diff + not-live report, write nothing
rocket gc <app>                    # apply the safe half of the diff, then PUBLISH
rocket gc <app> --allow-risky      # also apply score-reinterpreting drift
rocket gc <app> --allow-archive    # also apply archived = true
```

> **Creating an entity does not publish it.** A leaderboard or achievement is a
> draft until a *release* stages it, and releases can only be created while an
> app version is still editable. Liveness is read from the entity's **version
> state** on the `/v2/` namespace — *not* from whether it has a release record.
> See [Releases and version state](#releases-and-version-state--configured-is-not-visible-to-players);
> this is the easiest part of Game Center to get wrong.

## Releases and version state — "configured" is not "visible to players"

**Read this section before shipping a game.** Every leaderboard and achievement
carries its own **version object**, and that version's `state` is the
authoritative answer to "can players see this?". It lives on the **`/v2/`**
namespace — there is no `versions` relationship under `/v1/`, which is exactly
why this is easy to miss:

```
GET /v2/gameCenterLeaderboards/{id}/versions   → gameCenterLeaderboardVersions
GET /v2/gameCenterAchievements/{id}/versions   → gameCenterAchievementVersions
     attributes: { version: <int>, state: <STATE> }
```

| `state` | Meaning | Rocket calls it |
|---|---|---|
| `PREPARE_FOR_SUBMISSION` | draft — not attached to any submission | **unstaged** (the bug) |
| `READY_FOR_REVIEW` | staged; goes live when the app version ships | staged |
| `LIVE` | visible to players right now | live |

Publishing a draft means creating a **release**:

```
POST /v1/gameCenterLeaderboardReleases  { gameCenterDetail, gameCenterLeaderboard }
POST /v1/gameCenterAchievementReleases  { gameCenterDetail, gameCenterAchievement }
```

Both relationships are required. A release can only be created against a
`PREPARE_FOR_SUBMISSION` version; against a `LIVE` or `READY_FOR_REVIEW` one ASC
returns 409 `unmodifiable LeaderboardVersion`. **That 409 is not a failure** — it
means the entity is already live or already staged. Rocket reads version state
first and only posts a release for a genuine draft, so it should never provoke
that error.

### Do NOT use "has a release record" as the liveness test

It is wrong in both directions:

- A long-shipped board can be `state=LIVE` with **zero** release records.
  Counting releases reports it as dead.
- A staged achievement has a release record whose own `live` attribute is
  `false`. Counting releases reports it as live; it is only *staged*.

`gameCenterLeaderboardReleases` does expose a `live` boolean, and the detail
exposes readable collections (`leaderboardReleases`, `achievementReleases`) —
but version state is the signal that answers the real question.

The failure to watch for: new achievements and boards sit in
`PREPARE_FOR_SUBMISSION` with no release records, so they never enter the
submission pipeline and ship invisible.

### You cannot publish onto a shipped version

A separate and genuinely different 409: a release needs an app version that is
still **editable and Game Center enabled**. With everything `READY_FOR_SALE`:

```
App with id 'X' has no editable Game Center enabled versions. Thus, no Game
Center resources are currently able to be attached to this app.
```

Do not confuse the two 409s. `no editable Game Center enabled versions` means
*you are too late, draft a new version*. `unmodifiable …Version` means *there
was nothing to do*. Rocket reports them separately.

So the ordering is load-bearing:

```
rocket draft <app> <version>     # an editable version must exist FIRST
rocket gc <app>                  # converges + publishes drafts
rocket submit <app> <version>    # refuses if anything is still a draft
```

The summary always reports all three states:

```
▸ 0 created · 0 updated · 34 already matching
▸ 3 live · 22 staged for next release · 0 NOT published
```

A live run that leaves anything unpublished **exits non-zero**.

Archived entities (`"archived": true`) are deliberately **excluded** from
publishing — they are retired, and releasing one would put a dead board back in
front of players.

### The submit gate

`rocket submit` refuses to submit an app whose `gamecenter.json` declares
entities that are missing from ASC, still drafts, or whose state cannot be read:

```
✗ 22 Game Center entity(ies) would ship invisible:
    achievements: mygame.achievement.first_clear — draft, not staged for any release
    ...
✗ Fix: rocket gc MyGame
✗ Then re-run submit. To ship anyway: --allow-unpublished-gc
```

`live` and `staged` both pass — staged is exactly what content shipping with
this version should look like. An advisory checklist item is not enough to
catch this, so the gate is mechanical.
A failure to *read* state is treated as a failure, never a pass.

## The diff, and what Rocket will and won't apply

Not every mutable field is equally safe to flip on a shipped game, so drift is
classified into three tiers. Everything is *reported*; only the safe tier is
*applied* without a flag.

| Tier | Fields | Applied |
|---|---|---|
| **safe** | `referenceName`, `visibility`, and all localized copy — `name`, `beforeEarnedDescription`, `afterEarnedDescription`, `formatterSuffix`, `formatterSuffixSingular`, `description`, plus `showBeforeEarned` | by default |
| **risky** | `defaultFormatter`, `formatterOverride`, `submissionType`, `scoreSortType`, `scoreRangeStart`/`End`, recurrence fields, `points`, `repeatable` | `--allow-risky` |
| **archive** | `archived: true` | `--allow-archive` |

"Risky" means the change **reinterprets data players have already posted**:

- Flipping `scoreSortType` on a fastest-time board turns its leaders into its
  laggards — the stored scores don't move, the ranking inverts.
- Changing `defaultFormatter` re-renders existing scores (an integer board
  read as `ELAPSED_TIME_CENTISECOND` shows nonsense times).
- Changing an achievement's `points` silently restates the Game Center score
  of every player who already earned it.
- Narrowing `scoreRangeStart`/`End` can invalidate scores already in range.

Withheld changes are printed with a `⚠` and the flag that would apply them,
and the run ends with a count, so nothing is silently dropped:

```
  ~ leaderboard mygame.rankings
     ⚠ defaultFormatter: (unset) → "INTEGER"  (risky — needs --allow-risky, skipped)
⚠ 1 change(s) withheld — they reinterpret posted scores or retire an entity.
```

**Rocket never deletes a leaderboard, achievement, or challenge, and never
clears posted scores. There is no flag for those** — do it in the ASC web UI
if you truly mean it. `--allow-archive` is as destructive as the CLI gets, and
archiving is reversible in a way that deletion is not.

### Retiring an entity, and the orphan report

Deleting an entry from `gamecenter.json` does **not** remove it from ASC —
Rocket has no delete path, because deleting a leaderboard strands the player
history attached to it. Instead, entities that exist on ASC but the spec no
longer declares are **reported and left alone**:

```
  ! 8 leaderboard(s) on ASC but not in gamecenter.json — left untouched:
     ? mygame.arcade.alpha.best_score
     ? mygame.arcade.alpha.best_time
     …
     (to retire one: keep it in the spec with "archived": true, run --allow-archive)
```

So the supported way to retire a board is to **keep it in the spec** and mark
it archived:

```json
{ "id": "mygame.arcade.beta.best_score", "referenceName": "…", "name": "…",
  "archived": true }
```

then `rocket gc <app> --allow-archive`. Archiving stops new submissions but
leaves existing entries visible to players who already have one — which is why
it's the recommended retirement, and deletion isn't offered at all. Already
archived entities are omitted from the orphan report.

### Undeclared fields are left alone

A field the JSON doesn't declare is never written. If your spec omits `sort`,
Rocket will not push its `DESC` create-time default onto an existing board
that ASC has set to `ASC`. Only declared fields participate in the diff — the
create-time defaults in the table below apply **only** to entities Rocket is
creating for the first time.

## Renaming

A rename is `name` drift on the **localization**, since display names are per
locale. Rocket reports it as such:

```
  ~ leaderboard mygame.best_score
     ↳ referenceName: "Best Score" → "Classic - Best Score"
     ↳ en-US name: "Best Score" → "Classic - Best Score"
```

`referenceName` is the ASC-internal label (what you see in the web UI's list)
and `name` is what players see in the Game Center overlay. They're independent
fields; the JSON usually sets both to the same string.

**Renaming does not reset scores or achievement progress.** The entity keeps
its `vendorIdentifier`, and all player data hangs off that identity, not off
the display name.

### `id` is immutable — changing it is not a rename

`vendorIdentifier` (your `id`) and a localization's `locale` are **rejected by
ASC on update**. Sending either one, *even at its current value*, returns:

```
409 An attribute in the provided entity is not allowed for this request:
    The attribute 'vendorIdentifier' can not be included in a 'UPDATE' operation
```

So changing `id` in `gamecenter.json` does **not** rename anything — it
creates a **new, empty** leaderboard and orphans the old one (with all its
scores) on ASC. The diff honestly reports that as a create (`+ leaderboard …
(would create)`), which is your cue to check whether you meant it. Since the
ids must also match the app's Swift constants exactly, treat `id` as
permanent once shipped.

### Other locales are never clobbered

The spec declares one `locale`, and Rocket touches **only** that locale's
localization. Any other locale already on ASC — a translation added by hand or
by a localization vendor — is left exactly as it is. A single-locale
`gamecenter.json` is not a claim that every other locale should be deleted.

## Submissions in flight

Game Center config rides along with an app version's submission, so writing to
it while a version sits in the review queue mutates what the reviewer is
looking at. Before any live write, Rocket checks for a version in
`WAITING_FOR_REVIEW` / `IN_REVIEW` / `PENDING_*` (and for an open
`reviewSubmission`) and **refuses**:

```
⚠ MyGame has a submission in flight (1.3.0 WAITING_FOR_REVIEW).
  Game Center edits can disturb a version under review.
⚠ Re-run with --dry-run to preview, or wait for the review to clear.
```

`--dry-run` still works during a submission — it prints the same warning as a
heads-up and reports the diff without writing. This is the same reasoning
behind `asc.mjs`'s `EDITABLE` set, which deliberately excludes
`WAITING_FOR_REVIEW`.

## `gamecenter.json` schema

```json
{
  "locale": "en-US",
  "leaderboards": [
    {
      "id": "mygame.best_score",
      "referenceName": "Best Score",
      "name": "Best Score",
      "formatter": "INTEGER",
      "sort": "DESC",
      "suffix": "pts",
      "suffixSingular": "pt"
    }
  ],
  "achievements": [
    {
      "id": "app.firstWin",
      "referenceName": "First Win",
      "name": "First Win",
      "points": 10,
      "description": "Win your first match.",
      "before": "Win a match.",
      "after": "You won your first match!",
      "showBeforeEarned": true,
      "repeatable": false
    }
  ],
  "challenges": [
    {
      "id": "mygame.challenge.best_score",
      "referenceName": "Best Score Challenge",
      "leaderboard": "mygame.best_score",
      "repeatable": true,
      "name": "Beat My Score",
      "description": "I cleared the board — top my score before time runs out!"
    }
  ]
}
```

Field-by-field, with the defaults the code applies:

### Leaderboards (`gameCenterLeaderboards`)

| Key | ASC attribute | Default |
|---|---|---|
| `id` | `vendorIdentifier` | required |
| `referenceName` | `referenceName` (ASC-internal) | required |
| `formatter` | `defaultFormatter` | `INTEGER` (e.g. `ELAPSED_TIME_CENTISECOND` for times) |
| `submissionType` | `submissionType` | `BEST_SCORE` |
| `sort` | `scoreSortType` | `DESC` (use `ASC` for fastest-time boards) |
| `name` | localization `name` (player-facing) | required |
| `suffix` / `suffixSingular` | localization `formatterSuffix` / `formatterSuffixSingular` | `''` / falls back to `suffix` |
| `visibility` | `visibility` | ASC's default (`SHOW_FOR_ALL`) |
| `archived` | `archived` | `false` — set `true` + `--allow-archive` to retire |

### Achievements (`gameCenterAchievements`)

| Key | ASC attribute | Default |
|---|---|---|
| `id` | `vendorIdentifier` | required |
| `referenceName` | `referenceName` | required |
| `points` | `points` | required (no default — omitting it POSTs `undefined`) |
| `showBeforeEarned` | `showBeforeEarned` | `true` |
| `repeatable` | `repeatable` | `false` |
| `name` | localization `name` | required |
| `before` / `after` | `beforeEarnedDescription` / `afterEarnedDescription` | both fall back to `description` |

### Challenges (`gameCenterChallenges` — the iOS 26 `GKChallengeDefinition` system)

Challenges are `LEADERBOARD`-type definitions tied to one of the app's
leaderboards **by vendor id** — so sync order matters: the leaderboard must
exist on ASC first (one run of `rocket gc` handles both, since leaderboards
sync before challenges; a challenge referencing a leaderboard that isn't in
the spec/on ASC is skipped with a warning).

| Key | What it becomes |
|---|---|
| `id` | `vendorIdentifier` |
| `referenceName` | ASC-internal name |
| `leaderboard` | the *vendor id* of the leaderboard it scores against (`leaderboardV2` relationship) |
| `repeatable` | default **`true`** (note: opposite default from achievements) |
| `name` / `description` | the challenge **version's** localization (player-facing copy hangs off a `gameCenterChallengeVersion`, which Rocket creates if missing) |

**Ships-with-next-submission:** Apple deprecated the standalone
challenge-release endpoint. Rocket creates the challenge + version +
localization, and that config goes live **with the app's next App Store
submission** — there is no separate "release the challenge" step, and nothing
appears to players until a build ships.

## Images

Put one PNG named `<vendorId>.png` per entry in
`AppStore/gamecenter-images/`. If the folder exists, the sync uploads images
after the entities (reserve → binary PUT upload-operations → commit
`uploaded: true` — note GC images commit *without* the `sourceFileChecksum`
that app screenshots require). If the folder is missing, Rocket creates the
entities and reminds you to add images.

### Dimension gotchas — read this twice

| Entity | Required size | Attached to |
|---|---|---|
| Leaderboard image | **512×512** | the en-US (spec `locale`) localization |
| Achievement image | **512×512** | the en-US localization |
| Challenge image | **3840×2160 — 16:9, RGB, no transparency** | the challenge version's **default image** (covers every locale) |

**ASC accepts wrong-sized challenge images and then fails silently.** A
512×512 challenge upload "succeeds" — reservation, PUT, and commit all return
200 — and only later does Apple's asset processing fail it with
`IMAGE_INCORRECT_DIMENSIONS`. Nothing errors on your side; the image just
never reaches `COMPLETE`. The 3840×2160/16:9/no-alpha spec is the fix
(see [troubleshooting](troubleshooting.md)).

Apple requires an image per entry before the Game Center config can be
*submitted*, so a green `rocket gc` run with images is a prerequisite of the
release that ships the config.

### Image idempotency

For each entry the sync checks the currently attached image's
`assetDeliveryState.state`:

- `COMPLETE` or `UPLOAD_COMPLETE` (still processing on Apple's side) →
  left alone (`· image x (exists)`).
- Anything else (a dangling reservation from an interrupted upload, or a
  processing **failure** like the dimension gotcha above) → the record is
  **deleted and re-uploaded** (`· image x (replacing incomplete)`). So fixing
  a bad image is: replace the PNG, re-run `rocket gc`.

## What a run looks like

```
▶ Game Center sync · MyGame (com.example.MyGame)
▶ 3 leaderboards
  · leaderboard mygame.best_score (exists)
  ~ leaderboard mygame.best_time
     ↳ en-US name: "Fastest Time" → "Classic - Fastest Clear"
  ✓ leaderboard mygame.best_combo (created)
     ↳ en-US localization
▶ 1 challenges
  ✓ challenge mygame.challenge.best_score (created)
     ↳ version
     ↳ en-US localization
▶ images (512×512)
  ✓ image mygame.best_combo (uploaded)
  · image mygame.best_score (exists)
▶ summary
▸ 1 created · 1 updated · 1 already matching
✓ Game Center fully synced for MyGame — leaderboards, achievements,
  challenges, and images. Ready to submit.
```

Line prefixes: `✓` created · `~` drifted, being updated · `·` already matching
· `+` would create (dry run) · `↳` an applied field change · `⚠` a withheld
one · `!` a skipped entity.

(If the app has no GameCenterDetail yet, Rocket creates it first.)

See also: [the release lifecycle](../README.md#the-release-lifecycle) ·
[troubleshooting](troubleshooting.md)
