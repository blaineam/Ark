# Creative Assets (OS 27) — `rocket assets`

> Source of truth: `lib/creative.mjs` (specs, status, API probe),
> `_shared/creative-assets/` (renderer: `render.mjs` + `template.html`),
> `_shared/creative-assets/spec.md` (the measured Apple spec).

Starting iOS 27 / iPadOS 27 (fall 2026), the App Store shows **Creative
Assets** — brand images/videos in the **product page header**, **search
results**, and In-App Events — managed in App Store Connect's new **Asset
Library** and reviewable *without* an app version. This is the brand-forward
layer on top of the screenshots pipeline ([screenshots.md](screenshots.md)).

## The spec (measured from Apple's own templates, 2026-08-31)

| Asset | Canvas px | Ratio | ART SAFE AREA (w×h @ x,y) |
|---|---|---|---|
| Universal master | 5244×2950 | 16:9 | 1402×962 @ (1921, 660) — sits **above** v-center |
| Product page header | 3840×1646 | 21:9 | 1646×660 @ (1097, 493) — centered |
| Search results | 3840×2560 | 3:2 | 2168×1030 @ (836, 765) — centered |

All critical art/text must live inside the safe area; the rest is bleed the
store crops or overlays. PNG/JPEG, opaque. Video (later): 5–30 s, muted
autoplay, seamless loop. Content rules: no prices/URLs/award claims/other
platforms; 4+-appropriate; text in assets must be localized.

## Commands

```sh
rocket assets                      # status table: universal/header/search × app (+ loc count)
rocket assets MyApp --generate      # render one app's three assets
rocket assets --all --generate --sheet   # every app + review contact sheet
rocket assets --all --generate --locale all   # + every locale with an appstore-metadata.<l>.md
rocket assets MyApp --init          # scaffold appstore-creative/creative.json
rocket assets --probe              # check the ASC API for Asset Library endpoints
```

Outputs: `<app dir>/appstore-creative/{universal,header,search}.png` plus
`preview/*-guides.png` (safe-area overlay — review only, never upload). The
contact sheet lands at `_shared/creative-assets/review/contact-sheet.png`.

**Default style: `showcase`** — the store renders the
app icon + name + subtitle immediately next to both placements, so the asset
shows the *experience* instead: 1–2 real raw captures (from the app's
screenshot rig — `screenshots/` in the app dir or beside the `.xcodeproj`)
in a CSS device frame on the brand field, with the localized subtitle as the
hero line. No icon, no app name. Apps with no raw phone captures on disk
fall back to the `lockup` style automatically (a Mac-only app, say, or one
whose capture rig hasn't run);
`creative.json` `"style"` / `"shots": [paths]` force either per app.

The `lockup` fallback draws each app's icon **the way the OS composites
it**. An Icon Composer bundle (in-app `*.icon`, else `Apps/Icons/<name>.icon`)
is parsed from its `icon.json`: background fill → the plate,
light-appearance glyph layers → drawn with their own tints (CSS mask),
scales, and offsets — so a transparent glyph never renders plateless. Apps without a bundle use
the largest `*.appiconset` PNG full-bleed. Everything is masked with
**Apple's real icon-grid corner path** (22.5% continuous corners), not a
superellipse.

Field color precedence: `creative.json` `accent` > the icon's own plate
color > `AccentColor.colorset` (monochrome-legacy rescue) > icon sampling.
An explicit/plate accent owns *both* gradient hues — sampling only drives
multi-hue fields when no accent exists at all (a stray glyph color must never
hijack the field; pin `accent` + `"aura": "off"` if it does).
`creative.json` knobs: `title`, `tagline`, `icon`,
`accent`, `background`, `theme`, `aura` (`normal`/`soft`/`off`). Or just
replace the PNGs with hand-made art — `assets` only validates presence +
exact size. `--locale de-DE` reads `appstore-metadata.de-DE.md` (localized
`## name` + `## subtitle`) → `appstore-creative/de-DE/`; `--locale all`
renders every locale that has a metadata file. Text in store imagery must
be localized, so ship the variants alongside the en-US set.

**Localized screenshots in the variants:** a half-localized banner (German
tagline, English UI in the phone) defeats the point — so rigs run with
`CAP_LOCALES=big8` (or a space list) capture their hero scenes per locale
into `<rawKey>/<locale>/<same-name>.png`, using `cap_locale_args` /
`cap_locales` from `capture-lib.sh` (`-AppleLanguages` + `-AppleLocale`
launch args). The renderer swaps in `<dir>/<locale>/<name>.png` for that
locale's variant whenever it exists, falling back to the base frame.
For example, loop two hero scenes × Big-8 on the iPhone leg of your app's
`Tools/capture_screenshots.sh`.

## Upload — not automatable *yet* (checked 2026-08-31)

Apple announced ASC API support for uploading/submitting to the Asset Library
(WWDC26 session 205), but the published OpenAPI spec **4.4.1** (2026-07-15)
has no creative-asset endpoints — only `backgroundAssets`. Until they ship:

1. App Store Connect → app → **Asset Library** → upload + submit for review
   (independent of any version; approved assets place/swap in real time).
2. Use ASC's **Preview** tool to check the product page per device/language.

`rocket assets --probe` re-downloads the live spec and scans for the
endpoints. The day it reports hits: implement upload in `lib/creative.mjs`
(reserve → binary PUT → commit with checksum, mirroring
`_shared/screenshots/asc-screenshots.mjs`, same editable-state gating) and
remove the `--upload` stub warning in `rocket.mjs`.

## Gotchas

- **Shelved apps are skip-listed** via `creative.skip` in `~/.rocket/config.json`
  (retired apps, direct-download apps, anything else without a product page).
  Explicit `rocket assets <app>` still works on them; `--all` never touches them.
- **Bundle beats appiconset**: when an app has both, the `.icon` bundle wins
  because it *is* the current OS-26 icon (an appiconset can still hold retired
  art). Set `creative.json.icon` to force a specific file — that path skips
  bundle compositing entirely.
- The **universal** safe area is high of center by design (bottom margin
  1328 vs top 660) — don't vertically center content on that canvas.
- Guides renders live in `preview/` precisely so an `--upload` implementation
  can never grab them by glob (and they're only rendered for en-US).
