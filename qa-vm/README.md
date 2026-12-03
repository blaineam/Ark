# QA VM — where macOS tests run

Hosted macOS XCTest on the real Mac collides with the user's real apps (same bundle ids, App Group,
keychain, iCloud KVS): it hung test hosts, left stuck app copies running and wedged `syncdefaultsd`.
So macOS Soren suites can run their **tests** in a UTM macOS guest with no iCloud account and no real
apps. The **build** still happens on the host (fast, warm DerivedData); the guest only runs
`xcodebuild test-without-building`.

```
host:  xcodebuild build-for-testing  (CODE_SIGNING_ALLOWED=NO, coverage on)   → /tmp/soren-dd-…/Build/Products
host:  rsync Products → guest, SAME absolute path (so xccov can resolve binaries later)
guest: DEVELOPER_DIR=/Applications/Xcode.app/… xcodebuild test-without-building -parallel-testing-enabled NO
host:  rsync result.xcresult back → existing coverage, coverageFloor, JUnit and summary code runs unchanged
```

> **Use only a disposable, isolated VM.** Setup gives it passwordless sudo, an SSH key with no
> passphrase, auto-login and (for screenshots) screen recording over SSH, and Soren approves its
> permission prompts during runs. Anyone with your host account has root in it, and so does the code
> under test. Never sign in to an Apple ID there, share folders with it or keep anything of value in it.

## Using it from a suite

```js
{ type: 'xcodebuild-test', platform: 'macos', project: '…', scheme: '…',
  vm: true }                       // or vm: { host, user, key, timeoutMs, lockTimeoutMs, keepRuns }
```

Only `platform: 'macos'` test suites honour `vm`; without it nothing changes. Defaults: user `soren`,
key `~/.ssh/soren_vm_ed25519`, host autodiscovered. Overrides (suite value wins over env):
`SOREN_VM_HOST`, `SOREN_VM_USER`, `SOREN_VM_KEY`.

- **Discovery**: last good host (`~/.soren/vm-host`), then `/var/db/dhcpd_leases` (names matching `soren`
  first) and `arp -an` on `bridge100`, restricted to `192.168.64.0/24`, each probed with the key. The guest
  IP can change between boots; nothing needs editing.
- **One VM, one suite at a time**: the test phase takes a host lock (`$TMPDIR/soren-vm.lock`, owner pid
  + age; a dead owner or a lock older than 4 h is taken over). Builds on the host run in parallel; only
  sync + test is serialised. Waiting suites log "QA VM busy".
- **Auto-start**: a stopped guest is started with `utmctl start` (VM name matching `utmName`, default `^(soren|macos)$`, env `SOREN_VM_UTM`) and
  awaited for up to `bootTimeoutMs` (4 min); it is left running. `autoStart: false` opts out.
- **Failure modes**: VM down and not startable (utmctl refused outside a GUI session, no such VM) or unreachable → the suite fails with an actionable message, result
  `vmUnreachable`, and `soren run`/`migrate`/`ci` exit **75** (when nothing else failed), within seconds
  (SSH `ConnectTimeout`), never a hang. A run over `timeoutMs` (90 min) or a dropped SSH session kills the
  remote `xcodebuild`; Ctrl-C / SIGTERM on Soren does too and releases the lock. Test failures are exit 1 as usual.
- **Cleanup**: the guest keeps its last 3 `~/qa/run-*` dirs (`keepRuns`).
- Guest has no source checkout: tests that read the source tree must skip there.

## Building the guest from scratch

`provision-guest.sh` automates what can be automated; **[GUI]** marks steps a human must do in the guest.

1. **Create the VM in UTM** (Virtualize → macOS 12+; Apple silicon, same host). Suggested: 6–8 CPU,
   12–16 GB RAM, 120 GB disk (Xcode is ~30 GB plus DerivedData-free runs), shared network (default),
   no shared folders, no clipboard sharing. Install macOS from the downloaded IPSW.
2. **[GUI] Setup Assistant**: user `soren` (admin), **skip Apple ID / iCloud** — never sign in. Skip Siri,
   analytics.
