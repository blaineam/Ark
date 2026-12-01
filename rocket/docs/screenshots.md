# Screenshots — capture → Monkr frame → ASC

> Source of truth: `_shared/update-screenshots.sh` (the pipeline),
> `_shared/screenshots/asc-screenshots.mjs` (the uploader),
> `_shared/screenshots/capture-lib.sh` (capture helpers), `rocket.mjs`
> `cmdShots`/`cmdInitShots`.

`rocket shots <app>` runs the app's own `scripts/update-screenshots.sh` if it
has one, else `_shared/update-screenshots.sh`, from the app dir with the ASC
env injected. **Review mode is the default** — Rocket passes `--no-upload`
unless you say `rocket shots <app> --upload`.

The shared pipeline does three things:

1. **Capture** — runs the app's own `CAPTURE_CMD` (simulator screenshots into
   `SCREENSHOTS_DIR/<rawKey>/`).
2. **Frame** — embeds each raw set into the saved `.monkr` design and renders
   App-Store-ready images headlessly via Monkr.
3. **Replace** — deletes + re-uploads the screenshots for that display type in
   App Store Connect (editable versions only — see gating below).

## `.local-screenshots.conf`

Lives next to the `.xcodeproj`; it's zsh-**sourced**, so plain `KEY=value`
shell syntax. All knobs:

```sh
CAPTURE_CMD="./Tools/capture_screenshots.sh"   # required (unless --skip-capture)
SCREENSHOTS_DIR="screenshots"                  # base dir, project-relative (default shown)
BUNDLE_ID="com.example.App"                    # else auto-detected from build settings
MONKR_DIR="$HOME/src/Monkr"                    # Monkr checkout (required: here, in the env, or "monkrDir" in the rocket config)
LOCALE="en-US"   FORMAT="png"   SCALE="1"      # optional render/upload knobs
PROJECT_PATH="/abs/path.xcodeproj"             # if discovery can't find the project

# One entry per device: "<rawKey>|<.monkr path>|<ASC display type>"
DEVICES=(
  "iphone-6.9|docs/appstore-screenshots/App-iphone.monkr|APP_IPHONE_65"
  "ipad-13|docs/appstore-screenshots/App-ipad.monkr|APP_IPAD_PRO_3GEN_129"
)
```

### The DEVICES schema

Each entry is three `|`-separated parts:

1. **rawKey** — the subdirectory the capture script writes into
   (`SCREENSHOTS_DIR/<rawKey>/*.png`). Also the value `--device <key>` matches.
2. **.monkr path** — the saved Monkr design (project-relative or absolute).
   If it doesn't exist yet, the renderer synthesizes a plain device-frame
   default you can later open in Monkr, polish, and re-save.
