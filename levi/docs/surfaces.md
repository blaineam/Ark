# Surfaces

> Source of truth: `lib/xcstrings.mjs`, `lib/store.mjs`, `lib/android.mjs`, `lib/jsondir.mjs`, `lib/audit.mjs`. This doc explains behavior; the code decides it.

Levi treats "localization" as a set of **surfaces** — places where language-specific text lives. Four are supported; `levi status <app>` shows which an app has.

## catalogs — Xcode String Catalogs (`*.xcstrings`)

**Discovery:** every `.xcstrings` under the app dir, skipping `build/`, `DerivedData/`, `worktrees/`, `node_modules/`, `Pods/`, `.build/`, `vendor/`, `Carthage/`. Zero-key catalogs are ignored (and worth deleting). `InfoPlist.xcstrings` (permission strings) and `AppShortcuts.xcstrings` translate like any other.

**Units.** One *unit* is one translatable leaf: a plain string, or one branch of a variation tree (`plural`/`device`). A key with `shouldTranslate: false` is skipped; a key whose `extractionState` is `stale` (no longer in code) is skipped and reported — prune those in Xcode. A key with no explicit source localization is its own source string (the normal case).

**What counts as a gap:** a unit whose target `stringUnit` is absent, empty, or in state `new`. State `needs_review` is *not* retranslated — a human flagged it; it's reported in `status`/`audit` instead. `--force` retranslates everything; `--mark-review` writes new translations as `needs_review` so they queue for human review in Xcode.

**Byte-faithful rewriting.** Levi parses catalogs order-preserving (objects become Maps — numeric-like keys included, which plain JS objects would hoist), detects the file's own style (Xcode's ` : ` separator vs. legacy compact `: `, trailing-newline presence, empty-object form), and re-emits exactly what it read. Round-trip is verified against every catalog in the portfolio. Practical consequence: a translate run diffs as **only the added translations** — no whitespace churn, no re-sorting, no fights with Xcode's own serializer. New keys (`localizations`, locale codes, `stringUnit`) are inserted in sorted position among their siblings.

**Plurals caveat.** Levi mirrors the *source's* variation branches and tells the model which plural category each branch serves. It does not add the extra CLDR categories some languages need (`few`/`many` for Russian, etc.) beyond what the source declares — Apple's runtime falls back to `other`. If you ship a plural-heavy UI into `ru`, review those keys by hand.

## store — App Store metadata (`appstore-metadata.md` + siblings)

The same files Rocket owns: an en-US `appstore-metadata.md` of `## field` sections, plus `appstore-metadata.<asc-locale>.md` per language. Levi translates the six copy fields (`name`, `subtitle`, `description`, `keywords`, `promotional_text`, `whats_new`), copies the three URLs verbatim, and never touches review/policy sections. Per-platform overrides of the copy fields (`description_ios`, `whats_new_macos`, … — suffixes `_ios`, `_macos`, `_tvos`, `_visionos`) translate like their base field, with their own hash; name and subtitle are app-level and have none.

Every translated file records per-field SHA-256 hashes of the en-US source it was made from. That's what makes drift *detectable*: `levi status` reports **stale** (en-US changed since translation) as distinct from **missing**, and `levi translate` re-does exactly the stale fields, passing the prior translation as a terminology anchor. Field caps are enforced with shorten-retries (description 4000 · keywords 100 · promotional_text 170 · name/subtitle 30). Keywords get special prompt rules: search terms a native speaker would type, not literal translations.

Pushing to ASC stays Rocket's job: `rocket meta <App> --locale all`. Rocket's `loc translate` delegates to Levi, so both spellings converge on one implementation.

## android — `res/values-*/strings.xml`

**Discovery:** `android/app/src/main/res`, `app/src/main/res`, or `android/res` (override: `android.resDir` in `levi.config.mjs`).

Matches the house conventions: locale files carry **only translated entries** (base-only keys like `app_name` stay untranslated by omission), comments live in the base file only, entries keep base order, 4-space indent. Values are treated as raw resource text — `\n` and `\'` escapes and positional `%1$s` specifiers pass through the model with explicit preservation rules, and lint rejects any translation that introduces a bare apostrophe (aapt would too, at build time). Locale qualifiers come from the registry: `values-de`, `values-zh-rCN`, `values-b+pt+BR`, `values-in`. `<plurals>` blocks are counted and reported but not yet managed — translate those by hand.

## web — JSON dictionaries (config-only)

For websites, desktop clients, and content packs: directories of `<page>.<lang>.json`. No auto-discovery — patterns vary too much — so declare it:

```js
web: { dir: 'website/i18n', pattern: '{page}.{lang}.json', source: 'en' }
```

`{lang}` uses Xcode-style codes (what the suite's web surfaces already use); `{page}` is optional. Nested objects work: string leaves translate, everything else copies through, and target files mirror the source's key order exactly. If English is baked into the HTML rather than a JSON file, point `source` at whichever locale file is authoritative for keys.

## The deep audit (`levi audit <app> --deep`)

A catalog that looks full is meaningless. Two failure classes hide from file inspection:

1. **Extracted-but-untranslated** keys — the cheap audit catches these (that's the default `levi audit`).
2. **Never-extracted** strings — plain `String` UI (`rawValue` displays, `String(format:)`, computed text) that the compiler never saw as localizable. Invisible to everything that reads the catalog.

`--deep` settles class 2 definitively: build with `SWIFT_EMIT_LOC_STRINGS=YES` (scratch derived-data in the OS tmpdir, full log kept), harvest the compiler's own `*.stringsdata` — the EXACT keys, interpolations already rendered as `%@`/`%lld` — and diff against the catalog both ways. Keys the compiler emits but the catalog lacks need entries; catalog keys the compiler no longer emits usually migrated into a package or died.

Defaults: scheme = app name, destination = `generic/platform=iOS Simulator`. macOS-only apps need `--destination "generic/platform=macOS"`, or pin it once in `levi.config.mjs`:

```js
audit: { scheme: 'Blip', destination: 'generic/platform=macOS' }
```

What `--deep` still can't see: strings that never pass through a localization API at all. Grep for `return "` / `= "` display sites, wrap them in `String(localized:)`, then re-run — the new keys land in the same harvest.
