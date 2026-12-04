# 🐙 Hank

**Drive any device, simulator, emulator, browser or VM from one command line, one MCP server, or one CI step.**
Part of [Ark](../README.md). Use it on its own as a virtualization and device-control tool, or let
[Soren](../soren) use it to gate releases.

> Soren is the owl that judges. Hank is the octopus with the arms.

- **One verb set everywhere:** `screenshot`, `tap`, `swipe`, `type`, `key`, `tree`, `install`, `launch`, `logs`, ...
- **Built for LLM agents:** a built-in MCP server, compact accessibility trees (cheaper than pixels), downscaled screenshots.
- **Won't melt your machine:** capacity limits per platform, one boot at a time, and a host-load gate, shared across every process and agent session.
- **Guided setup:** `hank setup` asks a few questions, shows exactly what it will run, then installs it.
- **Single binary** (Rust) for macOS, Linux and Windows. No daemon, no account, nothing leaves your machine.

## Install

```sh
cd _shared/hank && cargo build --release        # target/release/hank
hank setup                                      # pick the platforms you need
hank doctor                                     # what is ready on this machine
```

## What it drives

| Target | Works today | Next |
|---|---|---|
| Apple simulators: iOS, iPadOS, tvOS, watchOS, visionOS, CarPlay | list, boot, shutdown, screenshot, install, launch, terminate, open URL, logs, clean status bar and light/dark prep | tap, swipe, type (simctl has no input; the HID bridge is next) |
| Android: phone, tablet, Wear OS, TV, Android Auto head unit | everything: boot AVDs by name, screenshot, tap, swipe, type, key, accessibility tree, install, launch, logs, demo-mode prep | Auto head-unit driving |
| Browsers: Chrome, Edge, Firefox | open URL, headless screenshot | click, type, DOM tree (CDP/BiDi); Safari |
| Guest VMs, Linux (QEMU, hardware-accelerated) | create, boot a throwaway or persistent guest in about 30 s, screenshot, tap, swipe, type, key (any guest OS, via the virtual hardware), exec, push, pull, disk snapshot/restore, optional XFCE desktop | shared folders (Linux hosts), GPU passthrough |
| Guest VMs, macOS (Tart, Apple silicon) | boot, shutdown, exec, screenshot (written, untested: needs Tart) | input (use the accessibility-trusted helper in `qa-vm`) |
| Guest VMs, Windows (QEMU + swtpm) | boots a prepared image you supply; screen and input control work the same | the unattended Windows install, exec over OpenSSH |
| Cluster, virtual network and Bluetooth, real devices, iMessage guest | not started | phases 3 and 4 |

## Use

```sh
hank devices                                   # arm:id for everything drivable
hank boot android:avd/Pixel_8                  # prints android:emulator-5554
hank tree android:emulator-5554                # e4 Button "Sign in" id=login @(540,1200) tap
hank tap android:emulator-5554 540 1200
hank screenshot sim:<UDID> --out shot.png --max 1024
hank run examples/android-login.flow.json --out ./artifacts --json
hank lease build -- xcodebuild ...             # queue any heavy command behind everyone else
hank mcp                                       # MCP server on stdio
```

Exit codes: `0` ok, `1` failed, `2` usage error, `75` busy (capacity or load).

### Setup

`hank setup` is interactive on a terminal: choose platforms, answer a few yes/no questions (guest VMs, cluster,
Docker), review the plan, confirm. Scripted: `hank setup --platforms android,chrome,guest-linux --yes`;
preview only: `--plan`. Uses Homebrew on macOS, `apt` on Linux, `winget` on Windows. It never signs in to
anything (Tailscale, Apple ID, stores are yours to do). Windows guests use Microsoft's evaluation edition, so setup
asks you to accept its terms (`HANK_ACCEPT_WINDOWS_EVAL=1` with `--yes` for unattended use). Linux images are
checksum-verified against Debian's `SHA512SUMS`. Override the macOS base image with `HANK_MACOS_IMAGE`.
Apple's licence limits macOS guests to two per Mac, on Apple-silicon Macs.

### Virtual machines

Hank is also a small standalone VM tool. Guests live in `~/.hank/vms/<name>/`.

```sh
hank setup --platforms guest-linux             # QEMU + a checksum-verified Debian image
hank vm_create dev linux                       # throwaway guest: boots from a fresh overlay, deleted at shutdown
hank vm_create desk linux --desktop xfce       # persistent guest with a real desktop (first boot installs it)
hank boot vm:dev                               # ~30 s on Apple silicon (hvf); KVM on Linux, WHPX on Windows
hank exec vm:dev "uname -a"                    # SSH with a Hank-generated key; the guest has no password login
hank push vm:dev ./app.deb /tmp/app.deb        # also: pull
hank snapshot vm:dev clean                     # disk-level, crash-consistent
hank restore vm:dev clean                      # rolls the disk back and reboots the guest
hank screenshot vm:dev --out screen.png        # and tap / swipe / type / key: works for any guest OS
hank shutdown vm:dev
```