3. **ASC display type** — the `screenshotDisplayType` the framed set replaces.
   **A default, not a promise**: the uploader reads every framed image's pixel
   size (PNG IHDR / JPEG SOF, no ImageMagick) and only uploads to a slot that
   accepts it — see [display type follows pixel size](#display-type-follows-pixel-size).

Common display types:

| Device | rawKey convention | ASC display type | Framed size |
|---|---|---|---|
| iPhone | `iphone-6.9` | `APP_IPHONE_67` (1320×2868 / 1290×2796 canvas) or `APP_IPHONE_65` (1284×2778 / 1242×2688 canvas) | captured on a 17 Pro Max; the Monkr **canvas size** decides the slot, and one iPhone set of either size satisfies ASC's iPhone requirement |
| iPad | `ipad-13` | `APP_IPAD_PRO_3GEN_129` | 2064×2752 or 2048×2732 |
| Mac | `mac` | `APP_DESKTOP` | 2880×1800 (or 16:10) — captured from the real app window, needs Screen Recording permission |
| Apple TV | `appletv` | `APP_APPLE_TV` | 3840×2160 |
| Watch 46 mm | `watch-46mm` | `APP_WATCH_SERIES_10` | **416×496** — Monkr device `apple-watch-series-10-46mm` |
| Watch Ultra 49 mm | `watch-ultra-49mm` | `APP_WATCH_ULTRA` | **410×502** — Monkr device `apple-watch-ultra-49mm` |
| iMessage iPhone | `imessage-iphone` | `IMESSAGE_APP_IPHONE_65` | 1284×2778 |
| iMessage iPad | `imessage-ipad` | `IMESSAGE_APP_IPAD_PRO_3GEN_129` | 2048×2732 |

Watch gotcha: the render canvas **must be the exact ASC pixel size** for the
type — 416×496 vs 410×502 are different types, and `rocket init-shots`'
filename mapping deliberately tests `ultra` *before* `watch` so an Ultra
`.monkr` doesn't get mis-typed as Series 10.

### Display type follows pixel size

ASC validates a screenshot's dimensions against the slot it was uploaded to —
**after** the upload. A 1320×2868 frame posted to `APP_IPHONE_65` (which only
takes 1284×2778 / 1242×2688) comes back `IMAGE_INCORRECT_DIMENSIONS`, and the
version then sits in `STATE_ERROR.SCREENSHOT_UPLOADS_IN_PROGRESS` and cannot
be submitted. The `iphone-6.9|…|APP_IPHONE_65` convention dates from when
every Monkr canvas was 6.5″; canvases at the 17 Pro Max's native 1320×2868
are rejected while 1284×2778 canvases
pass by luck. So `asc-screenshots.mjs` now derives the
slot from the framed pixels (`screenshots/lib/display-types.mjs`):

- size matches the conf label → the label stays;
- size matches a different slot → that slot is used and logged as
  `label APP_IPHONE_65 → detected APP_IPHONE_67 (1320×2868)`; the platform
  follows the final type (`APP_DESKTOP` → `MAC_OS`, `APP_APPLE_TV` → `TV_OS`);
- size matches nothing Apple accepts, or one set mixes slots → the run fails
  **before** anything is uploaded.

`--detect-only` prints the resolution for a set without auth or network:

```sh
node _shared/screenshots/asc-screenshots.mjs --detect-only \
  --display-type APP_IPHONE_65 --images screenshots/iphone-6.9/framed
```

Accepted sizes (Apple, 2026-09; iPhone/iPad take either orientation):

| Slot | Sizes |
|---|---|
| `APP_IPHONE_67` (6.9″/6.7″) | 1320×2868, 1290×2796 |
| `APP_IPHONE_65` | 1284×2778, 1242×2688 |
| `APP_IPHONE_61` (6.3″/6.1″) | 1206×2622, 1179×2556, 1170×2532 |
| `APP_IPHONE_58` / `_55` / `_47` / `_40` / `_35` | 1125×2436 / 1242×2208 / 750×1334 / 640×1136 / 640×960 |
| `APP_IPAD_PRO_3GEN_129` (13″) | 2064×2752, 2048×2732 |
| `APP_IPAD_PRO_3GEN_11` | 1668×2388, 1640×2360, 1488×2266 |
| `APP_IPAD_PRO_129` / `APP_IPAD_105` / `APP_IPAD_97` | 2048×2732 / 1668×2224 / 1536×2048, 768×1024 |
| `APP_DESKTOP` | 1280×800, 1440×900, 2560×1600, 2880×1800 |
| `APP_APPLE_TV` / `APP_APPLE_VISION_PRO` | 1920×1080, 3840×2160 / 3840×2160 |
| `APP_WATCH_ULTRA` / `_SERIES_10` / `_SERIES_7` / `_SERIES_4` / `_SERIES_3` | 410×502 / 416×496 / 396×484 / 368×448 / 312×390 |
| `IMESSAGE_APP_*` | same sizes as the matching `APP_*` slot; the label's family (iMessage vs app) is preserved |

Where a size fits several slots (2048×2732, 3840×2160, every iMessage size)
the conf label wins if it is one of them; otherwise the first slot in the
table order does. `rocket init-shots` reads the `.monkr` `canvasSize` and
scaffolds the matching label, so new confs start out right. Unit tests:
`node --test _shared/screenshots/lib/display-types.test.mjs`.

iMessage scenes typically need their own capture script (the app expands
inside the real Messages app); e.g. drive them from a separate
`./Tools/capture_imessage.sh` and point that conf's `CAPTURE_CMD` at it. The shared pipeline only ever runs `CAPTURE_CMD` —
one capture command per conf.

### `rocket init-shots <app>` scaffolding

Finds `.monkr` files in the app (maxdepth 5, skipping `.build*`), maps each
to a display type by filename (`iphone`/`ipad`/`mac|desktop`/`tv|appletv`/
`ultra`/`watch`), guesses the capture script
(`Tools/capture_screenshots.sh`, `scripts/capture_screenshots.sh`,
`Tools/screenshots.sh`), and writes the conf. Refuses to overwrite; skips
apps with no `.monkr` frames.

## Pipeline flags (`update-screenshots.sh`)

```sh
--no-upload        capture + render only (what bare `rocket shots` does)
--skip-capture     reuse existing raw PNGs; just re-render/upload
--dry-run          upload flow does everything except the binary PUTs / commit / ordering
--allow-in-review  upload even when the pending version is WAITING_FOR_REVIEW
--rebuild-monkr    force-rebuild the Monkr static site first
--device <key>     limit to one DEVICES entry (by rawKey)
--create-version <v>  let the uploader create a draft if no editable version exists
```

(`asc-screenshots.mjs --detect-only` checks a framed set's display type
without touching ASC; the pipeline runs that same check before every upload.)

## Capture conventions (`capture-lib.sh`)

App capture scripts source `_shared/screenshots/capture-lib.sh` and only
declare their own devices + scenes. The helpers:

- `cap_resolve_udid "iPhone 17 Pro Max"` — find or **create** the simulator
  (latest iOS runtime).
- `cap_boot`, `cap_clean_statusbar` — boot + App-Store-clean status bar
  (9:41, full bars, 100% battery), `cap_clear_statusbar` on teardown.
  `cap_clean_statusbar` **also terminates every other third-party app on the
  device** — see "Status-bar leaks" below. `cap_set_statusbar` is the override
  on its own, without the sweep.
- `cap_build_install UDID PROJ SCHEME BUNDLE DERIVED [sdk] [dest]` — Debug
  build with `CODE_SIGNING_ALLOWED=NO` into a per-device derived-data dir,
  fresh install. tvOS: pass `appletvsimulator "tvOS Simulator"`.
- `cap_seed` / `cap_seed_bool` — seed UserDefaults before launch (theme,
  demo state, "tutorial seen").
- `cap_launch UDID BUNDLE [route] [routeFlag]` — relaunch, optionally with a
  `-<RouteFlag> <route>` launch argument that the app reads to deep-link
  straight to a scene.
- `cap_screenshot UDID OUT [settle]` — settle (default 2.5 s), `simctl io
  screenshot`, then **verify the status bar** and return non-zero on a leak so
  the rig aborts instead of writing a bad artifact.
- `cap_verify_statusbar PNG` — the check on its own.
- `cap_terminate_foreign UDID [keep…]` — terminate other apps on the device.
- `cap_grab_best` — for variable-readiness UIs (iMessage app expanding inside
  Messages): samples frames over a window and keeps the **largest** file,
  which reliably proxies "fully rendered".
- macOS: `cap_mac_build` / `cap_mac_launch` / `cap_mac_screenshot` capture
  the real app's largest window via `screencapture -l<windowID>` (Screen
  Recording permission required for your terminal).

