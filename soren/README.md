# 🦉 Soren

> *"Nothing gets past the night watch."*

A watchful owl that runs your projects' test suites across every platform and
gates releases. Soren is the **QA counterpart to [Rocket](../rocket)**: Rocket
ships apps to the stores, Soren makes sure they're worth shipping first.

Soren is a small, **zero-dependency** Node CLI (pure Node ≥ 18, no `npm install`).
It runs a project's suites — Rust/cargo, iOS & macOS simulator tests, Android
Gradle unit + connected tests, desktop, JS syntax gates, or any raw command —
aggregates pass/fail into one board, writes JUnit/JSON for CI, and exits
non-zero on any regression so a release train can be gated on green.

It is **pluggable for any project** via a single `soren.config.mjs` that lives
*with* the project. The tool itself carries no project-specific knowledge.

```
        ,___,
       (O,O)     S O R E N
       /)_)|     runs your suites · guards your releases
        " "      "nothing gets past the night watch"
       hoo. hoo.   🦉
```

## Install

Zero dependencies — clone/vendor it and run with Node, or link it onto your PATH:

```sh
# run in place
node /path/to/soren/soren.mjs list

# …or put it on PATH
cd /path/to/soren && npm link      # gives you the `soren` command
soren list
```

## Quickstart

```sh
soren setup    MyApp          # guided: register the project + declare cred env vars
soren doctor   MyApp          # probe the toolchain + per-suite readiness
soren run      MyApp          # run every suite; exit non-zero on any fail
soren run      MyApp core     # run just the `core` suite
soren migrate  MyApp          # run only the migration/regression suite(s)
soren ci       MyApp          # CI mode: table + JUnit XML + JSON + strict exit
soren list                    # every project that has a soren config
soren init     MyApp          # scaffold a starter soren.config.mjs
```

Pointed at any project — it does **not** require a particular folder layout:

```sh
soren run /abs/path/to/project           # a dir holding soren.config.mjs
soren run ./some/soren.config.mjs        # a config file directly
cd my-project && soren run .             # the cwd's config
soren run MyApp                          # a registered project (soren setup)
```

The `<_shared>/<Apps>/<Project>/soren.config.mjs` sibling layout (how this repo
uses it) is only a convenient **default fallback**, not a requirement.

## The config — `soren.config.mjs`

A project config is a JS module that default-exports one object:

```js
export default {
  name: 'MyApp',
  // root defaults to this file's directory; all suite `cwd`s are relative to it.
  root: '/abs/path/to/project',

  suites: {
    core:    { type: 'cargo',           cwd: 'core', args: ['--workspace'], tags: ['migration'] },
    ios:     { type: 'xcodebuild-test', project: 'apple/MyApp.xcodeproj', scheme: 'MyApp',
               destination: 'platform=iOS Simulator,name=iPhone 17 Pro' },
    macos:   { type: 'xcodebuild-test', platform: 'macos', project: 'apple/MyApp.xcodeproj', scheme: 'MyAppMac' },
    android: { type: 'gradle', cwd: 'android', unit: 'testDebugUnitTest',
               connected: 'connectedDebugAndroidTest', javaHome: '/opt/homebrew/opt/openjdk@17' },
    ui:      { type: 'node-check', files: ['desktop/ui/app.js'] },
    smoke:   { type: 'cmd', cmd: './scripts/smoke.sh', args: ['--fast'] },
  },

  // `soren migrate` runs these (or tag suites with tags:['migration']).
  migration: ['core'],

  // Optional: which suites must be green before a release is cut (documentation).
  release: { requireGreen: ['core', 'ios', 'macos', 'android'] },
};
```

