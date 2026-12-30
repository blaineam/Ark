# Ark — the app-pipeline suite

> One vessel, all the animals, built to ship.

Ark is a set of command-line tools for shipping apps when you are the whole
team: build and submit to the stores, run QA, audit code, localize, take
screenshots and watch what happens after release. Each tool is a Node CLI with
no npm dependencies and the same layout (`<tool>.mjs`, `lib/`, `docs/`, a
guided `setup`), so learning one is learning all of them. Use one or all.

| Tool | | Role | What it does |
|---|---|---|---|
| [**Rocket**](rocket/) | 🦝 | Ship | Builds, uploads and submits to the App Store, Google Play and the Microsoft Store; manages store metadata, pricing, territories and Game Center. |
| [**Soren**](soren/) | 🦉 | QA | Runs each project's test suites (Xcode, cargo, Gradle, Node) and gates releases on green. |
| [**Hank**](hank/) | 🐙 | Devices | Drives simulators, emulators, browsers and VMs from one CLI, MCP server or CI step, with guided setup and host-safe queuing. Soren's arms; also useful on its own. |
| [**Knox**](knox/) | 🦊 | Security | AI-driven code audits with structured findings, dated reports and comparisons between runs. A first pass, not a substitute for an expert review. |
| [**Levi**](levi/) | 🐆 | Language | Keeps String Catalogs, store metadata, Android and web strings translated, with drift tracking and audits. |
| [**Hopps**](hopps/) | 🐰 | Awareness | A self-hosted dashboard for store analytics, ratings, reviews, crashes and a support inbox, with Claude-assisted fixes you start and approve. |
| [release](release/) | 🏷️ | Rule | One rule for release tags, `vX.Y.Z` for everyone and `vX.Y.Z-rc.N` for testers, as a GitHub action, plus a rehearsal that proves an app's workflows follow it. |
| [screenshots](screenshots/) | 📸 | Capture | Simulator capture helpers and the App Store Connect screenshot uploader. |