Typing sends each key with a 35 ms hold and gap, which stayed byte-exact on a loaded host; faster
timings dropped and stuck keys. Lower it with `HANK_KEY_MS` when the guest keeps up.

Plain `linux` guests use Debian's cloud image, whose kernel has no display drivers: they are text-only and
screenshots show "Display output is not active". Use `--desktop xfce` for anything you want to see. Set
`HANK_VM_WINDOW=1` to watch the guest in a window. Full-state snapshots (`savevm`) are deliberately not used:
they crash QEMU under Apple's hypervisor.

### Store screenshots (Monkr)

`hank shots scenes.json --out screenshots` captures every scene on every target, in parallel across devices, and
writes the layout Monkr and Rocket's pipeline read: `<out>/<locale>/<key>/NN-scene.png` plus `manifest.json`
(file, size, ok/error per shot). A failed scene is reported, never silently skipped; the exit code is 1.

```json
{ "locale": "en-US",
  "targets": [ { "key": "iphone-6.9", "device": "sim:<UDID>", "appearance": "light", "boot": true },
               { "key": "pixel-8",    "device": "android:avd/hank-phone", "boot": true } ],
  "scenes":  [ { "name": "Home", "steps": [ { "do": "open_url", "url": "myapp://home" }, { "do": "wait", "ms": 800 } ] } ] }
```

Each target gets store-clean prep first (9:41 clock, full battery, optional `appearance`) where the platform
supports it. Point `SCREENSHOTS_DIR` in an app's `.local-screenshots.conf` at `--out` and use each `key` as a
`rawKey` to feed `monkr render` unchanged.

### Cluster

Run Hank on every machine you want to use (macOS, Linux and Windows nodes all work), then drive them as one.

```sh
# on each machine
hank node --listen 100.64.0.5:7878 --label gpu=nvidia   # your Tailscale/WireGuard address; prints nothing secret
hank node token                                          # the bearer token this node requires

# on the machine you work from
echo <token> | hank cluster add mac-mini http://100.64.0.5:7878
hank cluster status                                      # os/arch, load, free slots, arms per node
hank boot mac-mini/sim:<UDID>                            # any verb can address node/arm:id
hank cluster run qa/login.flow.json --needs sim --label os=macos --out artifacts
hank cluster batch jobs.json --jobs 8                    # queue many flows, spread by free capacity
```

`cluster run` picks the node with the most free capacity that matches your `--needs` class and `--label`s,
waits (queues) when everything is busy, runs the flow there, and copies its screenshots and files back.
A node holds a slot of the needed class for the whole flow, so work spreads across nodes and never
overbooks one. `cluster run` exits 75 when no node had room within `--wait`.

**Security.** A node runs Hank verbs for anyone holding its token, so it listens on loopback by default
and refuses `0.0.0.0` unless you pass `--any-interface`. Put it on a private network (Tailscale or
WireGuard); there is no TLS in Hank itself, the network is the encryption. Tokens are 256-bit, compared in
constant time, stored `0600`; wrong tokens are slowed down. A node only exposes Hank's verbs (no arbitrary
shell), and one node never proxies to another. `~/.hank/cluster.json` holds the tokens: keep it private.

`scripts/cluster-smoke.sh` starts two isolated nodes and proves all of this (`--with-vm` adds strict VM
queueing). It runs in CI.

### Remote commands

Run a project's own commands (cargo, node, python, shell) on a node instead of this machine, to give your
laptop breathing room. Off by default: a node must be started with `--allow-exec`, which is remote code
execution as that node's user, so run it in a container (see `docker/`) with limited CPU, memory and paths.

```sh
hank cluster exec --project blip --root . --tool cargo --cwd core --collect target/nextest -- cargo test
```

The folder is synced incrementally (size + mtime). Only files git considers part of the project are sent (so ignored
build output never is), plus `.hankignore` names, minus `.git`, `node_modules`, `target` and similar; symlinks are skipped, and
files over `--max-file-kb` (default 1024) are left out. `--include path` narrows the sync to the folders a command really
reads (a test that reads `../shared/x.json` needs `shared` included too), the command runs in a private per-project
workspace on the node (so build caches survive between runs), and output comes back with the job's exit code.
`--collect` copies result files (JUnit XML, coverage) back to the same relative paths under `--out`.

