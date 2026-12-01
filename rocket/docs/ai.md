# Optional AI — providers, drafting, honest expectations

> Source of truth: `lib/ai.mjs` (provider layer + prompt assembly),
> `lib/changelog.mjs` (CHANGELOG discovery/slicing), `ai/fm-shim/` (the
> on-device Swift shim), the AI branches in `rocket.mjs`. Self-test:
> `node test-ai.mjs` (never invokes a real model).

Rocket **never requires AI**. Every release command works exactly as before
with AI off (the default). When you do enable a provider, you get three
things — and all of them produce **drafts for a human to review**. Nothing
AI-generated is ever pushed to App Store Connect by Rocket itself.

| Command | What it drafts |
|---|---|
| `rocket ai "<prompt>"` | Raw one-shot passthrough for scripting (`--instructions <text>`, `--provider apple\|claude`) |
| `rocket meta <app> --draft-whatsnew` | An App Store *What's New* from the newest CHANGELOG entries, in the voice of your prior notes |
| `rocket qa author <app>` | QA checklist items (harness schema) from the same CHANGELOG entries, as `<app>.draft.json` |

## Providers

Set once in `rocket setup` (it detects what's available), or by hand in
`~/.rocket/config.json`:

```json
{ "ai": { "provider": "apple" } }
```

| Provider | What it is | Requirements |
|---|---|---|
| `none` *(default)* | AI features error out with a pointer to this doc. Rocket is fully functional without AI. | — |
| `apple` | Apple's **on-device Foundation Models** via the bundled `ai/fm-shim` Swift executable. Fully offline — nothing leaves the Mac. | macOS 26+, Apple Silicon, **Apple Intelligence enabled** (System Settings → Apple Intelligence & Siri), Xcode 26+ to build the shim once |
| `claude` | The `claude` CLI (`claude -p "<prompt>"`), if it's on PATH. | [Claude Code](https://claude.com/claude-code) installed; uses your existing Claude account/billing |

Overrides for scripting/testing (highest wins): `--provider` flag →
`ROCKET_AI_PROVIDER` env → config. `ROCKET_AI_BIN` is a **test seam** (like
the QA harness's `QA_ROCKET_BIN`): when set, every provider spawns
`node $ROCKET_AI_BIN` with the shim contract instead of a real model.

### Honest quality guidance

- **`apple` (on-device FM)** is a ~3B-parameter model. It produces **good,
  grounded drafts and summaries** — it sticks to the changelog you give it —
  but it can be verbose, occasionally parrots a changelog sentence verbatim,
  and sometimes ignores a formatting instruction. Expect to edit. It's free,
  instant, and private.
- **`claude`** writes the best copy and follows schema/format instructions
  much more reliably. It needs the CLI, an account, and a network.
- **Both are draft generators.** The human reviews everything before it goes
  near the App Store: `--draft-whatsnew` only updates the markdown file (and
  only with `--write`); `qa author` only writes a `.draft.json` the harness
  ignores.

## The `apple` shim — `ai/fm-shim/`

A deliberately dumb SPM executable: prompt on stdin (+ optional
`--instructions <text>`), one response on stdout. Rocket builds it **on
demand** the first time the `apple` provider runs:

```
swift build -c release --package-path ai/fm-shim --scratch-path ~/.rocket/fm-shim-build
```

The binary path is cached in `~/.rocket/fm-shim.json`; the shim is rebuilt
automatically whenever its sources are newer than the cached binary. Builds
and scratch live under `~/.rocket/`, never inside the repo.

Availability failures map to distinct exit codes (stderr carries the
message; `lib/ai.mjs` translates them into friendly errors):

| Exit | Meaning |
|---|---|
| 0 | success — response on stdout |
| 1 | generation failed |
| 2 | macOS too old (FoundationModels needs macOS 26+; guarded with `#available`, so the binary still *runs* on older systems and reports this instead of crashing at launch) |
| 3 | device not eligible for Apple Intelligence |
| 4 | Apple Intelligence not enabled |
| 5 | model assets still downloading — retry later |
| 6 | model unavailable (other) |
| 64 | usage error (bad flag / empty prompt) |

One non-obvious implementation note, learned the hard way: the shim uses an
async `@main` struct, **not** `main.swift` top-level code. Top-level code is
implicitly `@MainActor`, so the classic "park the main thread on a semaphore
while a Task generates" bridge deadlocks — the Task (even a detached one
capturing top-level state) needs the very main actor the semaphore is
blocking.

## `rocket meta <app> --draft-whatsnew [--write]`

1. Finds the app's changelog — `CHANGELOG.md` preferred, `changelog.txt`
   accepted (case-insensitive), in the app dir or the outer app folder (the
   same two-spot lookup `appstore-metadata.md` uses). Both formats
   parse: markdown `## v1.5.0` headings and setext `v4.0.0 (date)` over a
   `----` underline.
2. Slices the **newest release**: the `Unreleased` section when it's on top,
   else every leading entry sharing the newest version (e.g.
   `## 1.5.0 (build N)` per-build entries are all one release).
3. Prompts the provider with those entries **plus 1–2 prior `whats_new`
   texts as style examples** — the current one from `appstore-metadata.md`,
   and best-effort an older one out of the file's git history. Constraints:
   ≤170 words, plain text, user-facing, never invent features.
4. Prints the draft and a unified diff against the current `whats_new`.
5. `--write` replaces **only** the `## whats_new` section in
   `appstore-metadata.md` — the file, nothing else. You still review it and
   run `rocket meta <app>` to push, exactly as without AI.

Works fully offline with the `apple` provider, and never needs ASC
credentials (it's all local files).

## `rocket qa author <app> [--round <r>]`

Same changelog slice → the provider drafts checklist items in the QA
harness schema (sections / items / `id` / `title` / `steps` / `expected` /
optional `tags` + `minBuild` hints, ids prefixed `<app>.` — see
[qa.md](qa.md)). The response is validated against the schema (pure JSON
required; code fences tolerated; duplicate/missing ids, empty steps etc.
are rejected with the raw response printed so nothing is silently lost).

Output goes to stdout **and** `qa/checklists/<round>/<app>.draft.json`
(newest round when `--round` is omitted). The real `<app>.json` is **never
touched** — you review and merge by hand, and `qa.mjs` deliberately ignores
`*.draft.json` files so a draft can sit next to a live round without
showing up on anyone's phone.

## Testing

`node test-ai.mjs` — zero-dep self-test covering changelog extraction,
provider selection/fallback, prompt assembly, the shim exit-code mapping,
and both features end-to-end against a stub model (`ROCKET_AI_BIN` +
`ROCKET_CONFIG_DIR` seams). No real model, no real config, no network.
