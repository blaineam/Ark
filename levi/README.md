# 🐆 Levi

> *"Nothing gets lost in translation on my watch."*

**Levi** is a lynx-eyed localizer: one CLI that keeps every localization surface of an app — Xcode String Catalogs, App Store metadata, Android resources, web/JSON dictionaries — complete, current, and validated in the suite's committed language set (**the Big 8**: Simplified Chinese, Japanese, German, French, Spanish, Korean, Brazilian Portuguese, Italian). It finds the gaps, fills them with AI translations through a pluggable provider, lints what exists, and proves completeness with the compiler itself.

Levi owns **language** for the suite the way Rocket owns shipping, Soren owns QA, Knox owns security, and Monkr owns screenshots. Rocket's `loc translate` delegates here. Levi is zero-dependency Node (≥ 18), carries no project-specific knowledge, and lives on its own — never inside an app.

```
        ^,          ,^
       /  \.-""""-./  \     L E V I
       \  o        o  /     translates your apps into the Big 8
        |    \__/    |     "nothing gets lost in translation on my watch"
         \__,----,__/
           /|    |\        🐆 lynx-eyed · eight languages, one command
```

## Honest limitation (read this first)

AI translation is a **first draft by a very well-read non-native speaker**. It is consistently grammatical, honors your glossary, and never mismatches a format specifier (Levi validates that mechanically) — but it cannot know that your German users expect a different idiom, or that a pun doesn't land in Korean. Levi therefore never pushes anything anywhere: it writes **files**, into your git working tree, for you to review like any other diff. `--critique` adds a second, adversarial AI pass that catches stilted-but-grammatical output; a native speaker's read before shipping is still the gold standard. Use Levi to make full coverage *cheap*; use humans to make it *native*.

## Install

No install. It's a single Node script with zero dependencies:

```sh
node /path/to/levi/levi.mjs help     # or: ln -s /path/to/levi/bin/levi /usr/local/bin/levi
```

## Quickstart

```sh
levi setup                        # pick a provider, wire secrets, seed the glossary
levi status --all                 # the board: every app × the Big 8, gaps at a glance
levi status Haven                 # one app, per surface × locale
levi translate Haven --dry-run    # what would be translated, no AI spent
levi translate Haven              # fill every gap on every surface (files only)
levi lint Haven                   # placeholder/length/glossary validation — no AI
levi audit Haven --deep           # compiler-proven: strings the catalog never heard of
```

Levi resolves apps like its siblings do: an explicit path always works, the cwd works, and registered names work from anywhere. It reads its own registry first and **borrows Rocket's** (`~/.rocket/config.json`) when it has none — one registry, every tool. The `Apps/_shared` sibling layout is only a convenient default fallback, not a requirement.

## Surfaces

| Surface | What | Discovery | Locale codes |
|---|---|---|---|
| **catalogs** | `*.xcstrings` String Catalogs (incl. `InfoPlist`, `AppShortcuts`) | automatic | Xcode (`de`, `zh-Hans`, `pt-BR`) |
| **store** | `appstore-metadata.md` + one sibling per locale | automatic | ASC (`de-DE`, `zh-Hans`) |
| **android** | `res/values-*/strings.xml` | automatic | qualifiers (`values-de`, `values-zh-rCN`, `values-b+pt+BR`) |
| **web** | directories of `<page>.<lang>.json` | `levi.config.mjs` only | Xcode-style |

`levi langs` prints the full cross-store code table. The registry in `lib/locales.mjs` is the suite's canonical language list — Rocket mirrors the store-facing subset.

Three properties worth knowing:

- **Catalogs are rewritten byte-faithfully.** Levi parses order-preserving, detects the file's own formatting (Xcode's ` : ` style or legacy compact), and re-emits it exactly — verified by round-tripping every catalog in the portfolio unchanged. A translation pass diffs as *just the translations*.
- **Store files carry provenance.** Every translated `appstore-metadata.<locale>.md` records the SHA-256 of the en-US source each field was made from, so `status` reports *stale* (en-US moved on) instead of merely *present*. Same header format Rocket writes and reads.
- **Nothing is pushed.** `rocket meta <App> --locale all` ships the store files; your normal build ships the rest. Levi stops at the working tree.

