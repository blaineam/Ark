# The pipeline — wiring Soren, Knox, Monkr, Levi, and Rocket together

> The suite's operating manual: how a change travels from "compiles on my Mac"
> to "live in every store, in eight languages, with framed screenshots" — by
> hand, by agent, or in CI. Each tool's own README/docs cover its internals;
> this doc covers the seams.

## The shape

```
 stage        tool                command                        gate
 ─────        ────                ───────                        ────
 1 build      (your editor)       xcodebuild / cargo / gradle    it compiles
 2 QA         soren 🦉            soren run <App>                every suite green
 3 security   knox 🦊             knox audit <App>               no new crit/high (knox diff)
 4 shots      rocket+monkr 🐵     rocket shots <App>             framed renders reviewed
 5 language   levi 🐆             levi translate <App>           levi lint <App> --ci green
 6 ship       rocket 🦝           rocket release <App> <ver>     you, reading the summary
                                  rocket submit <App> <ver>
```

Ordering rationale: QA before security so Knox audits code that works;
screenshots before language so localized store pages and framed shots land in
the same release; language immediately before ship so translations cover the
final strings (translating mid-feature wastes AI money on copy that changes).

Two invariants hold everywhere:

- **AI writes files; only explicit ship commands publish.** Levi and Knox
  produce diffs and reports. Rocket's store writes are `--apply`/submit-gated.
  An agent driving the whole pipeline cannot publish by accident.
- **Every gate is an exit code.** `soren run`, `knox diff`, `levi lint --ci`,
  `levi audit --ci` all exit non-zero on failure, so the same commands work in
  a shell `&&` chain, an agent loop, or a workflow YAML.

## Per-app onboarding (once per app)

```sh
rocket setup                     # registers the app (name, dir, bundle id) — every tool reads this
soren init <App>                 # scaffold soren.config.mjs, declare the suites
knox init <App>                  # scaffold knox.config.mjs, declare scope + threat model
rocket init-meta <App>           # scaffold appstore-metadata.md
rocket init-shots <App>          # wire .local-screenshots.conf to the .monkr designs
levi status <App>                # zero-config for catalogs/store/android; add levi.config.mjs only for web JSON
```

Doctor commands verify the wiring without doing work: `soren doctor <App>`,
`knox doctor`, `levi doctor`, `rocket parity <App>`.

## The local flow (a release, end to end)

```sh
# 1–2: the change is in; prove it works
soren run MyApp                          # all suites, all platforms
# 3: security pass (first-line AI audit; not a substitute for expert crypto review)
knox audit MyApp && knox diff MyApp      # diff exits 2 on a new crit/high
# 4: screenshots, if UI changed
rocket shots MyApp                       # capture + frame, review-only by default
# 5: language — fill gaps, verify
levi translate MyApp                     # catalogs + store copy + android + web, drift-aware
git -C MyApp diff                        # review the translations like any diff
levi lint MyApp --ci                     # placeholder/length/glossary gate
# 6: ship
rocket release MyApp 1.2.0               # draft + meta + build + shots (stops before submit)
rocket submit MyApp 1.2.0                # attach build + open review submission
```

Steps you don't need, you skip — every command is idempotent and drift-aware
(`levi translate` twice is a no-op; `soren run` is always safe).

## Agentic operation (Claude Code / Ari)

The suite is deliberately agent-shaped: deterministic flags, `--dry-run`
everywhere it matters, machine-parseable exit codes, no interactive prompts
outside the `setup` wizards, and no hidden state (configs are files; reports
are files). Practical patterns:

**The whole pipeline in one ask.** In Claude Code, from the app repo:

> "Run the release pipeline for MyApp: soren run, knox audit + diff, levi
> translate + lint, then rocket release MyApp 1.2.0 and show me the summary.
> Stop and show me output at any red gate."

The agent chains the commands, reads exit codes, and stops where a human
should look. The dangerous end (`rocket submit`, `--apply` store writes) stays
a separate, explicit instruction.

