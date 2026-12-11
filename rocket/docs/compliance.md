# Compliance: export encryption, France/China, and the EU (DSA)

> This page describes how the tool behaves and what its author learned. It is not legal advice;
> export, privacy and store rules change, so confirm your own obligations.

Three regulatory lines cut every app you ship, and none of them is a
per-release decision — they are **policy**. Rocket keeps that policy in each
app's `appstore-metadata.md`, audits the live App Store Connect state against
it, and writes the difference only when you say `--apply`.

```sh
rocket compliance --all                 # the audit: plist answer · ASC declarations · newest build · France/China/EU vs. money
rocket territories MyApp                # availability vs. the `## availability` policy (read-only)
rocket territories MyApp --apply        # …write the difference
rocket price MyApp                      # current base-territory price
rocket price MyApp free --apply         # make it free (or `4.99`, any Apple tier)
```

Every write reads the record back from ASC and fails if the change didn't
stick. Nothing here writes on a bare command.

## The policy sections

Two extra `## sections` in `appstore-metadata.md`. They are **not listing
copy**: `meta` never pushes them, `loc` never translates them, and `meta-pull`
carries them over when it regenerates the file.

```md
## availability
<!-- comments are ignored -->
exclude: eu, france, china
new_territories: yes

## price
free
```

- `exclude:` — comma-separated **named sets** and/or ISO 3166-1 alpha-3 codes.
  Sets: `eu` (the 27 member states), `eea` (EU + ISL, LIE, NOR), `france`,
  `china` (mainland — HKG/MAC/TWN are separate territories), `uk`,
  `switzerland`, `russia`. Unknown names are an error, never a silent no-op.
- `new_territories:` — `yes`/`no` for Apple's "make available in new
  territories automatically". Optional. (Read and compared; on an existing
  record there is no API write for it — flip it in ASC if it drifts.)
- `## price` — the base-territory customer price: `free` or a number. Apple
  derives every other territory from the base (USA).

## `rocket territories`

Subtractive by default. `exclude` turns territories **off** and nothing else
moves, so an exclusion somebody made by hand in ASC survives a policy run. To turn things back on:

| Flag | Effect |
|---|---|
| `--exclude a,b` | override the file's exclude list for this run |
| `--include a,b` | re-enable a set — the undo for an earlier exclude |
| `--reset` | everything NOT excluded becomes available |
| `--new-territories yes\|no` | compare/declare the auto-new-territories flag |
| `--all` | every registered app that has a policy (apps without one are skipped silently) |
| `--apply` | write; without it the command prints the plan and exits 0 |

The plan is printed as `− turn off N: EU·27, CHN` / `+ turn on …`, naming
whole sets where a set is fully covered.

**How it writes.** The v2 availability API has two shapes that are *not*
interchangeable: `POST /v2/appAvailabilities` is **create-only** (every
territory with placeholder ids) and 409s "already exists" on any app that has
a record — which is every shipped app. The working path is
`PATCH /v1/territoryAvailabilities/{id}` per territory (the v1 spelling; `/v2/`
404s). Rocket patches only the territories that change, then re-reads the
record and errors if any flip didn't land. Availability is app-level and
independent of versions — a version sitting in review doesn't block it.

## `rocket price`

