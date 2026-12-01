# Creative Assets — OS 27 App Store brand banners

Generates **App Store Creative Assets** (product page header, search results,
16:9 universal master) for every registered app, at Apple's exact canvas sizes
with all critical content inside the ART SAFE AREA. See [spec.md](spec.md) for
the measured spec and [\_shared/rocket/docs/creative-assets.md](../rocket/docs/creative-assets.md)
for the workflow.

```sh
node _shared/creative-assets/render.mjs --all --sheet   # every app + contact sheet
node _shared/creative-assets/render.mjs --app MyApp     # one app
rocket assets                                           # status table (via rocket)
rocket assets MyApp --generate                           # same, through rocket
```

Outputs land in `<app dir>/appstore-creative/`:

```
universal.png   5244×2950   header.png   3840×1646   search.png   3840×2560
preview/*-guides.png        safe-area overlay renders — review only, never upload
creative.json               optional per-app overrides (see below)
```

## How the default design works

Default style **`showcase`**: the store already shows the icon + name right
next to these placements, so the asset shows the experience — 1–2 raw
captures from the app's screenshot rig in a CSS device frame on the brand
field, with the localized `## subtitle` as the hero line. Apps without raw
phone captures fall back to **`lockup`**: the icon drawn as the OS
composites it (Icon Composer `icon.json` → plate fill + tinted glyph
layers; legacy apps' full-bleed appiconset PNG), masked with Apple's real
icon-grid corner path, beside name + tagline. The field is a deep
brand-gradient driven by the icon's plate color (or `creative.json`
`accent`, `AccentColor.colorset`, sampling as a last resort) plus a
feathered blurred-glyph "aura" (`aura: normal|soft|off`). All critical
content stays **inside the safe area**; everything outside is decorative
bleed.

## Per-app overrides — `appstore-creative/creative.json`

```json
{
  "style": "showcase",              // or "lockup" (auto-falls back when no shots)
  "shots": ["screenshots/iphone-6.9/01-home.png"],  // override the auto-picked captures
  "landscape": true,                // the phone lies on its side (captures turned 90° clockwise)
  "title": "MyApp",                  // shorter display name for the lockup
  "tagline": "Notes that keep up with you.",
  "icon": "path/to/icon.png",       // legacy mode: skip bundle compositing
  "accent": "#5E7CE2",              // field hue (else plate → AccentColor → sampling)
  "background": "linear-gradient(...)", // full CSS override of the field
  "theme": "dark",                  // or "light"
  "aura": "normal"                  // or "soft" / "off"
}
```

Or replace the generated PNGs entirely with hand-made art — `rocket assets`
only checks presence + exact pixel size. Localized variants:
`--locale de-DE` reads `appstore-metadata.de-DE.md` (localized name +
subtitle) and writes to `appstore-creative/de-DE/`; `--locale all` covers
every locale that has a metadata file.

Uses a [Monkr](https://github.com/blaineam/Monkr) checkout (`MONKR_DIR`, or
`"monkrDir"` in `~/.rocket/config.json`) for playwright-core + Chromium — no
dependencies of its own. Apps listed in `creative.skip` in that config are left
out of `--all`.
