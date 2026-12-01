# Organizer sweep — refreshing App Store crashes without clicking through Xcode

Apple's App Store Connect API has no endpoint for App Store production crash logs. Xcode Organizer fetches them
through a private endpoint and caches them under `~/Library/Developer/Xcode/Products/<bundleId>[ (macOS|tvOS|visionOS|watchOS)]/Crashes/`,
which Hopps' `asc-organizer` collector imports hourly (`lib/organizer.mjs`, `lib/collectors/organizer.mjs`). That
cache only moves while Organizer *shows* an app + platform, so without a human it goes stale for months.

`lib/organizer-sweep.mjs` makes Xcode show each app + platform itself.

## How it works

Xcode registers an `xcode://` URL scheme, and Organizer's own navigation history (`Products/NavigationHistory.json`)
reveals the form it uses internally:

```
open -g "xcode://organizer/crashes/view?rootBundleId=<bundleId>&platformId=<iOS|macOS|tvOS|visionOS|watchOS>"
```

Opening that URL makes Xcode open the Organizer (creating the window if it is closed), select that app + platform
on the Crashes report, and re-list it. `-g` keeps Xcode in the background, so the owner's front window never
changes. **No UI scripting, Accessibility or Automation permission is involved** — `open(1)` is all it takes.

Per target the sweep records the mtime of `Crashes/ListablePoints.json`, opens the URL, and polls (1 s) until the
mtime changes (or the file appears) — observed on Xcode 27.1: ~2 s per target. Afterwards the hourly collector
imports the fresh cache as usual (or run `hopps collect asc-organizer`).

Verified on Xcode 27.1 / macOS 27: `platformId=iOS` and `macOS`; `tvOS` created
`<bundleId> (tvOS)/Crashes/ListablePoints.json` from nothing. `visionOS`/`watchOS` follow the same naming but were
not exercised. This relies on Xcode's own URL scheme, which Apple does not document, so another Xcode may differ.

### What a full sweep covers

