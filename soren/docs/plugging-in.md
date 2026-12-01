# Plugging a new project into Soren

Soren carries no project-specific knowledge — a project joins by adding one
config file. Here's the whole flow.

## 1. Scaffold the config

From anywhere:

```sh
soren init MyApp        # writes <Apps>/MyApp/soren.config.mjs if that dir exists,
                        # else _shared/soren/projects/myapp.config.mjs
```

or run the guided wizard, which also registers the project and tracks any
credentials it needs:

```sh
soren setup MyApp
```

## 2. Declare your suites

Edit `soren.config.mjs`. Map each thing you want tested to a suite. Reach for
`cmd` when nothing else fits — it runs any command:

```js
export default {
  name: 'MyApp',
  suites: {
    core:  { type: 'cargo', cwd: 'rust', args: ['--workspace'], tags: ['migration'] },
    ios:   { type: 'xcodebuild-test', project: 'ios/MyApp.xcodeproj', scheme: 'MyApp',
             destination: 'platform=iOS Simulator,name=iPhone 17 Pro' },
    lint:  { type: 'cmd', cmd: 'npm', args: ['run', 'lint'], cwd: 'web' },
  },
  migration: ['core'],
};
```

## 3. Check readiness

```sh
soren doctor MyApp
```

You'll see toolchain probes (node/cargo/xcodebuild/sims/adb/java) plus a
per-suite readiness line, and — if any suite declares `secrets` — a credential
presence report (`env` / `0600 file` / `MISSING`, never a value).

## 4. Run

```sh
soren run MyApp            # everything
soren run MyApp core lint  # a subset
soren migrate MyApp        # just the migration/regression suites
```

Exit code is non-zero if any suite fails, so this drops straight into a
pre-commit hook or a CI step.

## 5. (optional) Register it so it's findable by name from anywhere

`soren setup` records a pointer in `~/.soren/config.json`. After that,
`soren run MyApp` works from any directory without the Apps-sibling layout.

You can also always point Soren at a path directly — no registration needed:

```sh
soren run /abs/path/to/MyApp             # a project dir
soren run ./config/soren.config.mjs      # a config file
cd MyApp && soren run .                  # the current project
```

## 6. Need a new kind of test?

If none of `cargo` / `xcodebuild-test` / `gradle` / `node-check` / `cmd` fit,
add a runner — see the "Add a new suite type" section of the top-level README.
It's a single function plus one line in the `RUNNERS` map.
