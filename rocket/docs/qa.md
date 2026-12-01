# QA harness — `rocket qa`

> Source of truth: `qa/qa.mjs` (the whole tool, zero deps),
> `qa/test-rc.mjs` (the self-test). `rocket qa <args>` is a passthrough to
> `node qa/qa.mjs <args>`.

A reusable interactive QA checklist server for release waves. One Node file,
no npm install, no build step. You QA from your phone while the state file on
disk doubles as a **monitoring contract** that Claude reads to drive fixes —
and when an app's board goes all-green, the harness offers a
confirmation-gated **Submit** that preflights the staged draft and runs the
real `rocket submit`.

## Quick start

```sh
rocket qa                                  # serve the newest round on port 4400 (this Mac only)
rocket qa serve --lan                      # also reachable from your phone on the LAN
rocket qa serve --port 4400 --round 2026-06-release-wave
rocket qa summary [--round X]              # per-app counts + every fail/needs-change w/ notes
rocket qa rc-status [--round X]            # per-app release-candidate / submitted state
rocket qa reset --round X                  # archive state/<X>.json with a timestamp, start fresh
```

### Access

The server can submit to App Review, so it listens on `127.0.0.1` unless you pass
`--lan`, and every `/api/*` request needs a token. Rocket prints links that carry
it (`/?t=<token>`); the page keeps it in the browser and strips it from the address
bar. The token is stored in `qa/state/.qa-token` (mode 0600, gitignored) and reused
between runs, so a phone stays signed in. Delete the file and restart to rotate it,
or set `QA_TOKEN`.

Scripts and agents send it as a header:

```sh
curl -H "X-QA-Token: $(cat qa/state/.qa-token)" http://127.0.0.1:4400/api/round
```

`--lan` serves plain HTTP, so use it only on a network you trust.

`reset` requires an explicit
`--round` so a bare invocation can't wipe the wrong state. With no `--round`,
every other command uses the lexically-last directory under `checklists/` —
name rounds `YYYY-MM-…` and that's always the newest. The bundled `example`
round is the default only while it is the only one.

### The phone UI

Dark-theme single page, big tap targets:

- **App list** with per-app progress rings and fail / needs-change / retest /
  ready-to-submit / submitted badges.
- **App page**: sections of item cards. Each card has four status buttons
  (pass ✓ / fail ✕ / needs-change ✎ / blocked 🚫 — tap the active one again
  to clear back to untested), an expandable steps/expected panel, and a notes
  field that auto-saves ~0.6 s after you stop typing.
- **Filter chips**: `untested`, `failed` (fail + needs-change),
  `needs retest`, plus one chip per tag found in the items (`watch`,
  `shortcuts`, `imessage`, …).
- **Retest queue**: items whose status is `retest` (set programmatically
  after a fix lands) float to the top in an amber bar.
- The page re-pulls state every 15 s (paused while you're typing a note or a
  modal is open), so retest marks made on disk show up without a reload.
  Failed POSTs queue and retry — the red "offline" bar means a change hasn't
  persisted yet.

## Data layout

```
_shared/rocket/qa/
  qa.mjs                            the whole tool
  checklists/<round>/<app>.json     authored checklist content (committed)
  state/<round>.json                live QA state (THE MONITORING CONTRACT)
  state/<round>.<ts>.archived.json  snapshots made by `reset`
  test-rc.mjs                       self-test (never touches ASC)
```

A **round** is just a directory name, e.g. `2026-06-release-wave`. Apps are
listed in filename order — prefix with `00-` to pin (e.g. `00-setup.json`
first).

## Checklist schema — `checklists/<round>/<app>.json`

```jsonc
{
  "app": "MyApp",               // display name; "Setup" works too
  "version": "1.2.0",           // shown in UI
  "build": "TestFlight 1.2.0",  // optional, shown next to version
  "currentBuild": 25,           // optional: latest TestFlight build actually
                                // shipped — maintained by fix agents (via the
                                // API below); drives the awaiting-build math
  "rocketApp": "MyApp",         // optional: the app's registered name in
                                // ~/.rocket/config.json — enables the
                                // green-board → submit flow. Omit for
                                // Setup/non-app checklists.
  "releaseVersion": "1.2.0",    // optional: the marketing version staged for
                                // this round. Omit while no release is staged
                                // (the board then shows "RC — no release
                                // staged" instead of a Submit button).
  "sections": [
    {
      "title": "Widgets",
      "items": [
        {
          "id": "myapp.widgets.home",   // STABLE slug, globally unique
          "title": "Home Screen widget shows current data",
          "steps": ["Add the small and medium widgets", "Tap one"],
          "expected": "Data matches the app; tapping opens the matching screen.",
          "tags": ["widgets"],                // optional; become filter chips
          "minBuild": 26,                     // optional: first build that
                                              // carries the behavior — item
                                              // reads "awaiting build" until
                                              // currentBuild catches up
          "blocked": "build pending"          // optional; reason string.
                                              // Item renders blocked until the
                                              // user/Claude overrides status.
        }
      ]
    }
  ]
}
```

