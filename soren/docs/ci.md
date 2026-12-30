# Soren in CI

`soren ci <project>` is the CI entrypoint. It:

- runs the selected suites (all, or named ones),
- prints the board,
- writes **JUnit XML** (`--junit <path>`, or `SOREN_JUNIT`, default
  `./soren-junit.xml`) for the CI's test reporter,
- writes a **JSON snapshot** (`SOREN_JSON`, default `./soren-results.json`),
- appends a **GitHub Actions step summary** table when `GITHUB_STEP_SUMMARY` is set,
- exits **non-zero** if any suite failed.

```yaml
- run: node /path/to/soren/soren.mjs ci MyApp core desktop --junit soren.xml
- uses: actions/upload-artifact@<full-commit-sha>   # v4
  if: always()
  with: { name: soren-junit, path: soren.xml }
```

## Security

A project's `soren.config.mjs` and its suites are code from the checkout, so a CI run executes
whatever a pull request put there.

- Use `on: pull_request`, never `pull_request_target` (it hands a fork's code your secrets).
- Set `permissions: contents: read`.
- Set `persist-credentials: false` on every checkout. Otherwise the token stays in `.git/config`,
  where the tests can read it.
- Pin the tools repo and every action to a full commit SHA.
- Give secrets only to jobs that run on refs you control.

## Secrets in CI

Pass credentials as normal CI secrets → environment variables. Soren reads them
from the env, and masks their values out of logs and the JUnit CDATA. Never put
a secret in `soren.config.mjs`; declare only the **name** under a suite's
`secrets: [...]`.

```yaml
env:
  PLAY_SERVICE_ACCOUNT_JSON: ${{ secrets.PLAY_SERVICE_ACCOUNT_JSON }}
```

## Running Soren when it lives in a *separate* repo from the project

If your project's CI checks out only the project (and Soren lives elsewhere,
e.g. a shared tools repo), check Soren out **alongside** the project so the same
relative path works as it does locally. Put both under the workspace:

```yaml
# at the top of the workflow:  permissions: { contents: read }
- uses: actions/checkout@<full-commit-sha>   # v4
  with: { path: MyApp, persist-credentials: false }   # the project → $GITHUB_WORKSPACE/MyApp
- uses: actions/checkout@<full-commit-sha>   # v4
  with:
    repository: your-org/tools-repo      # the repo that CONTAINS soren/
    ref: <full-commit-sha>               # update deliberately
    path: _shared                        # → $GITHUB_WORKSPACE/_shared
    persist-credentials: false
    token: ${{ secrets.TOOLS_REPO_TOKEN || github.token }}   # drop if the tools repo is public
- name: QA
  working-directory: MyApp
  run: node ../_shared/soren/soren.mjs ci MyApp
```

`../_shared/soren/soren.mjs` from inside `MyApp/` resolves exactly like the
local `<Apps>/MyApp` ↔ `<Apps>/_shared` sibling layout. Because Soren is
zero-dependency pure Node, there is nothing to install after checkout.

> If the tools repo is **public**, drop the `token:` line entirely. If it's
> **private**, `github.token` can't read a second repo, so provide a fine-grained
> token that can only read that repository (or a read-only deploy key) as a secret,
> here `TOOLS_REPO_TOKEN`.

An alternative, if you can't add a cross-repo checkout, is to **vendor** Soren
(copy `soren/` in) — it's small and self-contained. The checkout-alongside
approach keeps a single source of truth.

## Apps on GitHub's Macs

GitHub's standard macOS runners are free for public repositories, five jobs at a time per account. One reusable
workflow, `.github/workflows/apple-qa.yml` in this repository, runs an app's own soren suites there, one job each. In the app:

```yaml
# .github/workflows/qa.yml
name: qa
on:
  push: { branches: [main] }
  pull_request:
  workflow_dispatch:
permissions: { contents: read }
concurrency: { group: 'qa-${{ github.ref }}', cancel-in-progress: true }
jobs:
  qa:
    uses: <owner>/<tools repo>/.github/workflows/apple-qa.yml@<full commit sha>
    with: { app: MyApp, ark-ref: <the same sha>, suites: '["unit","ui"]' }
```

```js
// soren.config.mjs
github: { repo: 'owner/MyApp', workflow: 'qa.yml' },
```

- **No secrets.** The workflow takes none, so a stranger's pull request can't reach any. Never use `pull_request_target`.
- **Signing.** Suites with `signing` build for the simulator with ad-hoc signing there (`SOREN_ADHOC_SIGN=1`): the
  entitlements are embedded and nothing needs a certificate. A suite that needs a real profile (a device or signed Mac
  build) stays on a Mac that has one.
- **Results.** `soren pull` (Hopps runs it every 10 minutes) fetches finished runs into `~/.soren`, so the QA cards show
  them. It reads runs of the repository's own code only (push, schedule, started by hand), never a pull request's.
- **A red run.** Use GitHub's "Re-run failed jobs": the green suites keep their results.
- Never attach your own Mac to a public repository as a self-hosted runner.