Companion projects in their own repos: [Monkr](https://github.com/blaineam/Monkr)
(device-frame rendering) and [Tom](https://github.com/blaineam/Tom) (royalty-free music).

## Read this before you run it

Ark holds store credentials and runs code, so treat it that way:

- **A project you run Ark in is code you are running.** `.local-ci.conf` and
  `.local-screenshots.conf` are shell files that get sourced, their hook
  commands run, repo-local release scripts take precedence over Ark's, and
  `*.config.mjs` files are JavaScript that gets imported. Only use these tools
  on repositories you trust. (Knox is the exception built for reviewing other
  people's code: it asks before loading a config it doesn't know.)
- **Hopps fix jobs work from text strangers may have written** (a review, an
  email, a crash report). By default the agent can only edit files in a separate
  worktree: nothing is built or run until you've read the diff, and those jobs
  wait for you to start them. That limit is enforced by the Claude CLI, not the
  operating system. Turning on `jobs.execution: "host"` lets a job **run any code
  as you**, with no sandbox. Read [hopps/README.md](hopps/README.md#fix-jobs-and-prompt-injection).
- **AI features send content to your AI provider.** Knox sends source code;
  Levi sends strings; Hopps sends emails, reviews and crash text.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Requirements

- Node 18 or newer; **Hopps needs Node 22.13 or newer**.
- macOS with Xcode for anything that builds, captures or uploads Apple apps.
- The [`claude` CLI](https://claude.com/claude-code) or another supported
  provider for AI features. Each tool's README lists what it accepts.

## Getting started

```sh
git clone https://github.com/blaineam/ark.git
cd ark
node rocket/rocket.mjs setup      # each tool has its own `setup`
```

**Folder layout.** Put the checkout inside the folder that holds your app
projects; Rocket treats its parent folder as the apps root. Some docs call the
checkout `_shared` (`../_shared/duo-screenshots.sh`): use that name when cloning,
or read it as the path to your copy.

Credentials are read from environment variables, the macOS Keychain or
per-user config files outside the repo. Don't commit them.

## The pipeline

```
        build the feature/fix
              │
   🦉 soren run <App>          automated QA, all platforms
              │
   🦊 knox audit <App>         security pass, structured findings
              │
   🐵 rocket shots <App>       capture → Monkr frames → review
              │
   🐆 levi translate <App>     fill every localization gap, then `levi lint --ci`
              │
   🦝 rocket release <App> <v> draft → meta → build → shots, then `rocket submit`
              │
   🐰 hopps                    measure: stores, reviews, rankings, web, social, inbox
              │                → suggestions + one-tap Claude fixes, back to the top
```

Every stage is a plain CLI with meaningful exit codes, so the same pipeline runs three ways: **by hand** (each command, when you want it), **agentically** (Claude Code or Ari driving the tools end-to-end — they're built for it: deterministic flags, dry-runs, no mid-command prompts), and **in CI** (the verification halves — `soren ci`, `levi lint --ci`, `levi audit --ci` — are secret-free file checks that run anywhere; the shipping halves stay local-first by design).

**[docs/PIPELINE.md](docs/PIPELINE.md)** is the wiring manual: per-app onboarding, the full local flow, agent recipes, CI templates, and the release checklist.


## local-ci-archive.sh

Local Mac equivalent of an App Store Connect submission pipeline.
Archives, exports, and uploads to App Store Connect for every platform
the project supports (macOS / iOS / tvOS / visionOS / watchOS),
auto-discovered from the `.xcodeproj`'s schemes and build settings.
(`rocket build` wraps this — you rarely call it directly.)

### One-time setup

1. Generate an App Store Connect API key (App Manager role):
   <https://appstoreconnect.apple.com/access/integrations/api>
2. Drop the `.p8` at `~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8`
3. Add to `~/.zshrc`:
   ```sh
   export ASC_API_KEY_ID="<KEY_ID>"          # the suffix on the filename
   export ASC_API_ISSUER_ID="<ISSUER_UUID>"  # shown on the API page
   ```

### Usage

From any project directory that has an `.xcodeproj`:

```sh
./scripts/local-ci-archive.sh                  # all auto-detected platforms
PLATFORMS="ios tvos" ./scripts/local-ci-archive.sh   # subset
SKIP_UPLOAD=1 ./scripts/local-ci-archive.sh    # build only, no upload
```

Or directly:

```sh
cd /path/to/MyApp
../_shared/local-ci-archive.sh
```

### Per-project overrides

Drop a `.local-ci.conf` file next to the `.xcodeproj` for project-specific
knobs:

```sh
# .local-ci.conf
PLATFORMS="ios"                # only build iOS for this project
TEAM_ID="ABCDE12345"           # override auto-detect
TVOS_SCHEME="MyAppTV"          # pin a specific scheme name
PREBUILD_CMD="./scripts/prebuild.sh"        # runs before archive
CONFIGURATION=Debug            # default Release
XCODE_APP=/Applications/Xcode.app   # archive with this Xcode (default; never a beta)
ALLOW_BETA_XCODE=1             # TestFlight-only: App Review refuses beta-SDK builds
```

### Swift macros and package plugins

Xcode refuses unapproved macros and plugins in a headless build. Approve them in
Xcode, or, if you trust every package the app resolves, export
`LOCAL_CI_SKIP_PACKAGE_VALIDATION=1` in your shell. It is off by default because
the build has access to your App Store Connect key.

### Xcode selection (no beta SDKs)

The script picks its own Xcode and exports it as `DEVELOPER_DIR` for every
`xcodebuild`/`xcrun`/`altool` it spawns — `XCODE_APP` / `LOCAL_CI_XCODE` / an
inherited `DEVELOPER_DIR` → `/Applications/Xcode.app` → `xcode-select -p` —
so the machine-wide `xcode-select` can stay on Xcode-beta for device work.
A **beta toolchain is refused** (by path, version string, or a seed build
number like `27A5252f`) unless `ALLOW_BETA_XCODE=1`. Why: Apple accepts a
beta-SDK upload and only rejects it at review submission
(`BUILD_SDK_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION`), after the upload has
already burned one of the app's daily upload slots.

### Outputs

`build/local-ci/` inside the project:

- `<platform>.xcarchive` — the archive
- `<platform>-export/` — the exported `.ipa` (iOS/tvOS) or `.pkg` (macOS)
- `<platform>-ExportOptions.plist` — generated export plist
- `logs/<platform>-{archive,export,upload}.log` — per-step xcodebuild / altool output

## update-screenshots.sh

Automated App Store screenshot pipeline for any app in this tree:

1. **Capture** fresh simulator screenshots (the app's own capture script).
2. **Frame** them: embed into the saved `.monkr` design and render the framed,
   App-Store-ready images headlessly via Monkr — pixel-identical to a manual
   Monkr export (uses Monkr's `/headless` route + Playwright).
3. **Replace** the screenshots in App Store Connect (raw ASC API + your `.p8`).

### Usage

From any project directory with a `.local-screenshots.conf`:

```sh
./scripts/update-screenshots.sh --no-upload   # capture + frame only (review)
./scripts/update-screenshots.sh               # full pipeline incl. ASC upload
./scripts/update-screenshots.sh --dry-run      # upload flow, but no live changes
./scripts/update-screenshots.sh --skip-capture # reuse raw shots; re-frame/upload
./scripts/update-screenshots.sh --device iphone-6.9   # one device only
./scripts/update-screenshots.sh --rebuild-monkr       # force-rebuild Monkr first
```

Or as part of local CI — set `WITH_SCREENSHOTS=1` and a successful
`local-ci-archive.sh` run will render framed images in review mode (no upload)
after archiving.

### One-time setup

- Same ASC auth as `local-ci-archive.sh` (`ASC_API_KEY_ID` / `ASC_API_ISSUER_ID`
  env + `.p8`). Only needed when uploading (not for `--no-upload`).
- Monkr checkout at `~/Documents/scripts/monkr` (override with `MONKR_DIR`).
  Framing is done by Monkr's own `monkr render` CLI (`bin/monkr.mjs`); the
  pipeline builds the site and installs Playwright + Chromium into the Monkr
  checkout on first use. (`_shared/screenshots/` only holds the ASC uploader and
  the capture helper now — no Node deps.)

### Per-project config (`.local-screenshots.conf`, next to the `.xcodeproj`)

```sh
CAPTURE_CMD="./Tools/capture_screenshots.sh"   # writes raw PNGs per device key
SCREENSHOTS_DIR="screenshots"                  # base dir (project-relative)
BUNDLE_ID="com.example.App"               # else auto-detected
MONKR_DIR="$HOME/Documents/scripts/monkr"      # default shown
LOCALE="en-US"   FORMAT="png"   SCALE="1"      # optional

# One entry per device: "<rawKey>|<.monkr path>|<ASC display type>"
DEVICES=(
  "iphone-6.9|docs/appstore-screenshots/App-iphone.monkr|APP_IPHONE_67"
  "ipad-13|docs/appstore-screenshots/App-ipad.monkr|APP_IPAD_PRO_3GEN_129"
)
```

**The display type is a default, not a promise.** ASC checks a screenshot's
pixel size against its slot only *after* the upload (`IMAGE_INCORRECT_DIMENSIONS`,
then the version wedges in `SCREENSHOT_UPLOADS_IN_PROGRESS`), so the uploader
reads each framed image's size from its PNG/JPEG header first: a label the
size fits is kept, a label it doesn't fit is swapped for the slot that accepts
it (`label APP_IPHONE_65 → detected APP_IPHONE_67 (1320×2868)`), and a size no
slot accepts fails the run before anything is sent. Check a set without
touching ASC with `screenshots/asc-screenshots.mjs --detect-only`; the table
and rules live in `screenshots/lib/display-types.mjs` (tests: `node --test
screenshots/lib/display-types.test.mjs`; full write-up in `rocket/docs/screenshots.md`).

The capture script is app-specific (it knows the app's scenes/state); source
`screenshots/capture-lib.sh` for the boilerplate and just declare devices +
scenes — see the helpers documented at the top of that file. If a
`.monkr` doesn't exist yet, the renderer synthesizes a plain device-frame
default you can later open in Monkr, polish, and re-save.

**Status-bar hygiene.** These simulators are shared by ~20 apps, and an app
launched from another app inherits a "back to \<App\>" breadcrumb that
`simctl status_bar override` cannot clear. `capture-lib.sh` sweeps other apps
before launch, relaunches if a breadcrumb appears, and verifies every captured
frame (`screenshots/statusbar-guard.swift`), failing the rig rather than
writing a bad artifact. Rigs with an iPad leg should
`export CAP_APP_NAME="<App>"` — iPadOS legitimately prints the foreground
app's own name. Audit older captures with
`screenshots/scan-screenshots.sh <dir>`. Full detail in
`rocket/docs/screenshots.md`.

### Outputs

Inside the project's `SCREENSHOTS_DIR`:

- `<rawKey>/*.png` — raw simulator captures
- `<rawKey>/framed/*.png` — framed, App-Store-ready images
- the `.monkr` files are updated in place with the latest screenshots

## duo-screenshots.sh — iPhone Duo

The Duo has two panels (cover 1398×2034, inner 2007×2853 / 2853×2007) and ONE App Store Connect slot,
`APP_IPHONE_DUO`, that takes both — so it does not fit `update-screenshots.sh`, which replaces a slot
from one raw directory (two directories would clobber each other). `duo-screenshots.sh` frames each
panel with its own Monkr design (cover = `iphone-duo-outer-closed`, inner = `iphone-duo-inner-open`
rotated 90°), merges them into one set (inner then cover per scene, ≤ 10 images) and uploads it,
base set to every locale then each localized set over its own.

```sh
cd <app> && ../_shared/duo-screenshots.sh --no-upload   # frame + merge, touch nothing
cd <app> && ../_shared/duo-screenshots.sh --dry-run     # whole ASC flow, no writes
cd <app> && ../_shared/duo-screenshots.sh               # upload (version must be editable)
```

Config in the app's `.local-screenshots.conf`: `DUO_COVER_MONKR` / `DUO_INNER_MONKR`. Captures come
from the app's `Tools/capture_duo.sh` on the **two-simulator Duo rig**:

- Two booted iPhone Duo sims, one left folded (cover live) and one unfolded (inner live). **The fold
  cannot be scripted** (`simctl`/`devicectl` have no verb; SpringBoard's display service is
  entitlement-gated) and a fresh boot always comes up folded, so unfold one in Xcode's device hub once;
  rigs never boot/reboot/shut down a Duo sim. `capture-lib.sh`: `cap_duo_prepare`, `cap_duo_shot`,
  `cap_duo_sims`, `cap_duo_require`, `cap_duo_active` (posture via `devicectl device info displays`).
- Per-language captures use launch arguments only (a system-language change reboots the sim and drops
  the posture).
- `cap_build_install … none` omits `-sdk` for apps with an embedded watch app.
- Layout rule: wide canvases (inner panel, iPad landscape) use two columns — branch on the available width, not the device.

## License

Copyright (c) 2026 Blaine Miller.

Ark is free software under the [GNU Affero General Public License v3.0](LICENSE)
(AGPL-3.0-only). If you modify it and distribute it, or let people use your
modified version over a network (Hopps is a web app), you must offer them the
source of your version. It comes with no warranty.

Using Ark to build, test or ship your own apps doesn't change your apps' license.