## Per-app configuration (optional)

Auto-discovery covers catalogs, store metadata, and Android. Declare the rest in `levi.config.mjs` next to the app:

```js
export default {
  name: 'Haven',
  // Web/JSON i18n — the one surface that can't be guessed:
  web: { dir: 'website/i18n', pattern: '{page}.{lang}.json', source: 'en' },
  // Build settings for `levi audit --deep`:
  audit: { scheme: 'Haven', destination: 'generic/platform=iOS Simulator' },
};
```

Language *rules* live in `loc-glossary.json` (the same file Rocket reads — an app's language rules belong in one place):

```jsonc
{
  "neverTranslate": ["Circle", "Relay"],              // app-specific brand terms
  "prefer": { "post": { "de-DE": "Beitrag" } },        // house translations
  "tone": { "de-DE": "informal (du)" },                // overrides the suite default
  "excludeLocales": ["fr-FR", "zh-Hans"],              // storefronts the app can't ship to
  "excludeReason": "post-quantum crypto export compliance"
}
```

The effective glossary for any app (`levi glossary <App>`) is: built-in tech/platform terms + **every registered app's name** (derived from the registry, so nothing is hardcoded) + `neverTranslate` from `~/.levi/config.json` + the app's own file.

> **`levi.config.mjs` is code: run Levi only on repos you trust.** `list`, `status`, `lint`, `audit`,
> `translate` and `glossary` all import it, which runs it with your full rights (`list` and
> `status --all` do so for every registered app), and `audit --deep` runs the project's Xcode build.
> There is no prompt. That includes CI on pull requests from people you don't know.

## The AI backend

| Provider | How it works | Detected by |
|---|---|---|
| `claude-code` | shells out to the `claude` CLI headless (`-p`, JSON envelope) — the CLI owns auth, Levi never touches a key | `claude` on PATH |
| `anthropic-api` | api.anthropic.com Messages API, default model `claude-sonnet-5` | key in env/keychain/credentials file |
| `ari` | any OpenAI-compatible endpoint — built for Ari's loopback inference API (`/v1/chat/completions`, bearer token) | health probe of the configured URL |
| `grok` | api.x.ai chat completions — cheap and fast for bulk catalog strings | `XAI_API_KEY` |

Resolution: `--provider` flag → `LEVI_AI_PROVIDER` env → config → first available (in the order above). Catalog/Android/web strings go in **batches** (default 24, `--batch`) over a strict JSON-array protocol; every returned string is validated (format arguments, glossary, quoting, Android escapes) and failures retry **individually** with the failure reason in the prompt. Store copy translates **one field at a time** — batching long marketing prose costs accuracy — with automatic shorten-retries against the caps (30-char subtitles are where models go to die) and optional `--critique` review by a second pass.

> The `apple` on-device provider Rocket once used for store copy is deliberately absent: it returned damaged locales. If you want on-device, point the `ari` provider at a local model you've verified.

## Secret handling — bulletproof by design

- Nothing secret is ever hardcoded, committed, logged, or echoed raw; diagnostics print a masked form (`sk-a…••••…4f2`) and the **source** (env / keychain / file), never the value.
- Resolution order per secret: env var → macOS keychain → `~/.levi/credentials.json` (created `0600`, mode re-enforced on every write; `levi doctor` warns if it drifts).
- Key names: `ANTHROPIC_API_KEY` / keychain `levi-anthropic-api` (Knox's `knox-anthropic-api` is read as a courtesy fallback, so one machine-wide key serves both) · `LEVI_ARI_TOKEN` / Ari's own `ari-local-api` keychain item (expect a one-time keychain consent prompt) · `XAI_API_KEY`.
- `~/.levi/config.json` stores identifiers and preferences only — provider name, URLs, app names. Never key material.

## Command reference

| command | what it does |
|---|---|
| `levi setup` | Guided config: provider, secret storage, registry, extra glossary terms. Idempotent. |
| `levi doctor` | Provider availability (with actionable detail), config/credential health, toolchain. |
| `levi langs` | The Big 8 with every surface's locale code, plus the extended supported set. |
| `levi list` | Every registered app and which surfaces it has. |
| `levi status [app\|--all]` | Coverage board (`--all`: apps × Big 8) or per-surface × locale detail for one app. |
| `levi audit <app> [--deep] [--ci]` | Gap + integrity report. `--deep` builds with `SWIFT_EMIT_LOC_STRINGS` and diffs the compiler's own `.stringsdata` keys against the catalog — the definitive answer to "is anything unlocalized?". `--ci` exits 1 on gaps. |
| `levi translate <app>` | Fill the gaps. `--surface catalogs\|store\|android\|web\|all` (default all present), `--locale big8\|l1,l2\|all` (default big8), `--dry-run` (plan, no AI), `--force` (redo current), `--mark-review` (write `needs_review` instead of `translated`), `--critique` (store copy second pass), `--provider/--model/--batch`. Exits 1 if any string failed validation after retries. |
| `levi lint [app\|--all] [--ci]` | No-AI validation: format arguments, store caps, bullet structure, quote-wrapping, Android apostrophe escapes, store staleness. The CI gate. |
| `levi glossary <app>` | The effective never-translate/prefer/tone set and where each piece came from. |
| `levi ai "<prompt>"` | Raw one-shot through the configured provider (debugging). |

### Environment / config locations

| what | where | notes |
|---|---|---|
| prefs | `~/.levi/config.json` | `LEVI_CONFIG_DIR` overrides (test seam); 0600 |
| credentials | `~/.levi/credentials.json` | 0600, merge-written; keychain preferred |
| borrowed registry | `~/.rocket/config.json` | read-only; `ROCKET_CONFIG_DIR` honored |
| apps root | `LEVI_APPS_ROOT` → config → sibling of `_shared` | fallback, never a requirement |
| provider stub | `LEVI_AI_BIN` | tests: prompt on stdin, reply on stdout |

## Automation & CI

Levi slots between Monkr and Rocket in the release pipeline — see [`../docs/PIPELINE.md`](../docs/PIPELINE.md) for the full wiring (local, agentic, and GitHub Actions). The short version:

```sh
# local pre-release sweep
levi translate MyApp && levi lint MyApp --ci

# GitHub Actions gate (no AI, no secrets — lint/audit are pure file checks)
- run: node ../_shared/levi/levi.mjs audit MyApp --ci
- run: node ../_shared/levi/levi.mjs lint MyApp --ci
```

`lint`/`audit`/`status` need **no AI provider and no secrets**, so they gate PRs cheaply. `translate` in CI wants `--provider anthropic-api` with `ANTHROPIC_API_KEY` in repo secrets — or keep translation a local step and let CI only verify, which is the suite's default posture (local-first; the gate teaches nothing if it can't run).

## Docs

| doc | covers |
|---|---|
| [docs/surfaces.md](docs/surfaces.md) | each surface's file format, discovery, edge cases (plurals, `shouldTranslate`, stale keys), and the deep-audit technique |
| [docs/providers.md](docs/providers.md) | the four backends, batch protocol, validation/retry loop, secrets |
| [docs/automation.md](docs/automation.md) | pipeline position, agentic usage (Claude Code / Ari), CI recipes |
| [docs/plugging-in.md](docs/plugging-in.md) | onboarding a new app in six steps |

---

🐆 Levi — the localization leg of the `_shared` suite (Rocket 🦝 ships · Soren 🦉 tests · Knox 🦊 audits · Monkr 🐵 frames · Levi 🐆 translates). License: AGPL-3.0-only, see [LICENSE](../LICENSE).
