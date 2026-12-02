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
| Guest VMs: Linux, macOS, Windows | `setup` installs the tooling and fetches/clones base images | boot, snapshot, shared folders, GPU (the VM arm, phase 2) |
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

## Develop

```sh
cargo test && cargo clippy --all-targets -- -D warnings
```

## Safety

Hank runs commands against real devices and accounts you point it at. It never stores credentials. Do not sign a
shared Hank guest into an Apple ID; iMessage work belongs in a dedicated, deliberately non-disposable guest
(phase 4). Licensed AGPL-3.0-or-later with the rest of Ark.