Item `id`s must never change between sessions of a round: state is keyed on
them.

### `minBuild` / `currentBuild` — the awaiting-build system

Per-item `minBuild` is the first TestFlight build that carries the behavior;
per-checklist `currentBuild` is the latest build actually shipped (both
maintained by fix agents through `POST /api/state`, which writes the
checklist back atomically). Builds compare numerically when both coerce to
numbers, else as strings.

An **untested** item whose `minBuild` is newer than `currentBuild` (or whose
app has no `currentBuild` recorded) is *awaiting build* — it's pending a
TestFlight build, not the tester:

- CLIs (`summary`, `rc-status`) report it in a derived `awaiting-build`
  column instead of `untested`, so it doesn't read as actionable QA debt.
- The UI greys the card with an `⏳ awaiting build N` chip, shows an
  "N awaiting build" badge on the app list, and the `untested` filter chip
  skips it. A `retest` item whose `minBuild` has shipped shows
  "update TestFlight to build N first" as a reminder.
- **RC math intentionally ignores it** — `ready` still requires every item to
  be an explicit `pass`; awaiting-build items block submission like any other
  non-pass.

## State schema — `state/<round>.json` (THE MONITORING CONTRACT)

```jsonc
{
  "round": "2026-06-release-wave",
  "updatedAt": "2026-06-11T22:14:03.512Z",   // last write, ISO 8601
  "items": {
    "<item id>": {
      "status": "untested|pass|fail|needs-change|blocked|retest",
      "note": "free text typed by the tester",
      "updatedAt": "2026-06-11T22:14:03.512Z"
    }
  },
  "submissions": [                            // audit log written by /api/submit
    { "app": "PhotoApp", "version": "1.5.0", "at": "2026-06-11T23:02:11.004Z",
      "result": "submitted",                  // or "error"
      "detail": "…tail of the rocket submit output…" }
  ]
}
```

- Items absent from `items` are implicitly `untested` — or `blocked` if the
  checklist item carries a `blocked` reason. **Override order:** an explicit
  state status (anything ≠ `untested`) beats the checklist's `blocked`
  default.
- Every change from the UI is persisted immediately with an atomic
  write-tmp-then-rename, so the file is always valid JSON and safe to read at
  any moment. The server re-reads it on every request, so direct edits on
  disk are picked up live.

### The monitoring workflow

1. User QAs from the phone; fails and needs-changes accumulate in
   `state/<round>.json` with notes.
2. Claude reads the state file (or runs `rocket qa summary`), maps item ids
   back to checklist entries for steps/expected context, and implements fixes.
3. After a fix ships (new TestFlight build), Claude marks the item for
   retest — set its `status` to `"retest"` with what changed + which build
   carries the fix in `note` (via `POST /api/state` or by editing the state
   file directly with a bumped `updatedAt`), set the item's `minBuild`, and
   record the app's new `currentBuild`.
4. The phone UI surfaces those items in the amber retest queue; the user
   re-tests and taps pass/fail again.
5. Repeat until `summary` shows zero fail / needs-change / retest.

Claude may also flip `blocked` items to `"untested"` (with a note) once a
pending build lands.

## Release-candidate detection

An app is an **RC** only when *every* item resolves to an explicit `pass` —
untested, fail, needs-change, retest, **and blocked** all count as not-done
(blocked is pending work, not done work). An empty checklist is never RC.

`rocket qa rc-status` prints the same view in the terminal:

```
PhotoApp              SUBMITTED ✓ 1.5.0 at 2026-06-11T23:02:11.004Z
MyApp                 READY TO SUBMIT — MyApp 1.2.0 (all 14 pass)  [build 27]
MyGame                RC — no release staged (all 9 pass; add rocketApp/releaseVersion to submit)
OtherApp              not RC — 2 fail, 1 retest, 3 blocked, 4 awaiting-build of 18
```

## Green board → submit (the gate)

When an app goes RC *and* its checklist stages a release
(`rocketApp` + `releaseVersion`):

1. The app page shows a green "All N items passed — Ready to submit" banner
   with a **Submit** button. Tapping it opens the **submission review sheet**
   (below) showing exactly what will be submitted — submission only happens
   after the sheet's second explicit tap. A mistapped checkbox can never ship
   to App Review.
