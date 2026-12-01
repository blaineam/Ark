# Localization — `rocket loc` + `--locale`

> Source of truth: `lib/locales.mjs` (the locale registry), `lib/loc.mjs`
> (glossary, prompts, drift, lint), `rocket.mjs` `cmdLocStatus` /
> `cmdLocTranslate` / `cmdLocLint` / `cmdMeta`, `lib/asc.mjs`
> (`ensureAppInfoLocalization`, `createVersionLocalization`).

> **Language belongs to Levi 🐆 now.** When `_shared/levi` is present,
> `rocket loc translate` delegates to `levi translate --surface store` — same
> files, same provenance headers, one implementation — and Levi also covers
> the surfaces Rocket never did (String Catalogs, Android, web JSON). Pass
> `--legacy` to force Rocket's built-in path. `loc status`/`loc lint` stay
> local. The suite's canonical locale registry lives in `levi/lib/locales.mjs`;
> `lib/locales.mjs` here mirrors the store-facing subset — keep them in step.
> Product names are no longer hardcoded in the default glossary: every
> registered app's name is protected automatically, and your own extras
> live in `~/.rocket/config.json` → `loc.neverTranslate` (house translations: `loc.prefer`).

Store metadata in more than one language, without the translations quietly
rotting behind en-US.

## The model

One file per locale, next to the English one:

```
My App/
  appstore-metadata.md            ← en-US, the source of truth
  appstore-metadata.zh-Hans.md    ← translations
  appstore-metadata.ja.md
  appstore-metadata.de-DE.md
  loc-glossary.json               ← optional per-app glossary override
```

Same `## field` format as the English file — everything in
[metadata.md](metadata.md) applies. Translated files carry an extra HTML
comment recording the **hash of the en-US text each field was translated
from**. That is what makes staleness detectable: when you edit the English
description, `rocket loc status` reports `1 stale` instead of a green check,
because file presence alone can never tell you a translation is out of date.

## The committed language set

`BIG8` in `lib/locales.mjs` — Simplified Chinese, Japanese, German, French,
Spanish (Spain), Korean, Brazilian Portuguese, Italian. `--locale big8`
expands to exactly those. The registry knows 21 locales; nothing outside the
Big 8 is swept unless it has a file on disk.

Each entry maps one language across all three stores, because they all spell
it differently:

| ASC | Google Play | Microsoft | Xcode catalog |
|---|---|---|---|
| `zh-Hans` | `zh-CN` | `zh-cn` | `zh-Hans` |
| `ja` | `ja-JP` | `ja` | `ja` |
| `de-DE` | `de-DE` | `de` | `de` |

`rocket meta <app> --locale zh-Hans --store all` pushes the one file to all
three, each under its own code.

## Commands

| Command | What it does |
|---|---|
| `rocket loc [status] [app]` | Coverage matrix: per app × locale — `✓` current, `N stale`, `n/total` partial, `—` not started. No app = every app. |
| `rocket loc translate <app> --locale <l\|big8\|a,b>` | en-US → `appstore-metadata.<l>.md` via the AI provider. Translates **only** missing + stale fields; `--force` redoes everything. `--critique` adds a second native-speaker review pass. |
| `rocket loc lint [app]` | Length caps, format-specifier drift, bullet-count drift, identical-to-English, staleness. Exits non-zero on problems. |
| `rocket meta <app> --locale <l\|big8\|all>` | Push. `all` = en-US plus every locale with a file on disk. |
| `rocket meta-pull <app> --locale <l>` | Pull that locale's live listing into its file. |

## What actually gets translated

`TRANSLATABLE` (`lib/loc.mjs`): `name`, `subtitle`, `description`,
`keywords`, `promotional_text`, `whats_new`.

`COPIED` — `marketing_url`, `support_url`, `privacy_policy_url` — are carried
over verbatim; the URL is the same in every language.

**Review details are never localized.** `review_notes`, `review_*`, and
`demo_account_*` live on `appStoreReviewDetail`, which is one record per
version, not per locale. `toAscAttrs(fields, { locale })` drops them for any
non-en-US locale and says so. Translating the reviewer's instructions into
German would replace them for everyone, including the reviewer.

`keywords` is not translated literally — the prompt asks for the terms a
native speaker would actually **type** to find the app, which is a different
list, not a rendering of the English one.

## The glossary

`DEFAULT_GLOSSARY` in `lib/loc.mjs` holds the built-in never-translate list:
common storage backends and protocols, and Apple's own platform nouns (Files,
Finder, Family Sharing, Game Center). Every registered app's name is added
automatically; list your feature brand names too, because a model that
helpfully translates one breaks the link between the store listing and the
button the user is looking for.

`prefer` pins a house translation per term per locale, so the same concept
reads the same way in every app. Set your own in `~/.rocket/config.json`:

```json
"loc": { "neverTranslate": ["My Feature"], "prefer": { "post": { "de-DE": "Beitrag" } } }
```

Drop a `loc-glossary.json` next to `appstore-metadata.md` to extend it per
app — `neverTranslate` concatenates, `prefer` merges.

## Quality

The translation is a **draft**, exactly like `--draft-whatsnew`. Nothing
AI-generated is pushed by Rocket; it lands in a file for you to review.

Three things carry the quality:

1. **One field per request.** Batching all six into one response costs
   accuracy — the model starts abridging the 4000-char description to balance
   the reply, and one malformed delimiter loses every field.
2. **`--critique`** runs a second, independent pass that sees only the result
   and answers `VERDICT: ok | awkward | wrong` plus a correction. Self-review
   in the same call does not catch stilted-but-grammatical output; a fresh
   pass does.
3. **Provider matters.** `--provider claude` for anything that ships. The
   Apple on-device model is fine for a `whats_new` draft in English and is
   not good enough for marketing copy in Japanese or Chinese. See [ai.md](ai.md).

Then read it. For the highest-stakes strings — the subtitle and the first
paragraph of the description — a native speaker's hour is worth more than any
number of model passes.

## When each field can actually be pushed

This surprises people, so it is worth stating plainly:

- **App-level** (`name`, `subtitle`, `privacy_policy_url`) → the editable
  `appInfo`. Pushable **any time** the app has an editable appInfo record.
  A locale that doesn't exist yet is **created**, which needs `name` present
  in the file.
- **Version-level** (`description`, `keywords`, `promotional_text`,
  `whats_new`, URLs) → the editable version draft, per platform. There must be
  an **editable draft** — `rocket draft <app> <version>` first, or wait for the
  next release. Creating a locale here needs `description` present.

So a full localized listing lands with the next release train, not out of band.
`rocket meta … --locale all` on an app with no open draft will push the
app-level fields and warn about the rest; that is the tool working, not failing.

`whatsNew` on a first release still 409s (see [metadata.md](metadata.md)) — the
create path drops it and retries, same as the patch path.

## Typical flow

```sh
rocket loc status                              # what's missing across every app
rocket loc translate "My App" --locale big8 --provider claude --critique
#   …review the eight files, fix anything the critique flagged…
rocket loc lint "My App"                  # caps + specifiers + staleness
rocket draft "My App" 5.8.0               # version-level needs a draft
rocket meta "My App" --locale all --dry-run
rocket meta "My App" --locale all
```

After the English copy changes:

```sh
rocket loc status "My App"                # → "2 stale"
rocket loc translate "My App" --locale big8   # re-translates only those 2
```
