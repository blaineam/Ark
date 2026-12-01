# Plugging an app in

Six steps, most of them optional. Levi is discovery-first: an app with `.xcstrings` catalogs and an `appstore-metadata.md` needs **zero** configuration.

## 1. Make sure Levi can find the app

Any of these works:

- it's in Rocket's registry already (`rocket setup` scanned it) — Levi borrows that registry;
- it's in Levi's own registry (`levi setup`);
- you pass a path: `levi status ./MyApp`;
- you run from inside the app dir: `levi status .`

Check with `levi list` — the app should show its surfaces.

## 2. Baseline

```sh
levi status MyApp        # what exists, what's missing, per surface × locale
levi audit MyApp         # the itemized gap list
```

If the app has never been localized: the catalogs will show every unit missing for all eight locales, and store metadata will show no locale files. That's the honest starting line — `translate` clears it in one run.

## 3. Declare what can't be discovered (only if needed)

`levi.config.mjs` next to the app, for web/JSON surfaces and deep-audit build settings:

```js
export default {
  name: 'MyApp',
  web: { dir: 'site/i18n', pattern: '{page}.{lang}.json', source: 'en' },
  audit: { scheme: 'MyApp', destination: 'generic/platform=macOS' },
};
```

## 4. Teach it the app's language rules (recommended)

`loc-glossary.json` next to the app — shared with Rocket, so there's exactly one place language rules live:

```jsonc
{
  "neverTranslate": ["FeatureBrandName"],
  "prefer": { "workspace": { "de-DE": "Arbeitsbereich" } },
  "excludeLocales": [],
  "excludeReason": null
}
```

The app's own name and every registered app name are protected automatically — only add *feature* brand names and house term preferences.

## 5. Translate, review, ship

```sh
levi translate MyApp --dry-run    # the plan
levi translate MyApp              # the work (files only)
git diff                          # the review — this is the important step
levi lint MyApp --ci              # the proof
rocket meta MyApp --locale all    # ship the store copy (catalogs ship with the build)
```

## 6. Keep it green

- Add the [CI gate](automation.md#ci-recipes) to the app's workflow, or fold `levi lint MyApp --ci` into its Soren release checklist.
- After any release that touched copy: `levi status MyApp` — stale fields show up immediately thanks to the source-hash provenance.
- Once a cycle: `levi audit MyApp --deep` to catch strings that never reached the catalog at all.
