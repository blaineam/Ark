# The app pipeline

Every app has the same six stages, always in this order: **lint, build, unit, qa, e2e, cross-device**. A stage starts when
the one before it is done, and a failed stage stops the later ones. Inside a stage the jobs run side by side.

| Stage | What belongs there |
|---|---|
| lint | Checks that read files only: translations, formats, content lists. On Linux where possible |
| build | Compiles the app and all its tests, once. The later stages test these products |
| unit | The app's own logic |
| qa | What the release also asks for: coverage, purchases, migrations, content |
| e2e | The whole app driven like a person would, on each kind of device |
| cross-device | Two or more devices together |

## In an app

`.github/pipeline.json` says what each stage runs. The names in `suites` are the app's soren suites.

```json
{
  "app": "MyApp",
  "builds": { "ios": { "suite": "unit" } },
  "lint": [{ "name": "strings", "suites": ["l10n"], "on": "linux" }],
  "unit": [{ "name": "iphone", "suites": ["unit"], "build": "ios" }],
  "qa": [{ "name": "coverage", "suites": ["coverage"] }],
  "e2e": [{ "name": "iphone", "suites": ["ui"], "build": "ios" }],
  "cross-device": "the app never talks to another device",
  "changes": [
    { "paths": ["*.md", "docs/**"], "jobs": [] },
    { "paths": ["MyAppUITests/**"], "jobs": ["e2e/*"] }
  ]
}
```

- **A stage without jobs** gives the reason instead. Leaving one out is an error.
- **`builds`**: one suite of each `buildGroup` in `soren.config.mjs`. Suites that name the build must share that group.
- **`changes`**: which tests a file touches. The first rule that names a file counts. A file no rule names runs everything,
  so list only what is safe to list.
- **`siblings`**: public repositories the app needs beside it: `{ "repo": "o/r", "ref": "<full commit>", "path": "R" }`.
  With `"from": "Folder"` only that folder of it: `{ "repo": "blaineam/ark", "ref": "…", "path": "_shared/MillerSuite", "from": "MillerSuite" }`.
- **`simulators`**: simulators the suites call by a name of their own: `{ "os": "iOS", "type": "com.apple.…", "name": "…" }`.
- **`xcodegen`**: `true` installs it.

`.github/workflows/pipeline.yml`:

```yaml
name: pipeline
run-name: "${{ inputs.scope == 'full' && 'Full run' || (inputs.scope == 'skip-tests' || contains(github.event.head_commit.message, '[skip tests]')) && 'UNTESTED' || 'Changed parts' }} ${{ inputs.ref || github.ref_name }}"
on:
  push: { branches: [main] }
  pull_request:
  workflow_dispatch:
    inputs:
      scope: { type: choice, options: [changed, full, skip-tests], default: changed, description: A release needs full }
      ref: { type: string, default: '', description: 'Branch, tag or commit to test (blank: the one chosen above)' }
permissions: { contents: read }
concurrency:
  group: pipeline-${{ inputs.ref || github.ref }}-${{ inputs.scope || 'changed' }}
  cancel-in-progress: ${{ inputs.scope != 'full' }}
jobs:
  app:
    uses: blaineam/ark/.github/workflows/app-pipeline.yml@<full commit sha>
    with:
      ark-ref: <the same sha>
      scope: ${{ inputs.scope || (contains(github.event.head_commit.message, '[skip tests]') && 'skip-tests') || 'changed' }}
      ref: ${{ inputs.ref }}
```

## The three modes

- **changed** (the default): lint, build, and only the tests that the changed files touch.
- **skip-tests**: lint and build. By hand, or with `[skip tests]` in the commit message. The run is called UNTESTED.
- **full**: everything. A release (an rc or a plain tag) needs a full run of exactly its commit; the other two never count.

## On a Mac

Nothing here starts by itself on a Mac. By hand, in the app's folder, with the same modes:

```sh
node ../_shared/ci/pipeline/pipeline.mjs run                 # what your changes touch
node ../_shared/ci/pipeline/pipeline.mjs run unit            # one stage
node ../_shared/ci/pipeline/pipeline.mjs run --skip-tests    # lint and build
node ../_shared/ci/pipeline/pipeline.mjs run --full          # everything
```