`targetsFor(apps, cfg)`: every non-archived app that **either has an App Store listing** (the `appstore-public`
collector's `snapshots` row `source='appstore', key='listing'` with a `trackId`) **or already has an Organizer cache
folder** — never every app with a bundle id (apps outside the App Store never appear in Organizer). Each
such app is swept on every platform the cache knows (`com.x.App`, `com.x.App (macOS)`, …; iOS when there is no
folder yet). Overrides in `~/.hopps/config.json`:

```json
"crashes": {
  "sweep": {
    "extraTargets": [{ "bundleId": "com.x.App", "platform": "visionos", "label": "App" }],
    "skip":         [{ "bundleId": "com.x.Legacy", "platform": "ios" }],
    "idleSeconds": 300,
    "minAgeSeconds": 600,
    "acceptSeconds": 10,
    "launchSettleSeconds": 20,
    "quitXcodeIfLaunched": true,
    "xcodePath": "/Applications/Xcode.app"
  }
}
```

| key | default | meaning |
| --- | --- | --- |
| `extraTargets` | `[]` | app + platform pairs to add (platforms the cache doesn't know yet) |
| `skip` | `[]` | pairs to leave out |
| `idleSeconds` | 300 | defer the sweep while the owner touched keyboard/mouse less than this long ago (`--force` / `force: true` ignores it) |
| `minAgeSeconds` | 600 | a target listed more recently than this is skipped as fresh (full sweeps only; `only` always refreshes) |
| `acceptSeconds` | 10 | how long to wait for the URL to show up in `NavigationHistory.json` before calling the target `not in Organizer` |
| `launchSettleSeconds` | 20 | wait after launching Xcode before the first URL |
| `quitXcodeIfLaunched` | true | quit Xcode at the end only when the sweep launched it |
| `xcodePath` | `/Applications/Xcode.app` | which Xcode to launch / look for |

`crashes.organizerDir` (shared with the collector) relocates the cache root.

### Deferrals (`ran: false`, with `reason`)

- `user active (idle 12s < 300s)` — HID idle time from `ioreg -c IOHIDSystem`. Skipped with `force`.
- `screen locked` / `no GUI session` — from `ioreg -n Root -d1 -a`: `IOConsoleLocked`, and the `IOConsoleUsers`
  entry with `kCGSSessionOnConsoleKey` (carries `CGSSessionScreenIsLocked` while locked). Only the unlocked state was
  verified live; the locked keys are what macOS documents.
- `Xcode busy: sheet on …` / `dialog: …` — a modal sheet or alert in Xcode. Only detectable when Accessibility is
  granted (below); nothing is ever dismissed. Checked before the first URL, and again right after launching Xcode
  (license / additional-components sheets): in that case the launched Xcode is left running for the owner.
- `Xcode launch failed` / `Xcode did not start within 60s` / `no targets`.

A target that Organizer does not know (not on App Store Connect, or a platform it has no record for) never enters
`NavigationHistory.json`; it is reported as `refreshed: false, error: 'not in Organizer'` after `acceptSeconds`
and does not fail the sweep.

### Xcode handling

- Never killed, never relaunched. If it is not running: `open -g -a Xcode`, wait for the process, settle, sweep,
  then `osascript 'tell application id "com.apple.dt.Xcode" to quit'` (only because the sweep launched it, and only
  with `quitXcodeIfLaunched` ≠ false). If that quit is refused (Automation for Xcode not granted to the binary),
  Xcode is left running and the log says so. An Xcode that was already running is never sent ⌘Q.
- The frontmost app is read via `lsappinfo front` before the sweep. `open -g` never fronts Xcode, but if Xcode is
  frontmost at the end anyway, it was not before, and the owner has not touched the Mac since the sweep began, the
  previous app is re-activated with `open -b <bundleId>` (no permission needed).

### Permissions

None for the sweep itself. One optional and one conditional:

- **Accessibility** (optional — enables the modal-sheet check only): System Settings ▸ Privacy & Security ▸
  Accessibility ▸ **+** ▸ add the Node binary the LaunchAgent runs: `/usr/local/bin/node` (from
  `~/Library/LaunchAgents/dev.ark.hopps.plist`, `ProgramArguments[0]`; TCC attributes the request to that
  executable). Then System Settings ▸ Privacy & Security ▸ Automation ▸ **node** ▸ System Events. The log line
  `no Accessibility for <binary> — modal-sheet check skipped` names the binary a given run was attributed to. Run
  from another app (a terminal or editor), `osascript` may be refused with `-1743` without a prompt; the
  LaunchAgent's own node gets the usual Automation prompt the first time, and Accessibility must be added by hand.
  Granting this to `node` grants it to every script that same binary runs, so skip it unless you want the check.
- **Automation ▸ Xcode** (conditional — only to quit an Xcode the sweep launched): System Settings ▸ Privacy &
  Security ▸ Automation ▸ **node** ▸ Xcode. Without it the launched Xcode stays running (harmless, in the background).

## CLI

```
hopps organizer-sweep                       full sweep (deferred while you're active: use --force)
hopps organizer-sweep --force               ignore the idle-time deferral
hopps organizer-sweep --only=com.example.MyApp:ios,com.example.MyApp:macos
hopps organizer-sweep --timeout=45          per-target wait in seconds (default 90)
```

Prints a per-target table (`listed before (UTC)` · `refreshed` / `fresh (listed 9m ago)` / `not in Organizer` /
`no re-list within 90s …`) and exits 1 when nothing was refreshed. Loads config and apps exactly like `hopps collect`.

## Module API (for the scheduler)

```js
import { sweep, targetsFor, userActiveSeconds, accessibilityGranted } from './lib/organizer-sweep.mjs';

const r = await sweep({ cfg, apps, log: (m) => log('organizer-sweep', m), only: null, force: false, timeoutMs: 90_000 });
// r = { ran, reason?, accessibility, xcode: { wasRunning, launched, quit }, refreshed,
//       targets: [{ bundleId, platform, label, before, after, refreshed, skipped?, error? }], durationMs }
```

- `only`: `[{ bundleId, platform }]` or the CLI string `"id:platform,id:platform"`; bypasses the listing filter and
  the fresh-skip (a crash-count jump wants that one app now). Platforms: `ios` (default), `macos`, `tvos`,
  `visionos`, `watchos` (any case; `xros`/`iphoneos`/`osx` aliases accepted).
- `timeoutMs` is per target (default 90 s). A refreshed target takes about 2–3 s, so a full sweep of a few dozen
  targets finishes in minutes; each timeout adds its full wait.
- `sweep` is safe to call while the collector runs; it only reads the cache. Run the `asc-organizer` collector
  afterwards to import what it fetched.
- Tests inject `probes` (any subset of `defaultProbes`) and `list`/`listed` — see `lib/organizer-sweep.test.mjs`.

## Failure modes observed

- **Same view, no re-list.** Re-opening the URL Organizer is already showing does nothing (no mtime change). Xcode
  also keeps an in-memory listing for roughly 10 minutes after it last showed a view: a URL opened within that
  window is *accepted* (lands in `NavigationHistory.json`) but not re-listed. That is why fresh targets are
  skipped: a view someone looked at minutes earlier reports `no re-list within 90s`, then refreshes in about a
  second once the window has passed. Targets that were accepted but not re-listed are retried once at the end of the
  sweep (nudging Organizer to another target first when it is still on that view).
- **Unknown bundle.** A `rootBundleId` Organizer has no record for is ignored silently: no folder, no history
  entry, no visible error — reported here as `not in Organizer`.
- **First run creates folders.** Apps never shown before get `Crashes/ListablePoints.json`
  created from nothing within ~2 s; counted as refreshed with `before: null`.
- **Launch path untested.** Xcode was already running (launched by someone else) during every live run, so the
  launch → settle → sweep → quit path was exercised only in the unit tests.
- **`node hopps.mjs …` prints Node's SQLite `ExperimentalWarning`** (pre-existing for every command; the shebang's
  `--no-warnings=ExperimentalWarning` only applies when the file is executed directly).