Safety: a job gets a scrubbed environment (no node secrets), a time limit (`--timeout`, killed with its whole
process tree) and an 8 MB output cap; one job per workspace and one heavy `build` lane per node (others queue);
collected files and `--cwd` can never leave the workspace; the node reads a project bundle only after the token
is verified, refuses paths with `..`, absolute paths or symlink components, and enforces size limits.
Exit codes: the job's own (1-63), 124 timed out, 74 cluster problem (no node reachable), 75 no room.
`scripts/exec-smoke.sh` proves all of this and runs in CI.

### CI and runners

- **GitHub Action:** `uses: <owner>/ark/hank/action@main` with `platforms:` (installed through `hank setup`) and
  `run:` (any Hank command). It builds Hank from source on the runner.
- **Ephemeral self-hosted runner:** `hank runner --repo owner/name --plan`, then `--yes`. It refuses public
  repositories (a stranger's pull request could run code on your machine), takes one job, then removes itself.
  Needs `gh` logged in.
- The workflow `.github/workflows/hank.yml` builds, lints and tests Hank on Linux, macOS and Windows.

### MCP

`{"command": "/path/to/hank", "args": ["mcp"]}`. Every verb is a tool named `hank_<verb>`, including the read-only
`hank_doctor`. Installing is deliberately not an MCP tool; an agent can run `hank setup` through your shell
permissions instead. Prefer `hank_tree` to pick tap targets; use screenshots to check how it looks.

### Scheduling

Leases are lock files in `~/.hank/leases/<class>/slot-N` (pid-checked, stale holders are taken over), so they
serialise across processes and agent sessions. Defaults: `sim` 2, `emu` 1, `web` 4, `vm` 1, `boot` 1, `build` 1.
`boot` refuses when its class is full and waits while load is above `max_load` (1.5 x cores). Override in
`~/.hank/config.json`:

```json
{ "capacity": { "sim": 3 }, "max_load": 24 }
```

### Flows

`{"name","device","steps":[{"do":verb,...}]}`. Besides every verb: `wait {ms}`, `expect_text {text,timeoutMs}`,
`expect_no_text`. Stops at the first failed step; screenshots land in `--out`. See [examples/](examples/).

### From Soren

```js
{ type: 'hank', name: 'login-flow', flow: 'qa/login.flow.json', out: 'soren-artifacts/login' }
```

Binary lookup: `bin`, then `HANK_BIN`, then `_shared/hank/target/{release,debug}/hank`.

## macOS guests (Tart)

Hank drives Tart macOS guests over SSH, so plain images work (no Tart guest agent needed). The guest must
trust an SSH key: `HANK_TART_KEY`, else `~/.ssh/soren_vm_ed25519`, else `~/.hank/id_ed25519`. Screen
Recording must be granted once in the guest (System Settings → Privacy & Security).

```bash
hank vm_create --name mac --os macos --image my-golden-guest --width 1280 --height 800   # clones it per run
hank shots examples/mac-guest.shots.json --out shots
```

`boot` clones the image (copy-on-write, discarded at `shutdown`), starts it headless and waits for SSH.
`exec`, `push`, `pull`, `install` (syncs a `.app` to the same path), `launch` (`/path/App.app` or
`"/path/App.app --args x y"`, or a bundle id), `terminate`, `open_url` and `screenshot` all work.
`prepare_shots` sets the display to `width`×`height` points (so 2x pixels: 1280x800 gives the accepted
2560x1600), hides the Dock, desktop icons and widgets, sets a solid wallpaper and optionally
`appearance` light|dark; for a persistent guest `shutdown` puts everything back. Each `launch` quits
other apps first and brings the app to the front, and a Screen Recording consent dialog is pressed
automatically. Window-by-window captures and menu-bar popover hooks stay in `qa-vm/capture-screenshots.sh`
(which finds the Tart guest from `~/.soren/vm.json`).

## Simulator screenshots

`hank shots` drives iPhone/iPad simulators the same way: a target may carry `"install": "/path/App.app"`,
and `launch` takes a bundle id plus launch arguments (`"com.x -route home -AppleLanguages (de)"`,
always a fresh process). `prepare_shots` gives the 9:41 status bar, full battery and light/dark.
`boot` waits (default 10 minutes, `HANK_BOOT_WAIT`) for a free `sim` slot instead of failing, and the
slot count can be raised for one run with `HANK_CAP_SIM=4`.

The shared capture scripts (`screenshots/capture-lib.sh`) take a Hank `sim` slot for the life of the
script, so capture runs, Soren suites and agents share one admission limit.

### Capture guards

`hank shots` carries the guards the app capture scripts rely on, so a scenes file can replace them:

- **Foreign-app sweep:** every simulator `launch` first stops third-party apps other than the one launched
  (an app opened FROM another draws a "back to <App>" breadcrumb that only a relaunch clears).
- **Status-bar guard** (simulator targets, on by default): OCR of the top strip rejects anything but the pinned
  clock. A leak gets one settled retake, then the scene is re-staged (steps run again) up to 3 times, then fails.
  Options on the target: `"guard": {"appName": "MyApp", "strip": 0.032, "allow": "a,b", "time": "9:41"}`, or
  `"guard": false`. `appName` matters on iPad, where the foreground app's own name is in the bar.
- **Settled frames:** a scene with `"settle": true` (or `{"maxChanged": 0.03, "delta": 24, "tries": 12, "intervalMs": 1500}`)
  keeps a frame only once two captures agree, compared at quarter scale through `sips`.
- **System language:** a target with `"language": {"lang": "de", "locale": "de_DE"}` (or the `set_language` verb)
  sets the simulator's language, reboots it and restores the status bar and appearance.

Locales: a target with `"locales": "big8"` (or `["de-DE","ja"]` or `"de-DE ja"`) captures the base set plus one set per
locale into `<key>/<locale>/`, replacing `{locale_args}` in each scene's `launch` with `-AppleLanguages (de) -AppleLocale de_DE`
(`"localeArgs"` overrides the template, `"base": false` skips the English set, `"systemLanguage": true` also switches the
simulator). A scene may set `"appearance": "dark"`, and `"settleMs"` waits before the capture. `${NAME}` in a scenes file is
replaced from the environment (an empty `device` leaves that target out), `"privacy": {"app", "grant": ["camera"]}`
grants permissions and `"uninstall": "bundle"` removes an app first.

Wave-2 options: a scene or target `"seed"` may be a map `{"key": value}` (kinds follow the JSON type; domain from the target's
`"app"`), a scene's `seed` is written before its launch; `"minBytes"` retakes a blank or half-drawn frame once; `"baseArgs"` gives
the base set explicit language arguments; `"guardLocales": false` turns the status-bar guard off for localized sets only;
`"afterLanguage": [steps]` runs after each system-language reboot (warm a heavy first launch); the simulator's language is put
back after localized sets; and `"guard": {"island": true}` waits out a Dynamic Island drawn as a black pill.

Watch simulators: a target with `"guard": {"watchFace": true}` refuses a frame that shows the watch FACE (a missed launch;
OCR of an over-large clock) instead of checking a status bar. `"localeVars": {"default": {"bible": "ASV"}, "de-DE": {...}}`
fills `{bible}` in scenes per locale, and `"beforeSet": "<command>"` runs before each locale set (HANK_LOCALE, HANK_KEY,
HANK_UDID, HANK_VAR_<name> in its environment) only when `hank shots --allow-commands` is given.

UI-test and quality options on a scene (or target): `"background": {"cmd": [...], "ready": "MARKER", "timeoutS": 150}`
runs a command (a UI-test harness that holds the screen) and waits for its marker while the frame is taken, `"before"` runs a
shell command before each attempt (both need `--allow-commands`; `{udid}` is filled in the background command),
`"pickLargest": {"windowS": 16, "intervalS": 2}` (sample frames across a window and keep the largest, for a UI that takes an unknown time to draw), `"attempts"` (default 3), `"content": true` (reject a blank or splash frame), `"burst": 5` (keep the frame most like
five more, dropping a flash), `"region": {"ref", "box": [x0,y0,x1,y1], "maxChanged"}` (the box must match a verified-clean
crop), and the `defaults_write` kind `delete`. `terminate` of an app that is not running succeeds.

Other target options: `"scenes"` (a per-target scene list, e.g. per-locale launch arguments), `"seed": [{"domain",
"key","kind","value"}]` (preferences written before the first scene, also the `defaults_write` verb) and a nested
`key` such as `iphone-6.9/de-DE` for the locale folders. Targets on the same device run one after another.

Not ported: the per-app OCR allow-lists and the Duo (two-display) capture stay in `screenshots/capture-lib.sh`.

## Develop

```sh
cargo test && cargo clippy --all-targets -- -D warnings
```

## Safety

Hank runs commands against real devices and accounts you point it at. It never stores credentials. Do not sign a
shared Hank guest into an Apple ID; iMessage work belongs in a dedicated, deliberately non-disposable guest
(phase 4). Licensed AGPL-3.0-or-later with the rest of Ark.
