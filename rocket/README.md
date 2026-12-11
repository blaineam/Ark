# 🦝 Rocket

> *"Ain't no tool like me, except me."*

A wisecracking raccoon that ships your apps to the App Store — and now to
**Google Play** and the **Microsoft Store** too. Rocket is a small
zero-dependency Node CLI that orchestrates the boring, error-prone parts of a
release — drafts, metadata, screenshots, builds, Game Center, QA, and the final
submit — behind one friendly command set. It stays ASC-first: every bare command
is unchanged, and the other stores are one `--store play|ms|all` away (see
[Multi-store](#multi-store-google-play--microsoft-store)).

It wraps the tools you already have (`_shared/local-ci-archive.sh`,
the Monkr-based `_shared/update-screenshots.sh` pipeline) and adds direct
App Store Connect API automation: metadata sync from a per-app
`appstore-metadata.md`, build attach + review submission, Game Center config
sync, and a phone-friendly QA harness whose green board gates the real submit.

**The guides** (each one verified against the source it documents):

| Guide | Covers |
|---|---|
| [docs/metadata.md](docs/metadata.md) | `appstore-metadata.md` format, every field `meta` reads/writes, `meta-pull` seeding, review notes |
| [docs/screenshots.md](docs/screenshots.md) | `.local-screenshots.conf`, the DEVICES schema (incl. watch + iMessage), Monkr headless framing, upload gating |
| [docs/creative-assets.md](docs/creative-assets.md) | OS 27 Creative Assets: measured canvas + safe-area specs, the `_shared/creative-assets` renderer, `rocket assets` status/generate, and the ASC API probe for the not-yet-shipped Asset Library endpoints |
| [docs/gamecenter.md](docs/gamecenter.md) | `gamecenter.json` schema, image specs **and their dimension gotchas**, converging sync: the diff, renames, `--dry-run`, what ASC refuses to mutate, and **releases + version state — why a configured entity is still invisible until it is published, why liveness must be read from `/v2/` version state rather than release records, and why it cannot be fixed on an already-shipped version** |
| [docs/building-signing.md](docs/building-signing.md) | `local-ci-archive.sh` knobs, manual vs cloud signing, profiles, build numbers, the xattr trap |
| [docs/qa.md](docs/qa.md) | QA rounds/checklists/state, the monitoring contract, RC detection, the submit gate |
| [docs/localization.md](docs/localization.md) | `rocket loc` + `--locale`: the Big 8 language set, `appstore-metadata.<locale>.md`, the never-translate glossary, staleness tracking via source hashes, and **why version-level copy needs an open draft while app-level copy doesn't** |
| [docs/ai.md](docs/ai.md) | The **optional** AI layer: apple/claude/none providers, what's-new + QA-checklist drafting, honest quality notes |
| [docs/compliance.md](docs/compliance.md) | `compliance` / `territories` / `price`: the `## availability` + `## price` policy sections, France/China/EU (DSA trader) rules, the create-vs-patch availability API, going free |
| [docs/troubleshooting.md](docs/troubleshooting.md) | Field-tested failures and their fixes |

## Quick start

```sh
node _shared/rocket/rocket.mjs setup    # or: ./bin/rocket setup  (or npm link → `rocket setup`)
```

`setup` is a one-timer. It asks for your **App Store Connect API key**
(Issuer ID, Key ID, path to `AuthKey_*.p8`) and the **Apps folder** to scan,
then discovers each app: it finds the canonical `.xcodeproj` (skipping iCloud
`* 2.xcodeproj` conflict copies, searching up to 2 levels deep) and resolves
the main app bundle id from the pbxproj (every `PRODUCT_BUNDLE_IDENTIFIER`,
minus test targets and `$(VAR)` settings, shortest wins — extensions extend
the app id, so the app id is the shortest). Config lands at
`~/.rocket/config.json`.

> The key is expected at `~/.appstoreconnect/private_keys/AuthKey_<id>.p8`
> (Rocket guesses that path from the Key ID). For uploading **builds** the key
> needs App-Manager rights *or* cached "App Store" distribution profiles
> locally — see [building & signing](docs/building-signing.md).

Then a typical release is:

```sh
rocket meta-pull MyApp          # first time only: seed the markdown from the live listing
# …edit appstore-metadata.md…
rocket draft   MyApp 1.2.0      # editable draft on every platform
rocket meta    MyApp            # push your copy
rocket build   MyApp            # archive + upload the binary
rocket shots   MyApp --upload   # capture → frame → upload screenshots
rocket qa                       # QA from your phone until the board is green
rocket submit  MyApp 1.2.0      # attach the VALID build + submit for review
```

Or `rocket release MyApp 1.2.0` for the middle four in one shot
(draft → meta → build → shots — it stops short of submit on purpose).

## Command reference

Flags are position-independent; `--flag value` style. Anything not listed
doesn't exist — this table is verified against `rocket.mjs`.

| Command | Flags | What it actually does |
|---|---|---|
| `rocket setup` | — | Interactive one-timer: ASC Issuer ID / Key ID / `.p8` path / apps root; scans for apps; writes `~/.rocket/config.json` (re-running re-scans and replaces the `apps` list, keeping your answers as defaults). |
| `rocket apps` | — | Lists registered apps with bundle ids, straight from the config. |
| `rocket status <app>` | `--json`, `--store asc\|play\|ms\|all` | Live version/track states. **Default `--store asc`** = the exact behavior it always had: ASC version states for IOS / MAC_OS / TV_OS (up to 3 each); `--json` prints the same machine-readable object (attached build per editable version) the QA harness preflights with. `--store play` lists Google Play tracks + current releases; `--store ms` shows the pending/last-published Microsoft Store submission; `--store all` shows every store. |
| `rocket stores <app>` | — | One-glance overview of all three stores side by side (App Store versions, Google Play track version-codes, Microsoft Store pending state). Unconfigured stores show why (missing credential). |
| `rocket parity [app]` | `--all`, `--live` | Filesystem audit per app: has `appstore-metadata.md`? `.local-screenshots.conf`? a `.monkr` frame? a gated screenshot mode (`grep ScreenshotMode\|ScreenshotScene` in Swift)? own vs shared build script? `--live` adds an ASC column (editable / live / none). No app name = all apps. |
| `rocket init-meta <app>` | — | Scaffolds a blank `appstore-metadata.md` from the template (refuses to overwrite). |
| `rocket meta-pull [app]` | `--all`, `--locale <l>` | Pulls the **current** ASC listing into `appstore-metadata.md` (overwrites it!). App-level name/subtitle/privacy URL plus version fields from the first editable draft, else the latest version on any platform. Defaults to en-US; `--locale zh-Hans` pulls that locale into `appstore-metadata.zh-Hans.md`. Does **not** pull review-detail fields. |
| `rocket loc [status] [app]` | `--locale <set>` | Localization coverage matrix, per app × locale: `✓` current, `N stale` (en-US changed since translating), `n/total` partial, `—` not started. Staleness comes from per-field source hashes recorded in each translated file, not from file presence. No app = every registered app. |
| `rocket loc translate <app>` | `--locale <l\|big8\|a,b>`, `--provider`, `--critique`, `--force` | *(optional AI)* Translates en-US → `appstore-metadata.<locale>.md`, **only** the fields that are missing or stale. Enforces a never-translate glossary (app names, feature names, rclone backends, Apple nouns), one field per request, ASC length caps. `--critique` adds an independent native-speaker review pass. Writes files only — pushing stays the manual `rocket meta --locale` step. |
| `rocket loc lint [app]` | — | Checks every translation: length caps, format-specifier drift, bullet-count drift, identical-to-English, staleness. Non-zero exit on problems. |
| `rocket meta <app>` | `--dry-run`, `--create-version <v>`, `--platform IOS\|MAC_OS\|TV_OS`, `--store asc\|play\|ms\|all`, `--locale <l>\|big8\|all` | **Default `--store asc`** = unchanged: pushes the markdown → ASC (app-info fields to the editable appInfo localization; version + review fields to every platform's editable draft; auto-`demoAccountRequired`; drops `whatsNew` and retries on first-release 409). `--store play` pushes title/short/full description to the Google Play en-US listing (inside one edit, committed). `--store ms` stages title/description/short-desc on a Microsoft Store submission (does **not** commit — `submit` or Partner Center does). Same `appstore-metadata.md`, mapped + truncated per store's limits. See [docs/metadata.md](docs/metadata.md). |
| `rocket init-shots [app]` | `--all` | Scaffolds `.local-screenshots.conf` by finding the app's `.monkr` frames and mapping each to an ASC display type by filename (iphone/ipad/mac/tv/ultra/watch). Refuses to overwrite; warns when no capture script is found. |
| `rocket shots <app>` | `--upload` | Runs the app's own `scripts/update-screenshots.sh` if it exists, else `_shared/update-screenshots.sh`. **Default is review mode** (`--no-upload` is passed for you); `--upload` runs the full capture → frame → ASC replace. See [docs/screenshots.md](docs/screenshots.md). |
| `rocket build <app>` | `--local`, `--store asc\|play\|ms\|all`, `--aab <path>` | **Default `--store asc`** = unchanged: archives + uploads via the app's own `Scripts/asc-upload.sh` / `scripts/local-ci-archive.sh` (else `_shared/local-ci-archive.sh`) with the ASC env injected; `"pipeline": "xcodecloud"` apps skip the local archive (`--local` forces it). `--store play --aab <f>` ingests a gradle-built AAB into a committed Play edit (returns its versionCode; assign it with `submit`). `--store ms` is a no-op reminder that MSIX packaging is CI-driven (submit with `--zip`). Binary **builds stay CI-driven** (gradle / Tauri); Rocket does the upload + track/submission assignment. |
| `rocket compliance [app]` | `--all`, `--attach` | Read-only audit per app: the binary's `ITSAppUsesNonExemptEncryption` answer, ASC encryption declarations + the newest build's flag, and territories vs. money (France off? China off? EU storefronts on while monetised?). Verdict names the fix. `--all` prints a table; `--attach` attaches an APPROVED declaration to the newest build (the rare non-exempt app). See [docs/compliance.md](docs/compliance.md). |
| `rocket territories [app]` | `--all`, `--apply`, `--exclude <sets>`, `--include <sets>`, `--reset`, `--new-territories yes\|no` | Availability vs. the `## availability` policy in `appstore-metadata.md` (`exclude: eu, france, china`, named sets + ISO codes). **Subtractive**: excludes turn territories off and nothing else moves. Prints the plan; **writes only with `--apply`** (per-territory `PATCH /v1/territoryAvailabilities` — the v2 bulk POST is create-only and 409s), then re-reads ASC and fails if a flip didn't land. |
| `rocket price <app> [free\|4.99]` | `--all`, `--apply` | Base-territory price. Bare = show the schedule; with a price (or the `## price` policy) prints the plan; **writes only with `--apply`** — a one-entry schedule effective now, every other territory re-derived by Apple. Warns that going free is one-way on Google Play. |
| `rocket iap-price <app> [product] [4.99]` | `--apply`, `--raise-existing`, `--territory` | In-app purchase and subscription prices. Bare = list every product with its base price; `product` is the full id, an id suffix (`lifetime`) or the name. With a price, prints the plan; **writes only with `--apply`**. One-time IAPs get a one-entry schedule (Apple derives the rest); subscriptions get one equalized price per territory, and an increase keeps existing subscribers on their current price unless `--raise-existing`. |
| `rocket promo <app>` | `--locale <l>\|big8\|all`, `--apply` | Pushes `## promotional_text` from the metadata file(s) to the **live** (READY_FOR_SALE) version's localizations on every platform — the one listing field Apple lets you change without a build or review (≤170 chars). `meta` refuses non-editable versions on purpose; this is the sanctioned exception. Read-only until `--apply`. |
| `rocket draft <app> <version>` | — | Ensures an editable draft of `<version>` exists on every platform the app ships (creates it where missing). If the platform's one editable slot is already taken by a *different* version string, it **warns with that draft's version** instead of claiming ready — see [docs/troubleshooting.md](docs/troubleshooting.md). |
| `rocket submit <app> <version>` | `--build <n>`, `--platform …`, `--attach-only`, `--no-wait`, `--allow-unpublished-gc`, `--cancel-stuck`, `--no-packs`, `--store asc\|play\|ms\|all`, `--track …`, `--aab <f>`, `--rollout <0..1>`, `--status …`, `--zip <f>` | **Default `--store asc`** = unchanged: per platform find the newest upload, poll `builds/{id}` until it is really VALID (the builds *list* can report VALID while the binary is still PROCESSING — submitting then earns an `INVALID_BINARY` + auto-rejection), attach, run reviewSubmissions (`--attach-only`/`--no-wait`/`--build`/`--platform` as before; JWT re-minted each poll; non-zero unless every platform ✓). **Refuses to submit** an app whose `AppStore/gamecenter.json` declares Game Center entities that are missing from ASC or still unpublished drafts — run `rocket gc <app>` first, or override with `--allow-unpublished-gc`. If an open reviewSubmission is stuck in `UNRESOLVED_ISSUES` (a rejected item) ASC refuses to accept new items on it and every later submit fails — rocket says so and `--cancel-stuck` cancels it and opens a fresh one. **Apple-hosted asset packs** (Background Assets) ride along: per platform, each active pack's newest version that hasn't been through App Review (`PREPARE_FOR_SUBMISSION`/rejected) is added to the same reviewSubmission as the version — required until the app's first approval, and whenever a version needs a new pack version. Packs already in review or live are left alone; a pack whose newest upload is still processing (or in a state rocket doesn't know) stops that platform's submit. `--no-packs` submits the version alone. `rocket packs <app>` shows the plan read-only. `--store play` uploads (`--aab`) or reuses the newest AAB and assigns its versionCode to `--track internal\|alpha\|beta\|production` with the metadata's What's New as release notes and an optional staged `--rollout 0.1` (`--status inProgress`). `--store ms` creates/reuses a submission, uploads `--zip <msix.zip>`, commits, and polls certification (`--no-wait` skips the poll). |
| `rocket packs <app>` | — | Read-only: each active Apple-hosted asset pack per platform, its newest version's App Store review state, and whether the next `rocket submit` would attach it. |
| `rocket gamecenter <app>` (alias `gc`) | `--dry-run`, `--allow-risky`, `--allow-archive` | Converges `AppStore/gamecenter.json` → leaderboards + achievements + challenges + images on the app's GameCenterDetail, **then publishes the drafts**. An entity Rocket creates is a draft (version `PREPARE_FOR_SUBMISSION`, no release record) — invisible to players and attached to no submission; so it would ship dead. Liveness is read from the entity's **version state on the `/v2/` namespace**, never from release-record counts (which are wrong in both directions). Summary always prints `N live · N staged · N NOT published`, and a live run exits non-zero if any draft remains. Releases require an **editable** app version, so the order is `draft` → `gc` → `submit`; a shipped version cannot be published onto. Idempotent and GET-first: creates what's missing **and PATCHes what drifted**, so editing `name` and re-running is how you rename. Drift that reinterprets posted scores (sort order, formatter, `points`) needs `--allow-risky`; `archived: true` needs `--allow-archive` (archived entities are never published). Never deletes an entity or clears scores, and refuses live writes while a version is in review. See [docs/gamecenter.md](docs/gamecenter.md). |
| `rocket release <app> <version>` | — | `draft` → `meta --create-version` → `build` → `shots --upload`, in that order. Deliberately stops before submit: QA happens first. |
| `rocket qa [serve\|summary\|rc-status\|reset]` | `--port`, `--round` | Thin passthrough to the bundled QA harness (`qa/qa.mjs`). Bare `rocket qa` serves the newest round on the LAN (port 4400). See [docs/qa.md](docs/qa.md). |
| `rocket ai "<prompt>"` | `--instructions <text>`, `--provider apple\|claude` | *(optional AI)* One prompt → one response from the configured provider, for scripting. Errors clearly when the provider is `none`/unavailable. |
| `rocket meta <app> --draft-whatsnew` | `--write`, `--provider` | *(optional AI)* Drafts a ≤170-word What's New from the newest CHANGELOG entries in the voice of your prior notes, prints it + a unified diff vs the current `whats_new`. `--write` updates **the markdown file only** — you still review and `rocket meta <app>` to push. See [docs/ai.md](docs/ai.md). |
| `rocket qa author <app>` | `--round <r>`, `--provider` | *(optional AI)* Drafts QA checklist items (harness schema) from the same CHANGELOG entries into `qa/checklists/<round>/<app>.draft.json` + stdout. Never touches the real `<app>.json`; the harness ignores `*.draft.json`. |

Notes the table can't fit:

- **`submit` only ever attaches the newest upload.** An older same-version
  build can be VALID while the one you just uploaded is still PROCESSING —
  taking "any VALID" can ship a stale build. If the newest
  upload is FAILED/INVALID, submit refuses and tells you to fix it or pin
  `--build`.
- **Export compliance** must already be answered in the build (e.g.
  `ITSAppUsesNonExemptEncryption` in the Info.plist) or ASC rejects the
  submission. `rocket compliance --all` audits that answer, the ASC
  declarations, and the France/China/EU territory policy in one table.
- **Localizations are exact-locale.** `meta` and `meta-pull` never fall back to
  "whatever locale happens to exist" — that would push en-US copy into another
  language's listing. Bare `meta` is still en-US; other languages are opt-in via
  `--locale` and live in `appstore-metadata.<locale>.md` (see
  [docs/localization.md](docs/localization.md)). `meta` likewise refuses to
  patch a non-editable appInfo record.

## The release lifecycle

Where each command sits, and where the guard rails are:

```
 feature lands on main
        │
        ▼
 version + build bump            marketing version in the project; build number =
        │                        plain ascending integer per release train
        ▼
 rocket draft App 1.2.0          editable PREPARE_FOR_SUBMISSION draft per platform
        │
        ▼
 rocket meta App                 appstore-metadata.md → the editable drafts
        │                        (copy, URLs, review notes; warns + truncates over limits)
        ▼
 rocket shots App --upload       capture → Monkr frame → replace screenshots
        │                        (uploads ONLY to editable versions — see guard below)
        ▼
 rocket build App                local-ci archive + upload  ─or─  Xcode Cloud on push
        │
        │     …ASC processes the binary: PROCESSING → VALID…
        ▼
 rocket qa                       phone QA board; fails/needs-change drive fix loops;
        │                        fixed items go to the retest queue; repeat
        │
        │     board all-green = release candidate
        ▼
 SUBMIT                          QA board's review-sheet-gated button (shows the
        │                        live ASC draft + screenshots first), or
        │                        `rocket submit App 1.2.0` by hand
        │       preflight: editable 1.2.0 draft + build attached on every platform
        │       attach newest VALID build → reviewSubmissions → submitted: true
        ▼
 WAITING_FOR_REVIEW              hands off from here:
                                 · meta / draft / submit treat it as NOT editable
                                 · shots soft-skips it (--allow-in-review to override)
                                 · need to change it? developer-reject the submission first
```

**The WAITING_FOR_REVIEW guard:** ASC half-accepts some writes in that state,
silently mutating the version sitting in the review queue. So Rocket's
`EDITABLE` set (asc.mjs) deliberately excludes it — `meta` skips the platform,
`submit` refuses, and the screenshot uploader prints a skip message instead of
replacing a submitted listing's images.

**What `--attach-only` is for:** attaching the processed build without pushing
the button — either because you want to do the final submit from the ASC UI
(phased release, pricing, release-date fiddling), or because the **QA harness
preflight requires a build attached** before its Submit button will fire:

```sh
rocket submit "My App" 5.4.2 --attach-only   # stage it; QA board submits later
rocket submit "My App" 5.4.2                 # …or do the whole thing now
rocket submit "My App" 5.4.2 --no-wait       # don't poll; fail if not VALID yet
rocket submit "My App" 5.4.2 --build 832     # pin a specific build number
rocket submit "My App" 5.4.2 --platform IOS  # one platform only
```

## Optional AI (off by default)

Rocket can draft the wordy parts — never required, never autonomous:

```sh
rocket setup                              # adds the provider question: apple / claude / none
rocket meta Blip --draft-whatsnew         # CHANGELOG → What's New draft + diff (then --write)
rocket qa author MyApp                    # CHANGELOG → QA checklist draft (<app>.draft.json)
rocket ai "summarize this" --provider apple
```

- **`none`** (default) — every other Rocket command is unaffected; the AI
  commands explain how to opt in.
- **`apple`** — Apple's on-device Foundation Models via a bundled Swift shim
  (`ai/fm-shim`, built on demand, cached in `~/.rocket/`). Fully offline.
  Needs macOS 26+, Apple Silicon, and Apple Intelligence enabled. Quality:
  good grounded drafts you'll lightly edit.
- **`claude`** — the `claude` CLI if installed. Best copy; needs an account.

Everything AI produces is a **draft a human reviews** — `--draft-whatsnew
--write` touches only the markdown file (pushing stays a separate, manual
`rocket meta`), and `qa author` writes only `*.draft.json` files the QA
harness deliberately ignores. Full details + honest quality guidance:
[docs/ai.md](docs/ai.md).

## Multi-store: Google Play + Microsoft Store

Rocket is **ASC-first and stays that way** — every bare command is exactly what
it always was (`--store asc` is the default). Point a command at another store
with `--store play`, `--store ms`, or `--store all`:

```sh
rocket stores Haven                                   # all three, at a glance
rocket status Haven --store all                       # ASC + Play + MS states
rocket meta   Haven --store play                      # push the listing to Google Play
rocket build  Haven --store play --aab app-release.aab # ingest a gradle-built AAB
rocket submit Haven 1.0.7 --store play --track beta --rollout 0.1   # staged Play rollout
rocket submit Haven 1.0.7 --store ms --zip Haven-1.0.7.msix.zip     # MS Store submission
```

The same `appstore-metadata.md` feeds all three — Rocket maps and truncates the
shared fields to each store's own limits (name→title, subtitle→short
description, description→full description, whats_new→release notes).

### The track / channel model

- **App Store** — one editable draft per platform; `submit` attaches the build
  and runs the review submission. (Unchanged.)
- **Google Play** — a **track** (`internal` → `alpha` → `beta` → `production`).
  `submit --track <t>` assigns a versionCode to that track; `--rollout 0.1` makes
  it a staged rollout (`status inProgress`), blank/`1.0` ships it fully live.
  Everything happens inside one Play *edit* that Rocket commits atomically.
- **Microsoft Store** — one **submission** at a time. `submit --store ms` opens
  (or reuses) the pending submission, uploads the MSIX zip, commits it to
  certification, and polls. Listing text is set by `meta --store ms` on that same
  submission.

### Credentials — env-only, never committed

**Secrets never live in the repo or in `~/.rocket/config.json`.** The config
holds only non-secret identifiers (Play package name, MS Store ID, and an
optional *path* to the Play key). Every actual secret is read from an
environment variable at run time. `rocket setup` walks you through both stores
and prints a masked read-back so you can confirm the env is set without
revealing the values; `.gitignore` also blocks `*.p8`, `*service-account*.json`,
`.env`, and friends from ever being staged.

| Store | Config (non-secret) | Environment (secret) |
|---|---|---|
| App Store | `ascKeyId`, `ascIssuerId`, `ascKeyPath` | the `.p8` file at `ascKeyPath` (0600) |
| Google Play | `app.play.packageName` (defaults to the iOS bundle id), optional `app.play.serviceAccountPath` | `PLAY_SERVICE_ACCOUNT_JSON` — a path to the service-account JSON, or inline JSON |
| Microsoft Store | `app.ms.appId` (the Store ID) | `MS_TENANT_ID`, `MS_CLIENT_ID`, `MS_CLIENT_SECRET` (the Haven `STORE_*` names are accepted as fallbacks) |

**Auth models.** Google Play signs the service-account JSON into a short-lived
RS256 JWT and exchanges it for an OAuth2 bearer on the `androidpublisher` scope
(the same service account the Haven `android.yml` workflow uses). Microsoft Store
uses Azure AD client-credentials (tenant + client id + client secret → a Dev
Center management bearer).

**One-time, by-hand-in-the-console steps that no API can do:**

- **Google Play** — the *very first* AAB of a new app must be uploaded by hand
  in the Play Console to enroll App Signing. After that, Rocket takes over.
- **Microsoft Store** — reserve the app's display name, complete tax/payout, and
  create + commit the *first* submission by hand in Partner Center. Only then can
  Rocket drive follow-up submissions; Partner Center also allows just **one open
  submission at a time**, so a metadata edit and a package update can't both be
  pending.

### Build pipelines (`pipeline` in `~/.rocket/config.json`)

Per-app `"pipeline": "xcodecloud"` marks apps whose builds come from **Xcode
Cloud** (it builds + uploads on every push to main, with its own build
counter). For those apps `rocket build` skips the local archive so two
pipelines never race the same release; `rocket submit` waits for and attaches
the newest upload as usual. When Xcode Cloud hits its build-hour limits, force
a one-off local archive with `rocket build <app> --local` (or remove the flag
from the config to switch back wholesale).

Apps without an Xcode Cloud product always archive locally through
[local-ci](docs/building-signing.md).

---

Brand: Rocket the trash panda. Licensed under AGPL-3.0-only (see
[LICENSE](../LICENSE)).