```sh
rocket price Blip                 # base territory USA · now: $2.99 (proceeds $2.54)
rocket price Blip free            # shows the plan
rocket price Blip free --apply    # writes a one-entry schedule, effective now
rocket price Blip --apply         # same, taking the price from `## price`
```

A schedule is replaced with one manual price in the base territory with
`startDate: null` (effective immediately); Apple re-derives the other 174
territories. Price points are per-app, per-territory ids that encode a tier;
Rocket finds the tier whose `customerPrice` matches and refuses a price that
isn't an Apple tier.

> **Going free is one-way on Google Play.** The App Store lets you go back to
> paid; Google Play does not — a free app can never be made paid again, and the
> Play price is changed by hand in the Play Console (there is no API). Rocket
> warns when the target is free; the warning is the whole point.

## `rocket iap-price`

```sh
rocket iap-price EnterSpace                          # every IAP + subscription, with its base price
rocket iap-price EnterSpace lifetime                 # one product: base territory, price now, scheduled changes
rocket iap-price EnterSpace lifetime 149.99          # shows the plan
rocket iap-price EnterSpace lifetime 149.99 --apply  # writes it, then reads it back
rocket iap-price Parlor monthly 4.99 --apply         # subscription: equalized in every priced territory
```

`product` is the full product id, a unique id suffix (`lifetime` matches
`com.example.App.lifetime`) or the product's name.

**One-time IAPs** (consumable, non-consumable, non-renewing) work like the app
price: `POST /v1/inAppPurchasePriceSchedules` with one manual price in the base
territory and `startDate: null` replaces the schedule, and Apple derives every
other territory. A manual override another territory had is dropped by that
write; Rocket lists those territories before `--apply`. Tiers come from
`GET /v2/inAppPurchases/{id}/pricePoints`.

**Auto-renewable subscriptions** have no schedule: every territory has its own
price rows. Rocket finds the base territory's tier (`--territory`, default
USA), reads Apple's equalized point for every other territory
(`/v1/subscriptionPricePoints/{id}/equalizations`) and posts one
`subscriptionPrices` row per territory that already sells the subscription and
whose price changes, effective now. Territories without a price are left alone
(a write there fails `UNSUPPORTED_TERRITORY`).

- **Increase:** `preserveCurrentPrice: true` by default, so existing
  subscribers keep what they pay until they cancel and only new subscribers pay
  more. `--raise-existing` moves everyone at renewal, after Apple's notice (and
  consent where required).
- **Decrease:** everyone moves to the lower price at their next renewal; the
  preserve flag doesn't apply.
- A price in effect can't be undone, only replaced. A territory may hold one
  scheduled change; one already scheduled makes that territory's write fail
  (Rocket warns first). A failed territory is reported and the run exits
  non-zero; rerunning skips territories already at the target.

## `rocket compliance`

One report per app, three surfaces, read-only (except `--attach`):

1. **The binary** — `ITSAppUsesNonExemptEncryption` in the app's `Info.plist`
   / `project.yml` / `INFOPLIST_KEY_…` build setting. `NO` means "exempt":
   every upload is auto-compliant and ASC never asks. `YES` means non-exempt:
   each build needs an APPROVED encryption declaration. `MISSING` is the thing
   that stops every upload at "Missing Compliance".
2. **App Store Connect** — encryption declarations on file (state, `exempt`,
   `availableOnFrenchStore`) and the newest build's `usesNonExemptEncryption`.
   `--attach` attaches an APPROVED/IN_REVIEW declaration to the newest build —
   Apple requires the *first* declaration to be completed in the ASC web UI
   (App Information → App Encryption Documentation); the API can only attach
   one that exists, and a `CREATED` one it can neither finish nor delete.
3. **Territories vs. money** — the live availability against the app's own
   `## availability` policy (`policy drift: … still on` → `rocket territories
   <app> --apply`), plus the one rule that isn't per-app: a monetised app (paid
   price, any IAP, any subscription group) with EU storefronts on needs DSA trader
   status — `exclude eu (or declare trader status)`. An app with no policy file
   gets the generic advice (France off; EU off if monetised) instead.

`--all` prints a table:

```
  app            plist   decl         build   price    FRA  CHN  EU    verdict
  MyApp          NO      CREATED(FR)  exempt  free     off  off  26/27 ✓
  PhotoApp       NO      none         exempt  free     off  on   26/27 ✓
  ProApp         NO      none         exempt  $14.99   off  off  0/27  ✓
```

### Why France and China

- **France** — French law (ANSSI) wants its own declaration for apps that ship
  non-standard crypto, and Apple's questionnaire asks "available in France?"
  for non-exempt builds. Excluding FRA makes the question moot for every app,
  exempt or not.
- **China (mainland)** — any app needs an ICP filing number to be sold there.
  Apple flags it as `MISSING_GRN` in `contentStatuses` (Rocket prints those as
  "flagged by Apple (available but not selling)"). Whether to exclude CHN is a
  **per-app call** written in that app's policy; `compliance` never imposes it.

### Why the EU hinges on money

Under the Digital Services Act Apple shows **trader** contact details
(name, address, phone, email) on the EU product page of any developer who
monetises there, and removes the apps of a developer who hasn't declared
status. A one-person shop that declines trader status keeps its **free**
apps (no IAP, no subscriptions) in the EU and takes its **paid** ones out —
that's what `exclude: eu` on the paid apps and `exclude: france, china` on the
free ones encodes. If you later become a verified trader, `rocket territories
MyApp --include eu --apply` puts an app back in one command.

Existing EU customers keep what they bought but **stop receiving updates** for
an app that leaves their storefront — decide with that in mind.
