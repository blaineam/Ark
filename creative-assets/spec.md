# OS 27 App Store Creative Assets — spec

> Verified 2026-08-31 against Apple's official template files
> (`creative_assets-*-static.psd` / `.sketch` / `.fig` from
> developer.apple.com/app-store/asset-best-practices/) and the WWDC26 session
> ["Enhance your presence on the App Store"](https://developer.apple.com/videos/play/wwdc2026/205/).
> Canvas + safe-area numbers below were measured from the PSDs themselves
> (header bytes for canvas, safe-area layer bounds at full resolution).

## What ships this fall

Starting iOS 27 / iPadOS 27, **Creative Assets** — rich images and videos that
appear beyond screenshots — in three placements:

1. **Product page header** — the first visual element at the top of the
   product page; express brand, seasonal offerings, new content.
2. **Search results** — replaces the default screenshot row for your app in
   the Search tab (screenshots/previews/events show if you don't provide one).
3. **In-App Events** — existing event media (16:9 card, 9:16 detail) joins
   the same Asset Library system.

Managed via the new **Asset Library** in App Store Connect: assets are
submitted for review **independently of app versions** and, once approved, can
be placed/swapped on the live listing in real time. Also usable in Apple Ads
(search results ads take 3:2 creative assets, video 5–30 s).

## Canvas sizes (px)

| Asset | Canvas | Ratio | ART SAFE AREA (w×h @ x,y) |
|---|---|---|---|
| Universal (master) | **5244×2950** | 16:9 | 1402×962 @ (1921, 660) |
| Product page header | **3840×1646** | 21:9 | 1646×660 @ (1097, 493) |
| Search results | **3840×2560** | 3:2 | 2168×1030 @ (836, 765) |

- The **safe area is where all critical art/text must live** — everything
  outside is bleed that different devices/placements crop, and the store UI
  (app name, icon, buttons, gradient scrims) overlays parts of the canvas.
- The **universal** asset is one 16:9 master Apple can crop for both header
  and search placements — note its safe area is horizontally centered but
  sits **above** vertical center (top margin 660, bottom 1328). Apple
  recommends reusing one design across placements for brand recognition.
- Header/search safe areas are centered on their canvas.

## Format rules

- Images: PNG or JPEG, RGB, no transparency (match screenshot rules; the
  template renders are opaque).
- Video: 5–30 s (Apple Ads spec), autoplays **muted**, loops — design for
  silent, seamless looping; the poster frame must stand alone.
- Text in assets: short phrases that *enhance* rather than describe; must be
  **localized** for every locale you ship (`render.mjs --locale`).

## Content restrictions (App Review)

- No prices, discounts, offers, URLs, copyright symbols.
- No unearned awards/claims; no Apple designations (Editor's Choice etc.);
  no other-platform logos or references.
- Age-appropriate for a 4+ audience regardless of the app's rating.
- Reflect the app's actual look/content — no fake UI.

## Submission

- **Now (until the fall ASC update):** nothing to submit yet — prepare assets
  at the sizes above so they're ready on day one.
- **At launch:** App Store Connect → app → **Asset Library** → upload → submit
  for review (no version needed) → place on header/search once approved. Use
  the ASC **Preview** tool to check the product page on iPhone/iPad, both
  orientations, per language, before publishing.
- **API:** Apple announced App Store Connect API support for uploading and
  submitting to the Asset Library. As of the current published OpenAPI spec
  (**4.4.1**, 2026-07-15) the endpoints are **not shipped yet** — only
  `backgroundAssets` exists. `rocket assets --probe` re-checks the live spec;
  wire the uploader into `_shared/rocket/lib/creative.mjs` when it lands.

## Official design templates (downloaded 2026-08-31)

- Photoshop: `creative_assets-product_page_header_template-static.psd`,
  `…search_results_template…`, `…universal_asset_template…` —
  `https://devimages-cdn.apple.com/design/resources/download/app-store/…`
- Sketch: `creative_assets-templates.sketch`; Figma: `creative_assets-templates.fig`
  (via `developer.apple.com/go/?id=figma-creative-assets-templates` etc.)