2. On confirm, `POST /api/submit {app}` **re-validates everything
   server-side** (the button is convenience, not authority):
   - `404` unknown app · `403` not RC · `409` no release staged ·
     `409` already submitted (duplicates rejected).
3. **Preflight**: the server runs `rocket status <rocketApp> --json`
   (120 s timeout) and requires an *editable* version matching
   `releaseVersion` **with a build attached** on every platform that carries
   the draft. Failures come back as `409` with a verbatim, actionable reason —
   e.g. `1.2.0 has no build attached on IOS (run: rocket submit MyApp 1.2.0
   --attach-only)` — and **nothing is submitted**.
4. Only after preflight passes does the server run the real
   `rocket submit <rocketApp> <releaseVersion>` (30 min timeout, covers
   build-processing waits), then append an audit entry to `submissions`
   (result `submitted` or `error`, with the output tail). State is re-read
   before that write, so QA taps that landed during the minutes-long submit
   aren't clobbered. The board shows `Submitted ✓` from then on.

`QA_ROCKET_BIN` (env) points the harness at a different rocket binary — the
test seam.

## The submission review sheet (submit preview)

Tapping **Submit** never goes straight to a yes/no dialog — it opens a
full-screen, mobile-first **review sheet** that shows *what will actually be
submitted*: the **live App Store Connect draft**, fetched fresh via
`GET /api/submit-preview?app=<name>`:

- **Header**: app + staged `rocketApp releaseVersion`, with one pill per
  platform that carries the draft — attached **build number** and
  `appStoreState` (multi-platform drafts like iOS + macOS get a section
  each in the body too).
- **What's New** rendered prominently; the full **description** behind a
  collapsible toggle; **keywords**, **promotional text**, and
  **support/marketing URLs** as one-liners — all per locale (multiple
  locales render as labelled blocks).
- **Screenshots**: one horizontally swipeable thumbnail strip per
  `screenshotDisplayType`, labelled with the human device-class name
  ("iPhone 6.7″", "iPad Pro 12.9″ (3rd gen)", "Mac", …) and a count.
  Thumbs are ~200 px CDN renditions (ASC `imageAsset.templateUrl` with the
  `{w}x{h}bb.{f}` substitution) loaded lazily as you swipe.
- **Bottom sticky bar**: Cancel + **Submit for App Review** — the green
  button is the final confirm and runs the *unchanged* `POST /api/submit`
  flow (server-side RC gate, preflight, audit log — everything above).

The endpoint is **read-only and advisory**: server-side it resolves the
`rocketApp` through `~/.rocket/config.json` and reuses rocket's own
`lib/asc.mjs` client (the screenshot walk lives in `lib/preview.mjs`,
extracted from the `asc-screenshots.mjs --download` read path). Responses
cache **in-memory for 60 s per app** (`cached: true` on hits; errors are
never cached). Per-platform hiccups degrade into a `warnings` array and an
amber banner; a fully failed preview returns a structured `{error}` and the
sheet shows a warning **but still lets you submit** — `/api/submit`
re-validates everything anyway.

Response shape (`200`):

```jsonc
{
  "app": "PhotoApp", "rocketApp": "PhotoApp", "releaseVersion": "1.5.0",
  "ascName": "PhotoApp - Photo Editor", "bundleId": "com.example.photoapp",
  "fetchedAt": "2026-06-11T…", "cached": false, "warnings": [],
  "platforms": [{
    "platform": "IOS", "appStoreState": "PREPARE_FOR_SUBMISSION", "build": "8",
    "locales": [{
      "locale": "en-US",
      "whatsNew": "…", "description": "…", "keywords": "…",
      "promotionalText": "…", "supportUrl": "…", "marketingUrl": null,
      "screenshotSets": [{
        "displayType": "APP_IPHONE_65", "deviceName": "iPhone 6.5″", "count": 5,
        "screenshots": [{ "fileName": "01.png", "width": 1242, "height": 2688,
          "thumbUrl": "…/92x200bb.png", "fullUrl": "…/1242x2688bb.png" }]
      }]
    }]
  }]
}
```

Errors: `400` missing `app` · `404` unknown app · `409` no release staged ·
`502 {error}` live fetch failed. `QA_PREVIEW_STUB` (env) points the harness
at an `.mjs` module whose default export is
`async ({app, rocketApp, releaseVersion}) => payload` — the preview test
seam, mirroring `QA_ROCKET_BIN`.

### Self-test

```sh
node _shared/rocket/qa/test-rc.mjs   # boots a throwaway round on :4499
```

