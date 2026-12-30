# Soren config schema — `soren.config.mjs`

> **This file is code, and so are its suites.** Run Soren only on projects you trust
> (see the [README](../README.md#run-soren-only-on-projects-you-trust)).

A project plugs into Soren with one file that default-exports a config object.
It lives *with* the project (`<Project>/soren.config.mjs`), or — for a project
that can't carry its own file — as a bundled plug-in at
`_shared/soren/projects/<name>.config.mjs`.

```js
export default {
  name:   'MyApp',                 // display name (required)
  root:   '/abs/path/to/project',  // optional; defaults to this file's directory
  suites: { /* name → suite */ },  // required
  migration: ['core'],             // optional; suites for `soren migrate`
  release:   { requireGreen: [] }, // optional; documentation of the release gate
};
```

## Top-level fields

| field | type | meaning |
|---|---|---|
| `name` | string | Project display name. |
| `root` | string | Absolute project root. All suite `cwd`s resolve against it. Defaults to the directory the config file sits in. |
| `suites` | object | Map of suite name → suite config (see below). |
| `migration` | string[] | Suite names run by `soren migrate`. If omitted, Soren uses any suite tagged `migration`/`regression`. |
| `release` | object | Free-form; `requireGreen: [...]` documents which suites gate a release. |

## Common suite fields

Every suite is `{ type, ... }`. These apply to all types:

| field | type | meaning |
|---|---|---|
| `type` | string | One of the runner types below. Required. |
| `description` | string | Shown in `doctor` / `run` headers. |
| `tags` | string[] | e.g. `['migration']` — drives `soren migrate` selection. |
| `secrets` / `envFrom` | string[] | Credential **env-var NAMES** the suite needs. Names only — values come from the environment, then the 0600 credentials file (only declared names are loaded), then (macOS) a login-keychain generic password whose service is the name — and are masked from all output. |
| `env` | object | Extra environment for the child process (non-secret; use `secrets` for creds). |
| `cwd` | string | Working dir, relative to `root` (type-dependent default). |
| `split` | object | How to share the suite out over several machines (`--shard K/N`): `env` or `arg`, `pieces` with minutes, `always`. See [devices.md](devices.md). |

## Suite types

### `cargo`
```js
{ type: 'cargo', cwd: 'core', package: 'my_crate', args: ['--workspace'], env: {} }
```
Runs `cargo test [-p package] [args…]` in `cwd` (default `core`).
- **Homebrew-rustup fix**: prepends `~/.cargo/bin` to `PATH` and sets `RUSTC`
  so a Homebrew `rust` formula can't shadow the rustup toolchain.
- **iCloud conflict-copy sweep**: before building, moves any `"<name> N.rs|toml|lock"`
  conflict copy under `cwd` aside to `<name>.soren-dup` (reversible — never a
  delete) so cargo's globs see a clean tree.
- Summary parses `test result: ok. N passed; M failed` lines.

### `xcodebuild-test`
```js
{ type: 'xcodebuild-test', project: 'apple/MyApp.xcodeproj', scheme: 'MyApp',
  destination: 'platform=iOS Simulator,name=iPhone 17 Pro',
  platform: 'ios',        // or 'macos' (no simulator boot)
  xcodegen: true,         // run `xcodegen generate` if the .xcodeproj is missing
  derivedDataPath: '',    // optional override (relative paths resolve against the project root)
  extraArgs: [],
  shutdownSimulator: false, // shut the simulator down after the suite, if this run booted it
  collectTestDiagnostics: 'never', // or 'on-failure' (Xcode's default) to attach simulator diagnostics
  cwd: '' }               // optional working dir for xcodebuild (relative to the project root)
```
`collectTestDiagnostics` is passed as `-collect-test-diagnostics` on test runs and
defaults to `never`. With Xcode's own default (`on-failure`), xcodebuild can run
`simctl diagnose` after the last test — even on a passing run — and on a loaded Mac
that gather hangs until its 600 s timeout ("Failure collecting diagnostics from
simulator: Timed out after 600.0 seconds"), adding ten minutes to a green suite.
Set `'on-failure'` on a suite only while you need those diagnostics in the result
bundle to chase a flaky failure. A `-collect-test-diagnostics` in `extraArgs` wins.
Code coverage is unaffected. Test runs collect line coverage (`coverage: false` opts out); set
`SOREN_KEEP_RESULTS=1` to keep each run's `.xcresult` (its path is logged) for per-file digging
with `xcrun xccov view --report`.
`coverageFloor: 39` (xcodebuild test suites) fails a green run whose line coverage is below that percent,
so coverage can't silently drop; set it just under the last measured figure and raise it as tests land.
`coverageExclude: ['SharedPackage', /Regex/]` leaves targets out of a suite's figure — a Swift
package the app links whose own `swift test` suite reports its coverage, so the app suites show the
app's code alone. To leave targets out of every project's figures (a shared or vendored library),
list their names in `~/.soren/config.json`: `{ "prefs": { "coverageExclude": ["SharedKit"] } }`.
`shutdownSimulator` pairs with a **dedicated** simulator (a destination `id=` for a
device only that suite uses). The default named devices are shared: several agents'
UI suites drive the same iPhone at once, and one suite's rotations and launches then
fail another's UI tests. A dedicated device avoids that; `shutdownSimulator` keeps it
from staying booted afterwards. It never shuts down a device that was already running.
With neither `project` nor `workspace`, xcodebuild uses whatever it finds in its
working dir — set `cwd: 'MyAppCore'` to test a Swift package's own scheme in
place (an app project's copy of a local package's scheme has no test action).
Boots the named simulator (best-effort) and runs
`xcodebuild test -project … -scheme … -destination … CODE_SIGNING_ALLOWED=NO
-derivedDataPath /tmp/soren-dd-<project>-<suite>`. The derived-data dir is
namespaced by **project and suite** (both slugified) because suite names are only
unique within a project — many projects declare an `ios`
suite, and a shared `/tmp/soren-dd-ios` made each run evict the previous
project's build products ("note: Removed stale file …"), forcing a near-full
rebuild on every cross-project run. The same project run from a checkout outside
~/Documents (an agent's git worktree) adds `-wt-<hash of the path>`, so two checkouts
never share — and lock — one build database. Set `derivedDataPath` to override.
Pass/fail is read from
`** TEST SUCCEEDED **` / `** TEST FAILED **`. The summary (`N tests, M failed`)
sums XCTest's last `Executed N tests, with M failures` line and Swift Testing's
`Test run with N tests in K suites passed|failed after … [with M issues]` line
(issues count as failures; known issues — `with 2 known issues` or `(including N known issues)` — do not) — a Swift Testing-only bundle
prints `Executed 0 tests` for XCTest, so XCTest alone would read "0 tests". With
neither line present it falls back to `TEST SUCCEEDED` / `TEST FAILED`. Use `workspace` instead of
`project` for a workspace. **Requires macOS + Xcode**; on any other host the
suite is reported `skipped`.

**One build for several suites (`buildGroup`).** Suites with the same `buildGroup: 'ios'` share one derived-data folder.
In VM mode the app is built once per run, with every test target of the scheme, and each later suite of the group tests
those products without a second build. Group only suites with the same scheme, platform, signing, `env` and `coverage`
setting; one that differs, or sources that changed since the build, simply gets its own build.

**Small CI machines.** `SOREN_BUILD_FIRST=1` compiles before the simulator starts, waits for it to settle, then tests, with
ten minutes for any one test. There, `warmup: ['AppTests/PurchaseTests/testLoads']` first runs the named tests once and
ignores the result, to wake a service (StoreKit testing) whose first call can hang; the suite itself still runs every test.

**One build, several CI jobs.** With `SOREN_BUILD_FIRST=1`, `SOREN_BUILD_ONLY=1` compiles a suite's tests and stops; a job
that gets that derived data folder and sets `SOREN_PREBUILT=1` tests it without compiling. `SOREN_VM=0` runs a `vm: true`
suite on the CI machine itself.

**Waiting is not testing.** The time a suite waits for the QA guest is reported as `waitMs`, apart from `ms`.

**VM dialog watcher.** `vm.dismissDialogs` (default `true`), `vm.dialogOwners` and `vm.dialogButtons`
control the guest process that approves permission prompts; see `qa-vm/README.md` for the defaults.

**VM mode (`vm`, macOS suites only).** `vm: true` (or `vm: { host, user, key, timeoutMs, lockTimeoutMs, keepRuns }`)
on a `platform: 'macos'` test suite builds on this Mac (`build-for-testing`, unsigned, coverage on) but runs the
tests in the UTM QA guest, so they never touch the real apps' bundle ids, App Group, keychain or iCloud KVS.
Products are rsynced to the same absolute path in the guest, `test-without-building` runs there (parallel testing
off), and the `.xcresult` comes back so coverage, `coverageFloor`, JUnit and the summary work unchanged. Test-selection
flags in `extraArgs` (`-only-testing:`, `-skip-testing:`, `-testPlan`) are passed to the guest. Host/user/key default
to autodiscovery on the UTM bridge, `soren`, `~/.ssh/soren_vm_ed25519`; env `SOREN_VM_HOST`/`SOREN_VM_USER`/`SOREN_VM_KEY`
override the defaults. Suites take turns on the one VM via a host lock. A stopped guest is started first (`utmctl start`
on the UTM VM whose name matches `utmName` (regex; default `^(soren|macos)$`, env `SOREN_VM_UTM`); waits up to `bootTimeoutMs`, default 4 min, for SSH; set
`autoStart: false` to opt out) and left running for the next suite. If that can't be done (utmctl is refused outside a
logged-in GUI session) or the guest still doesn't answer, the suite fails fast with an
actionable message and `soren` exits **75** (not 1). A guest run that executes 0 tests (stale `-only-testing`) fails instead of passing. UI suites must sign the app and runner ad hoc (see `qa-vm/README.md`). Without `vm`, behaviour is unchanged. Setup: `_shared/qa-vm/README.md`.

### `gradle`
```js
{ type: 'gradle', cwd: 'android', unit: 'testDebugUnitTest',
  connected: 'connectedDebugAndroidTest', javaHome: '/opt/homebrew/opt/openjdk@17',
  gradlew: './gradlew' }
```
`avd` names the emulator to boot for `connected`; without it Soren uses `SOREN_ANDROID_AVD`, else
the first installed AVD.
Runs the `unit` task always (a string, or a list of tasks — e.g.
`['testDebugUnitTest', ':shared:test']` when a pure Kotlin/JVM module's tests
run under `test`, which `testDebugUnitTest` doesn't reach). Runs `connected` (instrumented) tests only when an
emulator is detected via `adb devices`; otherwise it's **gracefully skipped**
with a clear note and the suite still passes on the unit result. `javaHome`
overrides `JAVA_HOME` when the path exists.
Counts come from the unit tasks' JUnit XML (`<module>/build/test-results/<task>/`;
a bare task name reads every module, `:mod:task` just that one) plus the
instrumented runner's `Finished N tests` line. Gradle prints nothing on a green
or UP-TO-DATE/FROM-CACHE test task, but the XML is that task's output, so counts
show either way. When the build fails, only XML written during this run counts —
a compile error mustn't report last run's green numbers.

### `nas-desktop`
Runs checks in the signed-in desktop of a throwaway Windows or Linux VM on the NAS
([`nas-vm`](../nas-vm/README.md)): tray, windows, real session. Run from the Mac.
```js
{ type: 'nas-desktop',
  desktop: 'windows11',                     // or 'debian13-kde'
  prepare: './scripts/cross-build-win.sh',  // optional, on this Mac, before a VM is taken
  put: [{ from: 'dist/app.exe', to: 'C:/Users/qa/app/app.exe' }],
  setup: [],                                // optional, over SSH (no desktop; elevated on Windows)
  run: 'C:\\Users\\qa\\app\\app.exe --self-test' }
```
| field | meaning |
|---|---|
| `desktop` | A guest under `nas-vm/desktops/`. Its base disk must already be built. |
| `run` | A command, or a list run in order until one fails. Windows: one `cmd.exe` line each. Linux: each runs with `bash -e -o pipefail`. |
| `prepare` | Command(s) run on the Mac with `/bin/sh -ec` in `cwd`, with the suite's `env`: build or fetch what `put` copies. |
| `put` | Files to copy in (`from` relative to `root`; `to` a full path in the guest, forward slashes, letters, digits, spaces, `._-`). Parent folders are created. Copy a folder as an archive and unpack it in `setup`. |
| `setup` | Command(s) over SSH after `put`. |
| `timeoutMs` | Limit for each `setup` and `run` command (default 60 min). |
| `prepareTimeoutMs`, `putTimeoutMs`, `bootTimeoutMs` | Defaults 60, 15 and 12 min. |
| `lockTimeoutMs` | How long to wait while another VM is up (default 60 min). |
| `screenshot` | `'failure'` (default), `'always'` or `false`. Saved under `~/.soren/screens/<project>/` and named in the output. Not masked: don't show secrets on screen. |
| `dockerHost` | Where Docker is, e.g. `ssh://user@nas`. Required unless `SOREN_VM_DOCKER_HOST` or `DOCKER_HOST` is set. |

Pass is every command exiting 0. Counts, `soren-coverage:` and `soren-skip:` lines work as in
`cmd` suites, read from the `run` output. `env` and `secrets` reach `prepare` only; nothing is
forwarded into the guest.

Each run boots a fresh VM with **no network** and deletes it afterwards, so copy in everything the
checks need. The NAS runs one VM at a time: the suite waits for a busy one, and its VM carries an
owner token so it never runs commands in, or deletes, someone else's. A boot that fails is tried
once more. If the NAS is unreachable, the base disk isn't built, the VM stays busy or the guest
stops answering, the suite fails as infrastructure and `soren` exits **75** when nothing else
failed. If `soren` is force-killed, its VM stays up: `nas-vm.sh down`. Don't gate on Windows
sleep/wake; it is unreliable in this VM.

### `node-check`
```js
{ type: 'node-check', files: ['desktop/ui/app.js', 'desktop/ui/'] }
```
`node --check` over each file; a directory expands to its `*.js`/`*.mjs`. Fails
on any syntax error or missing file.

### `cmd` / `web`
```js
{ type: 'cmd', cmd: './scripts/smoke.sh', args: ['--fast'], cwd: '.', env: {} }
```
Runs an arbitrary command; pass = exit 0. The universal escape hatch for
anything the built-in types don't cover. When the command is a test runner, the
summary shows its counts (`N tests, M failed`, display only) from the first of:
Swift Testing / XCTest lines (`swift test`), Python unittest (`Ran N tests` +
`FAILED (failures=…, errors=…)`), pytest (`N passed, M failed … in Xs`), cargo
(`test result:` lines), or — when `cmd` is a `gradlew` — the JUnit XML of the
test tasks in `args` (see `gradle`). Otherwise it reads `ok` / `exit N`.

**Skips from cmd suites.** A `cmd` suite that cannot run on this machine for a
reason that is not a failure (a test-only app variant isn't installed, a one-time
System Settings consent hasn't been given) exits 0 and prints a line
`soren-skip: <reason>`. Soren reports it as SKIP with that reason — never PASS — so a
release gate can't be satisfied by a suite that ran nothing. A non-zero exit is
still a failure whatever the output says.

**Coverage from cmd and gradle suites.** xcodebuild suites measure line coverage
themselves; any `cmd` or `gradle` suite can report its own by printing one or more
lines `soren-coverage: {"covered":N,"executable":M,"targets":[{"name":…,"covered":…,"executable":…}]}`
(a script running `swift test --enable-code-coverage` + llvm-cov, a JaCoCo report
task, …). Soren sums them (the last line per target name wins), appends
`· P% lines` to the summary and keeps `coverage` in the run history, exactly like
an xcodebuild suite's.

## Result shape (for reference / new runners)

Each runner returns:
```js
{ name, ok /*bool*/, ms, summary /*short*/, output /*full text*/, skipped? /*bool*/ }
```
`printTable` renders these; `writeJUnit` turns them into `<testcase>`s
(`<failure>` with the tail of `output`, `<skipped>` when `skipped`).

### `hank`

Replay a [Hank](../../hank/README.md) flow (steps against simulators, emulators or browsers) and gate on it.
Hank queues device use itself, so many suites can run without overloading the host.

```js
{ type: 'hank', name: 'login-flow', flow: 'qa/login.flow.json', out: 'soren-artifacts/login',
  // bin: '/path/to/hank'   // else HANK_BIN, else _shared/hank/target/{release,debug}/hank
  // timeoutMs: 1200000 }
```

The suite fails on the first failed step; screenshots saved by the flow land in `out`.

Set `cluster: true` (or `{ needs: 'sim', labels: { os: 'macos' }, waitSecs: 1800 }`) to run the flow on whichever
Hank cluster node has room instead of this machine; the suite reports which node ran it, and reads "no capacity"
(not a failure of the app) when every node was busy.

**Web projects: `serve`.** A flow that drives a browser needs the project's own server. Add
`serve: { cmd: 'node', args: ['serve.mjs'], cwd: '.', url: 'http://127.0.0.1:{port}' }` and Soren starts it on a free port
(`PORT`, `SERVE_PORT` and `SERVE_URL` are set; `{port}`/`{url}` fill into `args`, `env` and `url`), waits until `url` + `ready`
(default `/`) answers, writes a copy of the flow with `${SERVE_URL}` and `${SERVE_PORT}` filled in, runs it, and always stops the
server. A server that never comes up fails the suite with its output (`readyTimeoutMs`, default 60 s). For a plain static
site use `serve: { static: 'docs' }` and Soren serves that folder itself.

**Any suite: `lease`.** `lease: 'web'` (or `sim`, `emu`, `vm`, `build`) holds a Hank capacity slot of that class while the suite
runs, so browser-driving suites (Playwright and friends) share one admission limit with Hank flows and agents.

### Every project at once: `soren all`
`soren all` runs the suites tagged `regression` of every project Soren knows (`--tag screenshots` or any other tag
picks those, `--tag all` runs everything; `--project A,B` and `--skip A,B` narrow the projects). It runs them one project at a time,
holds Hank capacity slots as each suite asks for them (see `lease`), keeps each project's run history, and prints one table at the
end; the exit code is non-zero when any suite failed.

### Running suites on the Hank cluster (`remote`)

`cargo` and `cmd` suites can opt in to run on a Hank cluster node instead of this machine:

```js
{ type: 'cargo', cwd: 'core', args: ['--workspace'], remote: true }
{ type: 'cmd', cmd: 'node', args: ['scripts/check.js'],
  remote: { labels: { os: 'linux' }, tools: ['node'], collect: ['out'], collectBack: true,
            exclude: ['build'], waitSecs: 1800, fallback: 'local' } }
```

The project folder is synced to the node (only changed files; no `.git`, `node_modules`, `target`), the command
runs there, and the output, exit code and any `collect`ed files come back; the summary says which node ran it
(`2 passed, 0 failed (on buildnode)`). Only opt in suites whose command works on Linux (no Xcode, no absolute Mac
paths, no machine-specific `env`). If no node is reachable or has room within `waitSecs`, the suite runs locally
unless `fallback: 'fail'`. `SOREN_NO_REMOTE=1` turns it off everywhere. `include: ['core', 'shared']` limits the sync to
the folders the suite reads (a test that reads a file outside its own folder needs that folder included), and
`maxFileKb` (default 1024) leaves large media out.

To turn suites on without editing a project (and keep project names out of shared files), list them in the
per-user file `~/.soren/remote.json`: `{ "projects": { "MyApp": { "core": { "include": ["core"], "tools": ["cargo"] } } } }`.
Only suites that really take minutes (compiles) are worth it: a 0.2 s check is slower sent away than run here. Needs `~/.hank/cluster.json` (see
`hank cluster add`) and a node started with `--allow-exec`.

### Hank capacity slots (simulators and emulators)
Simulator `xcodebuild-test` suites take a Hank `sim` slot and gradle `connected` suites an `emu` slot
while they run, so every Soren run, agent and Hank flow on the Mac shares one admission limit (see
`hank status`). The per-device locks stay: they keep two suites off the same device; the slot caps how
many run at once (defaults: sim 2, emu 1; `~/.hank/config.json` overrides). A slot is a limiter, not a
gate: with no Hank binary, `SOREN_NO_HANK=1`, or no slot free within an hour, the suite runs without one.

### Picking up an interrupted run

A run that was killed part-way leaves a note of the suites that had passed. The next `soren run` or `soren all` of the
same project carries those passes over and runs only the rest, as long as nothing changed: same checkout, commit and
uncommitted changes, same tools repo, same suite settings, same OS and Xcode, within a day. Failures always run again.

- `--fresh` (or `SOREN_FRESH=1`) runs everything, whatever is noted. Use it after changing a git-ignored input by hand.
- `--resume` also carries over the passes of a run that finished red.
- A carried result keeps its own time and is marked `carriedFrom` in the record and the table. `soren ci` never carries any.
