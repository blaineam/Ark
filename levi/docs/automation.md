# Automation

> Where Levi sits in the pipeline, how agents drive it, and how CI gates on it. The suite-wide wiring lives in [`../../docs/PIPELINE.md`](../../docs/PIPELINE.md) — this doc is Levi's slice.

## Pipeline position

```
build the thing → soren (QA) → knox (security) → monkr (screenshots) → levi (language) → rocket (ship)
```

Levi runs **after** the feature settles (strings stop changing) and **before** Rocket cuts the release (so the localized store copy and catalogs ride the same build). The release-time invocation is two commands:

```sh
node _shared/levi/levi.mjs translate MyApp          # fill every gap, every surface
node _shared/levi/levi.mjs lint MyApp --ci          # then prove nothing is broken
```

Both are idempotent and drift-aware: a second run is a no-op unless en-US moved. `rocket loc translate` is the same thing — it delegates here.

## Agentic usage (Claude Code / Ari)

Levi is built to be driven by an agent — deterministic commands, machine-readable exit codes, gap-driven idempotence, and no interactive prompts outside `setup`. The loop an agent should run:

```sh
levi status MyApp                        # read the board
levi translate MyApp --dry-run           # see the plan (no AI spent)
levi translate MyApp                     # fill gaps (writes files only)
levi lint MyApp --ci                     # verify; exit code is the verdict
git diff                                 # the agent reviews its own diff like any change
```

Prompts that work verbatim in Claude Code:

> "Run levi status --all and fill any localization gaps in apps I've touched this week, then show me the diffs."

> "Before we ship Haven 1.7: levi translate Haven, levi lint Haven --ci, and summarize what changed per locale."

Two composition notes:

- **Levi's own engine can *be* the agent's engine.** Under Claude Code, the default `claude-code` provider means translation quality tracks whatever model the session runs. Headless/cron contexts should pin `--provider anthropic-api` (key from env) so nothing depends on an interactive login.
- **Ari closes the local loop.** With Ari's Local Inference API enabled, `levi translate --provider ari --model 'Provider::model'` routes through any model Ari reaches — including on-device. Verify a model on one locale before sweeping eight.

The suite convention holds: **AI writes files, humans (or explicitly-invoked Rocket commands) ship them.** Levi has no push path, so an agent driving it can't publish anything by accident.

## CI recipes

**Treat CI as running the repo's code.** `lint` and `audit` import `levi.config.mjs`, so on a pull
request they run whatever that PR put in it. In every workflow:

- use `on: pull_request`, never `pull_request_target` (it hands a fork's code your secrets);
- set `permissions: contents: read`;
- set `persist-credentials: false` on every checkout. Otherwise the token stays in `.git/config`,
  where the project's code can read it;
- pin the tools repo and every action to a full commit SHA;
- if the tools repo is private, use a fine-grained token that can only read that one repository.

`lint` and `audit` need no AI, no secrets, and no network, so they're free to run on every push. They are not safe on code you don't trust (see above). `audit --deep` needs macOS + Xcode. `translate` needs a provider; the suite's default posture is local-first (translate on the Mac, let CI verify), because a gate that needs a missing secret just teaches you to ignore the gate.

**Verification gate (any runner, add to an existing qa.yml):**

```yaml
  localization:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@<full-commit-sha>   # v4
        with: { path: MyApp, persist-credentials: false }
      - uses: actions/checkout@<full-commit-sha>   # v4
        with:
          repository: your-org/tools-repo      # the repo that holds _shared
          ref: <full-commit-sha>               # update deliberately
          path: _shared
          persist-credentials: false
          token: ${{ secrets.SHARED_REPO_TOKEN || github.token }}   # drop if the tools repo is public
      - name: Localization gate — no gaps, no broken placeholders
        working-directory: MyApp
        run: |
          node ../_shared/levi/levi.mjs audit MyApp --ci
          node ../_shared/levi/levi.mjs lint MyApp --ci
```

The double-checkout reproduces the local `Apps/MyApp ↔ Apps/_shared` sibling layout; it's the same pattern Soren's CI doc uses, with the same caveat — if your copy of the tools repo is private it needs `SHARED_REPO_TOKEN` or the checkout 404s and the gate rusts red.

**Compiler-proven audit (macOS runner, heavier — run on rc tags, not every push):**

```yaml
      - name: Deep localization audit
        working-directory: MyApp
        run: node ../_shared/levi/levi.mjs audit MyApp --deep --ci
```

**Auto-translate in CI (opt-in, costs API money):** the API key is in the same process that imports
`levi.config.mjs`. Run this only on refs you control (a push to your protected branch, or
`workflow_dispatch`), never on pull requests.

```yaml
      - name: Fill localization gaps
        working-directory: MyApp
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
        run: node ../_shared/levi/levi.mjs translate MyApp --provider anthropic-api
      # then commit the diff back, or upload it as an artifact for review
```

Treat auto-translate's output like any bot PR: a human approves the diff. The provenance headers and `state: translated` markers make the review scoped and fast.

## Scheduling

A weekly sweep keeps every app current without thinking about it:

```sh
# cron / launchd / scheduled agent: Monday 9am
node _shared/levi/levi.mjs status --all          # board → notification
node _shared/levi/levi.mjs lint --all --ci       # fail loudly if anything broke
```

Gaps found → run `translate` per app locally (or let your agent do it) and review the diffs with the morning coffee.