Asserts RC detection (all-pass vs retest vs blocked), the 403/404/409
rejection paths, preflight gating (the real submit path is provably reached
only after preflight passes, via a stub rocket through `QA_ROCKET_BIN`),
audit persistence, duplicate-submit rejection, the minBuild/currentBuild
PATCH forms + awaiting-build accounting (and that RC stays unaffected by
them), the `/api/submit-preview` contract (shape, 60 s per-app cache,
error paths and the `{w}x{h}bb.{f}` thumb substitution, via a stub fetcher
through `QA_PREVIEW_STUB`), and the CLI output. It never talks to App Store
Connect; the throwaway round is named
`0000-rc-selftest` so it sorts *first* and never hijacks `latestRound()`.

## HTTP API (for scripts)

| Endpoint | Does |
|---|---|
| `GET /` | the embedded single-page UI |
| `GET /api/round` | `{round, statuses, apps (checklists), state, rc}` — the full picture in one call (each `rc` entry carries `ready/total/currentBuild/awaitingBuild/rocketApp/releaseVersion/submitted`) |
| `POST /api/state {id, status?, note?}` | persist one item change (tester tap / note) |
| `POST /api/state {id, minBuild}` | agent sets (or clears, with `null`) an item's `minBuild` — written back into the checklist file |
| `POST /api/state {app, currentBuild}` | agent records (or clears) the app's latest shipped TestFlight build — written back into the checklist file |
| `GET /api/submit-preview?app=X` | live ASC draft preview (metadata + screenshot thumbs) for the review sheet — read-only, 60 s cache, structured `{error}` on failure |
| `POST /api/submit {app}` | the gated submit flow above |

The three `/api/state` forms are combinable in one body and every response
includes the fresh RC map.

## Authoring a new round

**Automation-first doctrine.** Manual QA exists ONLY for what automation
can't (or shouldn't) verify; everything else must cite an automated test.
Every item in a round is triaged into exactly one of three buckets:

- **(a) Cited-as-automated** — the repo's suite already covers the behavior.
  The item is set to `pass` with a note citing the concrete test name(s) and
  file (e.g. `Automated: OfflinePinTests.testPurgeOnUnpinDeletesEverything`).
  Cite REAL tests only — grep the repo's test files, never assume. If
  coverage is partial, the item is (b) or (c), not (a).
- **(b) Test gap** — the behavior is automatable but uncovered. The item
  keeps its status with a note starting `TEST GAP: <the hermetic test
  needed>`; gaps are collected per repo and dispatched as test-writing work.
  The item closes as (a) once the test lands — not by hand-testing.
- **(c) Genuinely manual** — feel, haptics, hardware (mounts/cameras/drives),
  Siri voice invocation, system sheets/overlays (Game Center, age
  verification, share/open panels, Messages), visual taste, watch
  ergonomics, audio routes, live cloud/CloudKit round trips, TestFlight
  installs. Note starts `manual: <one line on why automation can't cover
  it>` (optionally citing the logic tests that DO back it) so the board
  self-documents.

Corollary — **tests ship with features**: a feature wave isn't done when the
code lands; it's done when the behaviors it adds are (a)-classifiable. New
checklist items that would land in bucket (b) mean the feature is missing
its tests. Blocked items (builds not yet on TestFlight) still get triaged in
their notes so the manual set is already minimal when the build lands.

1. `mkdir _shared/rocket/qa/checklists/<round>` — use `YYYY-MM-name` so
   auto-pick works.
2. One JSON file per app (schema above). Mine each app's CHANGELOG for the
   behaviors that actually changed; write terse steps (1–3 lines) and a
   concrete expected result per item. Tag items by surface
   (`watch`/`widgets`/`shortcuts`/`spotlight`/`imessage`/`ipad`…).
   Apply the a/b/c triage as you author: don't create manual items for
   behaviors a unit test already proves — cite the test and move on.
   With an [AI provider configured](ai.md) (optional), `rocket qa author
   <app> [--round <r>]` drafts this step for you from the CHANGELOG into
   `<app>.draft.json` — review and merge it into the real `<app>.json` by
   hand. The harness **ignores `*.draft.json`** files, so drafts can sit in
   a live round safely.
3. Stage releases by adding `rocketApp` + `releaseVersion` to each app whose
   draft is (or will be) ready — that's what arms the Submit button.
4. Add a `00-setup.json` with install steps / one-time environment prep.
5. Start the server; state is created on first interaction. Commit
   checklists; state files are working data (commit at end-of-round if you
   want history).

See also: [the release lifecycle](../README.md#the-release-lifecycle) ·
[metadata](metadata.md) · [troubleshooting](troubleshooting.md)