**Levi inside an agent is self-hosting.** Its default `claude-code` provider
shells out to the same CLI the agent runs on, so translation quality tracks
the session's model. Headless contexts (cron, CI) pin `--provider
anthropic-api` instead.

**Ari as the local brain.** Knox and Levi both speak Ari's loopback inference
API (`--provider ari`), which reaches any model Ari has configured — cloud or
on-device. One Settings toggle in Ari, one keychain token, and the pipeline's
AI legs run through whatever model you point them at. (Knox refuses models
that can't sustain its tool loop rather than degrading silently; Levi is
single-shot and more forgiving — verify one locale before sweeping eight.)

**Subagent rule of thumb:** give an agent the *gate commands* and let it
decide the order; don't give it the ship commands unless you asked it to ship.

## CI

The suite's posture is **local-first**: building, signing, translating, and
submitting happen on a Mac you control; CI runs the *verification* halves,
which are dependency-free and secret-free file checks. (A gate that needs a
missing secret just teaches you to ignore the gate.)

**The cross-repo checkout pattern** (the tools repo is separate from each app
repo, so reproduce the sibling layout):

```yaml
env:
  SHARED_REPO: <owner>/<tools-repo>        # this repo
jobs:
  qa:
    runs-on: macos-latest
    steps:
      - uses: actions/checkout@v4
        with: { path: MyApp }
      - uses: actions/checkout@v4
        with:
          repository: ${{ env.SHARED_REPO }}
          path: _shared
          token: ${{ secrets.SHARED_REPO_TOKEN || github.token }}   # needed only if your copy of the tools repo is private
      - name: QA gate
        working-directory: MyApp
        run: node ../_shared/soren/soren.mjs ci MyApp --junit soren.xml
      - name: Localization gate
        working-directory: MyApp
        run: |
          node ../_shared/levi/levi.mjs audit MyApp --ci
          node ../_shared/levi/levi.mjs lint MyApp --ci
      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: qa-results, path: MyApp/soren.xml }
```

Zero-dependency tools mean **no install step** after checkout.
`soren/docs/ci.md` and `levi/docs/automation.md` carry the
generalized recipes, including the heavier macOS-only jobs (`levi audit
--deep`, simulator suites) that belong on rc tags rather than every push.

**Tag policy**: the tag decides who gets a version, the same way in every app
([release/](../release/)). `vX.Y.Z-rc.N` is for testers: the full QA board runs,
then TestFlight, the Play test tracks and a GitHub pre-release, and nothing
public. Clean `vX.Y.Z` is for everyone. `rocket ship <App>` follows the tag on
the Mac, and Rocket refuses App Review, Play production and the Microsoft Store
without the clean tag. Wire `levi lint --ci` into the rc job and
untranslated strings block the release the same way a failing test does.

**Scheduled sweep** (cron, launchd, or a scheduled agent):

```sh
levi status --all && levi lint --all --ci        # weekly: every app's language health
```

## Cross-tool contracts (what depends on what)

| Contract | Producer | Consumers |
|---|---|---|
| `~/.rocket/config.json` app registry (name, dir, xcodeproj, bundleId) | `rocket setup` | rocket, levi (borrowed read-only), qa harness |
| `appstore-metadata.md` + `appstore-metadata.<locale>.md` (+ source-hash headers) | you + levi | rocket `meta`/`promo`/`compliance`, levi `status`/`lint` |
| `loc-glossary.json` (per app) | you | levi + rocket (one file, both tools) |
| `soren.config.mjs` / `knox.config.mjs` / `levi.config.mjs` (per app) | `<tool> init` | that tool only |
| `.local-screenshots.conf` + `.monkr` designs | `rocket init-shots` + Monkr | rocket `shots`, update-screenshots.sh |
| exit codes (0 pass, 1 fail, knox diff: 2 on regression) | every tool | shell chains, agents, CI |
| `rocket loc translate` → `levi translate --surface store` delegation | rocket | (transparent; `--legacy` opts out) |

Locale registry: `levi/lib/locales.mjs` is canonical for the suite's language
set; `rocket/lib/locales.mjs` mirrors the store-facing subset (rocket must
work without levi installed). Change one, change both.

## Failure playbook

- **Soren red** → fix the code or the test; nothing downstream runs on red.
- **Knox new crit/high** (`diff` exit 2) → fix before shipping; re-audit.
- **Levi lint red** → a translation broke a format specifier or blew a cap;
  `levi translate <App>` re-chases stragglers, or fix the file by hand.
- **Levi audit --deep finds unextracted strings** → wrap them in
  `String(localized:)`, rebuild, re-run; the new keys join the catalog.
- **rocket submit rejection** → `rocket ci`/`status` for the state,
  `docs/troubleshooting.md` for the greatest hits.