Every suite object has a `type` (below), an optional `description`, an optional
`tags: [...]`, and — if it needs credentials — `secrets: ['ENV_NAME', …]`
(names only; see [Secrets](#secrets--bulletproof-by-design)).

### Suite types

| type | runs | key fields |
|---|---|---|
| `cargo` | `cargo test` with the Homebrew-rustup PATH fix + an iCloud conflict-copy sweep baked in | `cwd`, `package`, `args`, `env` |
| `xcodebuild-test` | boots a destination + `xcodebuild test … CODE_SIGNING_ALLOWED=NO`, parses TEST SUCCEEDED/FAILED | `project`\|`workspace`, `scheme`, `destination`, `platform` (`ios`\|`macos`), `xcodegen`, `extraArgs` |
| `gradle` | `./gradlew <unit>` always; `<connected>` only when an emulator is up (else skipped with a note) | `cwd`, `unit`, `connected`, `javaHome`, `gradlew` |
| `node-check` | `node --check` over files/dirs (dir → its `*.js`/`*.mjs`) | `files: [...]` |
| `cmd` / `web` | any raw command — the escape hatch for anything above | `cmd`, `args`, `cwd`, `env` |
| `nas-desktop` | commands in the signed-in desktop of a throwaway, network-isolated Windows 11 or KDE VM on the NAS | `desktop`, `prepare`, `put`, `setup`, `run` |

Full field-by-field reference: **[docs/config.md](docs/config.md)**.

### Add a new suite type

Runners live in [`lib/runners.mjs`](lib/runners.mjs). A runner is:

```js
async function runThing(suite, ctx) {
  // ctx = { root, project, env, quiet, mask, log }
  return { name: suite.name, ok: true, ms: 12, summary: 'ok', output: '…', skipped: false };
}
runThing.ready = (suite, ctx) => ({ ok: true, detail: 'why it can/can't run' }); // optional, for `doctor`
```

Register it in the `RUNNERS` map (`type → runner`). That's the only change —
the rest of Soren (config, doctor, run, ci, report) is type-agnostic.

## Run Soren only on projects you trust

**`soren.config.mjs` is code.** Loading it runs it with your full rights, and its suites run whatever
commands it names. `soren list` imports every config it discovers; `doctor`, `setup`, `run`,
`migrate` and `ci` import the one you name. There is no prompt, so treat a cloned repo's config like
its `Makefile`: read it first. A project name that is also a folder under the current directory
resolves to that folder before your registry, so don't run Soren from inside someone else's checkout.

## Secrets — bulletproof by design

Some suites are release-adjacent and touch signing/store credentials (e.g. a
Google Play service-account JSON). Soren's rules:

- **Nothing secret is ever hardcoded or committed.** Config files reference
  credential **env-var names** only, never values.
- **Values come from the environment** (your shell, or CI secrets). That's the
  recommended path — export them and Soren picks them up.
- **Optional persistence** is a per-user `~/.soren/credentials.json`, written
  **`chmod 0600`** by `soren setup`, **git-ignored**. At run time only the names
  this project declares (a suite's `secrets`/`envFrom`, or those given to
  `soren setup` for it) are loaded into the env (an already-set env var always
  wins). Variables you exported in your shell are inherited as usual, and only
  declared ones are masked.
- **macOS keychain fallback**: a declared secret still unset after env + file is
  read from the login keychain — a generic password whose **service** is the
  env-var name (`security add-generic-password -s NAME -w …`). Keeps secrets that
  must never touch a file out of `credentials.json`.
- **Declared values are masked** in streamed logs, captured output and JUnit
  CDATA, including one that arrives split across output chunks. Masking matches
  the exact value only: encoded or reformatted copies, and values under 4
  characters, are not caught.
- **`soren doctor` reports presence only** (`env` / `0600 file` / `macOS keychain` / `MISSING`),
  never a value.

Declare what a suite needs and let `soren setup` / `soren doctor` track it:

```js
android: {
  type: 'gradle', cwd: 'android', unit: 'testDebugUnitTest',
  secrets: ['PLAY_SERVICE_ACCOUNT_JSON'],   // NAME only — value stays in env/0600 file
}
```

## Run history

Every `run`, `migrate` and `ci` is recorded under `~/.soren` (or `SOREN_CONFIG_DIR`), so dashboards like Hopps can
show each app's current QA state:

- `running/<project>-<pid>.json` while a run is in progress (removed when it ends, even on Ctrl-C; a reader treats a
  dead pid as abandoned)
- `runs/<project>/<iso>.json` one record per finished run, newest 200 kept
- `latest/<project>.json` the most recent finished run

A record has the project, kind, `ok`, start/end times, host, and per suite its type, description, destination,
result, duration and summary; failing suites keep the last 2,000 characters of (masked) output. Nothing from the
environment or credentials is written.

`soren add MyApp unit --log run.log --commit <sha> --host my-vm` stores a run that Soren didn't start itself, such as one in a
test VM. The log decides: counts are read from it (Xcode, Swift Testing, cargo, node, Playwright, Soren's own table, or one
`name exit=0 …` line with `--line`), a log without a test result is refused, a failing one is stored as a failure, and a copy
is kept in `~/.soren/evidence`. `--from list.json` does many at once, `--dry-run` only says what it would do.
`soren build MyApp 1.2 34 --commit <sha>` notes which commit a build was made from, so Hopps can judge that build.

`soren import-history` backfills runs made before this existed, from the run tables in Claude Code transcripts,
saved log files, `soren-results.json` snapshots and the Xcode result bundles in Soren's build folders.

## Command reference

| command | what it does |
|---|---|
| `soren setup [project]` | Guided wizard: find/scaffold the config, register the project pointer (non-secret), declare credential env-var names, optionally store values to the 0600 file. Mirrors `rocket setup`. |
| `soren doctor [project]` | Probes `node`, `cargo`/`rustup` (with the PATH fix), `xcodebuild` + available simulators, `adb`/emulator, `java`, `xcodegen`; then per-suite readiness + credential presence. |
| `soren run <project> [suite…]` | Runs all suites (or the named ones), prints the board, exits non-zero on any failure. `--quiet` suppresses child output. |
| `soren migrate <project>` | Runs only the migration/regression suites (`migration: [...]` list, or `tags:['migration'\|'regression']`). |
| `soren ci <project> [suite…]` | CI entrypoint: the board + a JUnit XML (`--junit <path>` / `SOREN_JUNIT`) + a JSON snapshot + a GitHub step summary; strict exit code. |
| `soren list` | Every project with a soren config (Apps layout + bundled `projects/` + registry). |
| `soren init <project>` | Scaffolds a starter `soren.config.mjs` (refuses to overwrite). |

### Environment / config locations

| what | where | notes |
|---|---|---|
| registry (project pointers + prefs) | `~/.soren/config.json` | override dir with `SOREN_CONFIG_DIR`; **non-secret** |
| credentials (opt-in values) | `~/.soren/credentials.json` | `chmod 0600`, git-ignored, masked |
| default Apps root | derived (`.. /..`), or `SOREN_APPS_ROOT` | fallback discovery only |
| CI JUnit / JSON output | `./soren-junit.xml`, `./soren-results.json` | `SOREN_JUNIT` / `SOREN_JSON` override |

## Docs

| doc | covers |
|---|---|
| [docs/config.md](docs/config.md) | the full `soren.config.mjs` schema, every suite type + field, examples |
| [docs/plugging-in.md](docs/plugging-in.md) | how to wire up a brand-new project step by step |
| [docs/ci.md](docs/ci.md) | running Soren in CI, the JUnit/JSON contract, the `_shared`-in-CI checkout pattern |

---

Brand: Soren the owl, the night watch. Licensed under AGPL-3.0-only (see
[LICENSE](../LICENSE)).