3. **[GUI] Remote Login**: System Settings → General → Sharing → Remote Login on, allow `soren`. Then on the
   host find the IP (UTM shows it, or `grep ip_address /var/db/dhcpd_leases`) and:
   ```bash
   _shared/qa-vm/provision-guest.sh bootstrap 192.168.64.N   # creates ~/.ssh/soren_vm_ed25519 if missing, installs it
   ```
4. **sudo NOPASSWD** for `soren` (`/etc/sudoers.d/soren-qa`), 5. **Xcode** copied over a tar pipe (keeps
   symlinks/signatures; the host's `/Applications` is only read), 6. **licence accept + `-runFirstLaunch` +
   `DevToolsSecurity -enable` + automation mode** (UI tests without an authorisation prompt), 7. **auto-login,
   no screensaver/lock, no sleep** (UI tests need a live GUI session): all done by
   ```bash
   _shared/qa-vm/provision-guest.sh setup 192.168.64.N [--xcode /Applications/Xcode.app]
   _shared/qa-vm/provision-guest.sh check 192.168.64.N      # verify only
   ```
   **[GUI]** if `setup` prints MANUAL lines: System Settings → Users & Groups → automatic login = `soren`;
   Lock Screen → screensaver Never, require password Never; approve any Privacy & Security prompt for
   Developer Tools / Accessibility the first time a UI test runs.
   **[GUI] Automation mode** — required for UI tests, and the one thing the script cannot do over SSH
   (`automationmodetool` asks for a password on the guest's own terminal). In the guest's Terminal run
   `sudo automationmodetool enable-automationmode-without-authentication`, enter the password, then confirm
   from the host with `provision-guest.sh check <ip>` (it must report "DOES NOT REQUIRE user authentication"; "Automation Mode is disabled" on its own is normal, xcodebuild enables it per test session).
   Unit tests do not need it. Developer mode (`DevToolsSecurity -enable`) is done by the script.
8. **No iCloud account** in the guest (the script warns if one is found). This is the whole point.
9. **Smoke test** from the host: `ssh -i ~/.ssh/soren_vm_ed25519 soren@<ip> 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild -version'`,
   then run a small suite with `vm: true`.
10. **Clone a golden VM**: shut the guest down cleanly and, in UTM, Clone it as `Soren-golden` (never run
    it). Day to day use the clone; if it rots (leftover state, a new Xcode), re-clone from golden. When
    Xcode is updated, update the golden image, not the working clone.

Keep the guest running (or start it before QA); it needs the login screen cleared (auto-login) before SSH
tests that use the GUI will work. Ordinary unit tests only need SSH.

## UI tests in the guest

A `ui-macos` suite with `vm: true` runs its UI tests from the host over SSH. Requirements:

- Automation mode set up (step 7). The guest must be logged in with the GUI session live (auto-login).
- **The suite must sign the app and the XCTest runner ad hoc** (`CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=-`, as the
  apps' `ui-macos` suites already do). With Soren's default unsigned build the copied Apple `XCTRunner` is rejected by
  Gatekeeper in the guest ("… is damaged", "Move to Trash"; xcodebuild reports "crashed with signal kill" or "test
  runner hung before establishing connection"). Do not re-sign by hand and do not click Move to Trash.
- During a Soren VM run a guest watcher (on by default, run as root) presses **Allow**, **Allow Once**,
  **Allow While Using App**, **Allow Full Access**, **OK**, **Continue**, **Not Now** or **Later** on prompts owned by
  `UserNotificationCenter`, `CoreServicesUIAgent`, `ScreenCaptureApprovals`, `CoreLocationAgent`, `NotificationCenter`
  or `UIKitSystem`; never "Don't Allow". `SecurityAgent` (administrator and keychain authorisation) and
  `universalAccessAuthWarn` are left alone. Presses are reported after the run. `vm.dialogOwners` / `vm.dialogButtons`
  replace those regexes, and `vm.dismissDialogs: false` turns it off. It is stopped with sudo after the run, any
  leftover is stopped before the next one, and it ends by itself 5 minutes after the run's time limit. Without it a prompt such as "sshd-keygen-wrapper wants access to control System
  Events" sits over the app, swallows the click and fails the test.
- A VM run that executes **0 tests** (stale `-only-testing`) now fails instead of reading as a pass.

## Screen capture in the guest (App Store screenshots)

`capture-screenshots.sh` builds nothing itself: pass `--app` (a built `.app`) or `--build-cmd`. It syncs the app to the
same path in the guest, sets the guest display, relaunches the app per scene in the logged-in desktop session
(`launchctl asuser`), runs `screencapture -x`, restores the display and pulls the PNGs back. Nothing runs on the host Mac.

**Display size.** The guest's native mode is 1920x1200 points @2x = 3840x2400 px, which App Store Connect rejects.
The guest offers **1280x800 @2x = 2560x1600 px (accepted)**; `capture-screenshots.sh` sets that by default
(`hank/guest/macos/vmres.swift`, compiled in the guest; session-scoped, no UTM change needed) and restores the previous mode afterwards (also on failure/Ctrl-C), and fails if a PNG's pixel size is not 2x the point size (`--expect WxH` overrides). 1440x900 is NOT
offered by the virtual display, so a 2880x1800 capture would need UTM to expose that mode (Display → "Dynamic Resolution",
or a custom resolution in UTM's VM settings) — unnecessary, 2560x1600 is accepted.

**Screen Recording is required, and cannot be granted over SSH (TCC).** Without it `screencapture` fails with
"could not create image from display" (`CGPreflightScreenCaptureAccess()` is false in an ssh-launched process). One-time,
in the guest GUI: System Settings → Privacy & Security → **Screen & System Audio Recording** → **+** and add
`/usr/sbin/screencapture` and `/usr/libexec/sshd-keygen-wrapper` (Cmd+Shift+G in the file picker to type the path), toggle
both on, quit & reopen if asked. Also answer **Allow** to any one-time prompt such as "xctest would like to find devices on
local networks". Then re-run; clone the golden image afterwards so the grant is part of it.

**Clean frames (automatic, restored afterwards).** Before each scene the helper quits every other GUI app in the guest
(Terminal, System Settings, …, via `hank/guest/macos/vmprep.swift`), sets a solid wallpaper (`--wallpaper HEX`), auto-hides the Dock,
hides desktop icons and desktop widgets, and on exit puts the previous wallpaper, Dock/Finder/WindowManager prefs and display
mode back. Two modes: `--mode desktop` (default, whole 2560x1600 frame; the menu bar and its clock remain) and
`--mode window` (one PNG per app window via `screencapture -l <id> -o`, no shadow). `--window-size WxH [--window-pos X,Y]`
fixes the app window's size before capture (Accessibility; verified: 1000x700 pts -> exactly 2000x1400 px). Menu-bar popovers
are not layer-0 windows: open them with `--hook` (osascript click) and use desktop mode.
The Screen Recording consent dialog ("com.apple.sshd-session is requesting to bypass the system private window picker…
Allow", owned by `UserNotificationCenter`) is pressed automatically through Accessibility (`vmprep ax-click '^Allow'`) before
each capture and in a polling loop during it; if one still lands in a frame the capture is retried (max 3). The dialog offers
only Allow / Open System Settings — no persistent option — and macOS re-asks periodically, so the automation is the fix.

**Menu-bar popover:** `--hook qa-vm/hooks/menubar-popover.sh [--env POPOVER_SCENES=remotes]` presses the app's
first status item via Accessibility (`vmprep statusitem`); with `--mode window --window-layers any` the popover is captured as
its own window (`screencapture -l`, transparent corners, arrow included). Verified: 852x1332 px.

Reusable command (popover scene + one window scene, one run):

    qa-vm/capture-screenshots.sh --mode window --window-layers any \
      --hook qa-vm/hooks/menubar-popover.sh --env POPOVER_SCENES=remotes \
      --app "<built MyApp.app>" --out <host dir> --scenes "remotes providers" \
      --launch-args "-MyAppScreenshotMode 1 -MyAppScreenshotScene {scene}"

**No-permission alternative:** XCUITest runs get a screen recording and screenshots from the test runner itself, with no TCC
grant. Set `SystemAttachmentLifetime`/`UserAttachmentLifetime` to `keepAlways` in a copy of the `.xctestrun`, run the UI
tests in the guest, then `xcrun xcresulttool export attachments --path X.xcresult --output-path dir`. The automatic
recording is a fixed 1920x1200 mp4 (frames via `ffmpeg -ss N -i x.mp4 -frames:v 1 f.png`), fine for diagnosis but not an
App Store size; for full-resolution PNGs have the UI test attach `XCUIScreen.main.screenshot()`.

## Known guest differences

- Tests that compare anti-aliasing of rendered images (1x vs 3x, rotated glyphs) can fail only in the guest: the VM's
  software graphics path may render differently. Compare against a hardware-GPU run before trusting or skipping them.
- Soren sets the guest display to 1920x1200 before a run.

## Not in scope here

Flipping apps' `soren.config.mjs` to `vm: true`, and iOS suites (simulators already isolate those).

## Tart guest (instead of UTM)

Soren can use a [Tart](https://github.com/openai/tart) macOS guest instead of UTM. Everything after "find the guest,
start it, get its IP" is identical (SSH, sync, `xcodebuild test-without-building`, coverage, the dialog watcher), so
the guest must meet the same contract as above (user `soren`, key, passwordless sudo, Xcode, auto-login).

```js
vm: { tartName: 'soren' }          // or SOREN_VM_TART=soren; provider 'tart' is chosen automatically
```

To switch every `vm: true` suite at once without editing a project, create `~/.soren/vm.json`: `{ "provider": "tart", "tartName": "soren" }` (a suite's own `vm` object and the `SOREN_VM_*` env vars still win).

Soren runs `tart list`, starts the guest detached with `tart run --no-graphics <name>` if it is stopped, takes its IP
from `tart ip`, and waits for SSH. The guest is left running.

Getting a guest, tested: build it from Apple's installer so it matches your Mac's macOS. `tart create soren27 --from-ipsw
latest --disk-size 70` downloads the newest IPSW your hardware supports (27.2.1 here) and installs it (about 25 minutes, no
clicks). Then first-run setup needs a person: boot it with a window (`tart run soren27`), click through Setup Assistant
(account `admin`, set up the Apple Account later), turn on Remote Login (System Settings, General, Sharing) and automatic
login, then on the host run `SOREN_VM_USER=admin provision-guest.sh bootstrap <ip>` and `... setup <ip>` (each asks for
the password once; `setup` copies Xcode, about 4 GB). Automation mode is then enabled over SSH with
`sudo -n automationmodetool enable-automationmode-without-authentication`. Set `tart set soren27 --display 1920x1200 --cpu 10
--memory 16384` before the first run. Display: at the default 1024x768 a UI test that needs line 25 of an editor visible fails.
Size: with 6 CPUs and 12 GB, one large unit suite hung in a test that does 20 concurrent reads; with 10 CPUs and 16 GB it
passed (4268 tests, 0 failed, the same count and coverage as the UTM guest). Tart guests start empty-handed: size them for your biggest suite.
Screen Recording (App Store screenshots only) is the one grant that needs a click in the guest's own window.

Why not a prebuilt image: Cirrus's `macos-tahoe-vanilla` (24 GB) and `macos-tahoe-xcode` (70 GB download, 140 GB disk) are
macOS 26, and macOS 26 behaves differently from 27 in places: in one UI suite a Settings-window test timed out
on 26 and passed on 27. A guest on an older macOS than the one you ship against is only a smoke test. Keep a golden copy
(`tart clone soren27 soren27-golden`, never run it) and re-clone when the working guest rots.

Tart now lives at github.com/openai/tart (Homebrew tap `openai/tools`; trust the `tart` and `softnet` formulae).