### Status-bar leaks (another app's name in your screenshot)

Simulators are often shared by many apps. When an app is launched **from another
app** — `openURL`, a share sheet, a system picker, a UI-test runner — iOS draws
a "back to \<App\>" breadcrumb in the leading status-bar slot. A capture then
ships with a *different app's name* on it, and it looks fine at a glance.
It can reach committed, framed, App-Store-ready renders (one app carrying
"◀ OtherApp" or "◀ Messages").

`simctl status_bar override` **cannot clear it** — there is no flag for it
(`xcrun simctl help status_bar`). Measured:

| action | breadcrumb |
| --- | --- |
| `status_bar override` alone | remains |
| terminate the originating app, target still running | remains |
| terminate the originating app **and relaunch the target** | gone |

So the rig does three things, all in the shared layer:

1. `cap_clean_statusbar` sweeps every other third-party app off the device
   before install/launch.
2. `cap_launch` probes the status bar after launching and relaunches (up to
   `CAP_LAUNCH_RETRY`, default 2) if a breadcrumb is present. This covers the
   *self*-breadcrumb case — a scene that opens the camera or a share sheet
   leaves state that the next launch renders as "◀ \<ThisApp\>".
3. `cap_screenshot` verifies every frame and fails the rig on a leak.

The verifier is `screenshots/statusbar-guard.swift` (Vision OCR over the top
strip, no external deps). Knobs, all env vars:

```sh
CAP_APP_NAME="MyApp"        # iPadOS prints the FOREGROUND app's own name in
                            # the status bar — name it so only OTHER apps trip
                            # the guard. Set this in any rig with an iPad leg.
CAP_STATUSBAR_ALLOW="A,B"   # extra literal tokens to accept
CAP_STATUSBAR_STRIP=0.06    # fraction of image height scanned
CAP_STATUSBAR_GUARD=0       # disable the check entirely
CAP_LAUNCH_RETRY=2          # relaunch attempts when a breadcrumb is detected
```

To audit already-captured screenshots:

```sh
_shared/screenshots/scan-screenshots.sh <dir>...
CAP_APP_NAME="MyApp" _shared/screenshots/scan-screenshots.sh MyApp/screenshots
```

Scan **raw** captures, not `framed/` output — framing puts the status bar
inside a device bezel, so a top-strip scan does not apply.

### The per-app screenshot-mode pattern

Every app exposes a gated demo mode the capture script can switch on —
that's the `mode` column in `rocket parity` (it greps for
`ScreenshotMode|ScreenshotScene` in the app's Swift). The pattern:

- The app checks a launch argument / seeded default (e.g.
  `WatchScreenshotMode.isActive`, a `-MyAppLaunchRoute home` arg) and, when
  active, swaps in **deterministic demo data**.
- **PII rule: screenshot mode must show demo data only** — no real accounts,
  debts, locations, or names ever reach a captured frame. The seeded demo
  fixtures are part of the app, not the script.
- Scenes are addressed by route strings (`launch "game"; shot "02-garden"`),
  so the capture script reads as a shot list.

## Monkr headless framing

Framing is done by Monkr's own CLI (`$MONKR_DIR/bin/monkr.mjs render`) against
its `/headless` route — pixel-identical to a manual Monkr export:

- First use installs Playwright + Chromium **into the Monkr checkout** and
  builds the static site (`build/headless.html`); `--rebuild-monkr` forces a
  rebuild.
- Per device: `monkr render <design.monkr> --out <raw>/framed --save
  --format png --scale 1 --screenshots <raw>` — `--save` writes the latest
  screenshots back **into the `.monkr` in place**, so the design stays current.
- Output: `SCREENSHOTS_DIR/<rawKey>/framed/*.png`, ready for ASC.

## Upload gating (asc-screenshots.mjs)

The uploader replaces one display type at a time: resolve app → find version →
get/create the `appScreenshotSet` → **delete existing screenshots** → reserve →
binary PUT(s) → commit (md5 checksum) → set display order. Max 10 images.
The rules that keep it from doing damage:

- **Pixel size decides the slot, before any request.** Every image's size is
  read from its header; a label whose slot rejects that size is replaced by
  the slot that accepts it (logged), and an unaccepted or mixed size aborts
  the run with nothing uploaded — see
  [display type follows pixel size](#display-type-follows-pixel-size).
- **Editable versions only.** `PREPARE_FOR_SUBMISSION`, `DEVELOPER_REJECTED`,
  `REJECTED`, `METADATA_REJECTED`, `INVALID_BINARY`.
- **WAITING_FOR_REVIEW is a soft-skip**: technically writable via the API,
  but uploading would swap screenshots out from under App Review — the
  uploader prints a skip message and exits 0. `--allow-in-review` overrides
  deliberately.
- **No editable version at all → soft-skip** (exit 0, framed images stay
  ready locally), and it **never creates a draft on its own** — only
  `--create-version <v>` does that.
- `--dry-run` runs the whole flow minus the PUTs and the commit/order PATCHes.
- `--download <dir>` is the read-only inverse: pulls the current ASC
  screenshots (any version state, preferring editable → in-review → latest)
  into `<dir>/<locale>/<displayType>/NN.png` as scene references.

There's also `_shared/screenshots/upload-themed.sh`, a batch wrapper that
re-uploads pre-rendered `rendered/<design>/` images for every app's conf at
once (same gating; `--dry-run` / `--create-version` / `--allow-in-review`).

## Tying it into CI

`WITH_SCREENSHOTS=1` on a successful `local-ci-archive.sh` run renders framed
images in review mode (never uploads, never fails the build) — see
[building & signing](building-signing.md).

See also: [metadata](metadata.md) · [QA & submit](qa.md) ·
[troubleshooting](troubleshooting.md)
