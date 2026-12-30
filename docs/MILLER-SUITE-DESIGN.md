# Miller Suite: cross-app subscription design

Status: stages 1-3 built 2026-12-10 (package + worker with tests; nothing deployed). Nothing here is deployed; no ASC subscription groups exist yet.
Package: `_shared/MillerSuite` (Swift). Worker: the shared licence worker (see the licensing service design).

## Decisions already made (owner)

- Subscription only, with one exception: Ultimate Lifetime (owner, 2026-12-18; see below). No lifetime Suite or Player Won. Per-app one-time unlocks stay (ExampleUtil Pro etc).
- Tiers: **Suite** = utility apps. **Player Won** = clever-games bundle. **Ultimate** = every app, plus an iOS subscription unlocks the Windows/Android features.
- No accounts, local-first. Scripture Alone is excluded forever (free by licensing). Neon Club stays Parlor-only.
- Every paywall carries the optional-support note.

## The constraint that shapes everything

StoreKit 2 entitlements are **per app (bundle id)**. `Transaction.currentEntitlements` in app B never lists a product bought in app A, and a subscription group belongs to one app. There is no cross-app receipt API. So "buy once, unlock everywhere" cannot be a StoreKit feature; it has to be a thing we carry between apps ourselves.

## Entitlement type

`SuiteEntitlement` (Codable, versioned):

| field | meaning |
|---|---|
| `version` | schema, 1 |
| `tier` | `suite` / `playerWon` / `ultimate` |
| `productID`, `sourceBundleID` | what was bought and in which app |
| `originalTransactionID` | Apple id, the only identifier we keep |
| `expiresAt`, `willAutoRenew`, `graceExpiresAt` | from the verified transaction and renewal info |
| `environment` | `production` / `sandbox` (sandbox never unlocks a production build) |
| `transactionJWS`, `renewalJWS?` | Apple's own signed blobs, kept verbatim |

**The signature is Apple's, not ours.** The entitlement is the raw StoreKit JWS pair. Any app in the suite can re-verify it offline: parse the compact JWS, take the `x5c` chain from the header, validate it to Apple Root CA G3, and check the ES256 signature with the leaf key. That means no private key ships in any app, nothing to extract and abuse, and no server is needed for iOS/macOS/tvOS/visionOS sharing. (This replaces the brief's idea of "our own signed entitlement"; a key we sign with would have to live in the binaries.)

Verification checks, in order: chain to Apple root; signature; `bundleId` in the owner's bundle-id allowlist; `productId` parses as a suite product; `revocationDate` absent; `environment` matches the running build; not expired (see grace).

## Product ids

Product ids must be unique per developer account, and each app needs its own subscription group, so every app carries its own copy of the three tiers:

`<app bundle id>.suite.<tier>.<period>`, e.g. `org.example.ExampleUtil.suite.ultimate.yearly`. Tier is `suite|playerwon|ultimate`, period `monthly|yearly`. `SuiteProductID.parse` is the single decoder. A purchase of any of these in any app yields the same entitlement shape.

An app only *sells* the tiers that cover it (a utility app sells Suite + Ultimate; a game sells Player Won + Ultimate), but it *honours* any verified entitlement that covers it.

## How it is shared with no accounts

Two channels, same payload, both holding only the JWS pair and derived fields:

1. **Keychain access group** `<TeamID>.org.example.suite` (device-local, not synchronizable). Gives instant sharing between the owner's apps on one device. Needs the group in every app's entitlements.
2. **CloudKit private database** in the shared container `iCloud.org.example.suite`, record type `SuiteEntitlement`, one record named `current`. Carries it to the owner's other devices (including Apple TV and Vision). The user's own iCloud, so no account of ours. A synchronizable keychain item is the optional third path for people with iCloud Keychain.

`SuiteAccess.refresh()` (on launch, foreground, and `Transaction.updates`):

1. Collect candidates: this app's own StoreKit entitlements, plus records from keychain and CloudKit.
2. Verify every candidate's JWS independently. Anything that fails is dropped, never trusted for being in our own store.
3. Pick the best (latest `expiresAt`, higher tier on a tie).
4. Write the winner back to every store that is missing it or older. This is how app A's purchase reaches app B and device 2.
5. Publish `isActive(tier)` to the UI. The last verified result is cached so launches work offline.

### Renewal gap and grace

Only the app where it was bought can see renewals. A user who buys in app A and then only opens app B would see the stored JWS expire. Mitigations, all in the package:

- Renewal info is stored. `willAutoRenew == true` gives a 16 day grace past `expiresAt` (Apple's billing retry window), `false` gives none. Subscriptions that renew are therefore honoured until the source app is next opened.
- Any app that sells the subscription also runs `Transaction.updates` and refreshes the shared copy on every launch.
- If a stored entitlement is within 3 days of expiry (or in grace) and unrenewed in this app, the paywall's status row says "Open <source app> to refresh, or subscribe here" and offers the local purchase. Buying here simply creates a fresher entitlement and the same merge applies.
- Known limit, stated plainly: a user who subscribes, never reopens the source app and relies on grace will lose access after the grace window and must reopen it once. Acceptable for this audience; the alternative (a hub app or a server holding Apple credentials per user) breaks the no-accounts rule.

### Replay

A JWS could be copied to another person by someone deliberately extracting it from their keychain. Same exposure as any receipt; it carries no personal data and the cost of abuse is one person's subscription. Not worth a server.

## Per-app plug-in (the small protocol)

```swift
public protocol SuiteAppEntitlement: Sendable {
    var appID: String { get }                 // bundle id
    var ownProductIDs: [String] { get }       // the app's own one-time unlock(s)
    func hasOwnEntitlement() async -> Bool    // ProStore.isPro, Haven's sub, a game pack...
}
SuiteAccess.shared.isUnlocked(for: app) async -> Bool   // own || suite covers app
```

Apps keep their existing stores (ExampleUtil `ProStore`, Haven's, Blip's, game packs). The only change per app is to ask `SuiteAccess` instead of reading its own flag, plus adding the suite products to its own group. `SuiteCatalog` maps bundle id → family (`utility`, `game`, `excluded`); Scripture Alone is `excluded` in code and the package refuses to ever report it as covered.

## Cross-platform (Ultimate on Windows/Android)

Apple guideline 3.1.3(b): a multiplatform service may let people use what they bought elsewhere, provided the same purchase is available as an IAP in the iOS app. It is.

```
iOS app (Ultimate)                    license worker                    Windows/Android app
  1. POST /suite/link  { jws } ────▶ verify via App Store Server API
                                      (originalTransactionId only)
  ◀── { code: "K7QM-2XPD", ttl 10m }  store code → originalTransactionId
  2. show code + QR
                                                                      3. POST /suite/redeem { code, deviceSecretHash }
                                      mint MSU1 token (Ed25519, 35 d)  ◀──
                                      remember hash(deviceSecret) ───▶ { token, linkId }
                                                                      4. every ~7 days: POST /suite/refresh
                                                                         { linkId, deviceSecret }
                                      re-check status with Apple ──────▶ new 35 day token, or 402 lapsed
```

- Worker holds the App Store Connect in-app purchase key (`.p8`, key id, issuer) as secrets, never in any app. It calls `GET /inApps/v1/subscriptions/{originalTransactionId}` (production, then sandbox) and trusts that answer, not the posted JWS. The posted JWS is only used to extract the transaction id (after the same signature check) so a random id cannot be guessed against Apple.
- Worker stores per link: `originalTransactionId`, SHA-256 of the device secret, created/last-refresh time. **No email, name, IP or device info.** Up to 5 links per subscription; the iOS app lists and revokes them (`/suite/unlink`).
- Token is a normal `ESL1` token (same Ed25519 key, so the Go verifier and Windows app need no change): `{v, id: "msu-<linkId>", p: <product the device asked for, allowlisted>, f: ["all"], h: "Miller Suite Ultimate", iat, exp}`; `exp` = 35 days. Other apps (SnapEye, Android) get their own `p` and embed the same public key. A lapsed subscription simply stops refreshing and dies at expiry, so the revocation list is only needed for refunds (`REFUND` / `REVOKE` notifications, below).
- Windows/Android verify offline with the embedded public key; refresh is opportunistic and failure never locks anyone out before `exp`.
- Optional but recommended: App Store Server Notifications V2 to `POST /suite/notify` (signed by Apple) to add refunded `originalTransactionId`s to the existing signed revocation list.

Not deployed until the owner approves prices; the worker ships with tests and a `SUITE_*` config block that is inert until secrets are set.

## Ultimate Lifetime (owner, 2026-12-18)

One one-time purchase that unlocks every paid app and feature, forever: the same coverage as Ultimate, never expires. Reverses "no lifetime" for this single product; Suite and Player Won stay subscription-only, and per-app one-time unlocks stay. Price lives in App Store Connect and the private notes, not here.

- **Product id** `<bundle>.suite.ultimate.lifetime`, a non-consumable in every selling app (`SuiteProductID` period `lifetime`, parsed for Ultimate only). Same JWS sharing as the subscriptions: Apple's transaction JWS, re-verified by every app, no key of ours.
- **Verifier**: a lifetime transaction has no `expiresDate`; the verifier requires that (a lifetime with an expiry, or a subscription without one, is malformed), skips renewal info, and sets `expiresAt` to `SuiteEntitlement.neverExpires`. Revoked (refunded) and wrong-environment transactions are refused as before. A lifetime always wins the merge over any subscription.
- **Known limit**: a copy of a lifetime JWS in another app's keychain or CloudKit record does not learn of a later refund until the source app refreshes. Same exposure as any receipt; the cross-platform path asks Apple and honours refund notifications.
- **Storefront**: `StoreKitSuiteSource.productIDs` lists the lifetime for Ultimate only. Apps show it below the Ultimate subscriptions.
- **Gifts**: an App Store Connect offer code on the lifetime product (redeemed in any app, then shared by the Suite as above), or an operator comp of `miller-suite/ultimate-lifetime` in the licensing service (no end date, never-expiring licences, covers Windows, Android and Linux).
- **Cross-platform**: licensing catalog plan `ultimate-lifetime` (one-time, same features and `includes` as `ultimate-yearly`, Apple ids `<bundle>.suite.ultimate.lifetime`).
- **Creating the products**: `rocket/scripts/miller-suite-lifetime.mjs` (dry run by default; price read from the private prices file).

## Quiet discoverability (owner, 2026-12-19)

People should be able to find the optional paid layer without being nagged. `SuiteDiscovery.swift` carries the shared pieces; each app adds them
where its paid features live.

1. Paid features show in place with a small badge (`.suitePlusBadged`, `SuitePlusBadge`); a tap opens a short sheet about the paid layer.
2. One gentle, dismissible line after a real win, such as the third saved song (`SuiteNudgeLine`, `SuiteNudgePolicy`). Closing it, or following
   it, ends it for good. It is never shown to someone who already has the paid features.
3. An always-there row at the top of Settings, or the app's nearest equivalent (`SuitePlusRow`).
4. Nothing at launch and nothing on a timer. (The original "no pop-ups" was replaced on 2026-12-22, see the next section.)

The policy is pure and tested (`DiscoveryTests`); views carry no prices (StoreKit supplies them in the sheet). Strings are in nine locales,
machine-written and marked `needs_review`.

## Offering the plans (owner, 2026-12-22; first offer moved up 2026-12-30)

"Like the ask for review it should gauge user engagement and present it if they are using the app enough." `SuiteOffer.swift` holds one rule for
every app: `SuiteOfferPolicy` decides (pure), `SuiteOfferCenter` waits for the calm moment, `.suiteOffer` presents the app's own plans sheet.

- **Earned:** the first finished result earns the first offer, once. Until 2026-12-30 it waited for 3 different days and 5 finished things
  (10 rounds in a game), by when most people had already decided.
- **After the result, never over it:** `finishedSomething()` alone shows nothing. The offer waits for `calmMoment()`, which an app calls when
  the result was seen and closed. The plans have a close button from the first frame.
- **Rare:** 3 offers in all, the later two unchanged. The second waits 30 days and 10 more finished things, the third 90 days and 10 more (20 in a game). Opening the
  plans by hand, or through a locked feature, starts the same wait and uses up no offer.
- **Never to someone who paid**, and never when the purchase record could not be read (`SuiteOwnership.unknown`).
- **Never mid-task:** only at a moment the app names (`calmMoment()`), after something was finished in the same session, with a clear screen and
  nobody typing. Work that starts meanwhile drops the offer without using it up.
- **Never within 7 days of a review request**, in either direction (`mayAskForReview`; the request's date is
  read from the app's rating manager, `SuiteReviewRecord`).
- **The review request, for an app without its own:** `SuiteOfferCenter(..., review: SuiteReviewAsk())` asks at the same calm moments, for people
  who paid and people who didn't alike, after 10 launches, 7 days and 3 finished things (5, 2 and 5 in a game), once per version and 120 days
  apart. An app that already has a rating manager passes nothing.
- **Never an empty sheet:** nothing is offered while the App Store lists no product.

Each app calls `finishedSomething()` on its success path, `calmMoment()` when the person is between things, and `plansOpened()` where a tap
opens the plans. `finishedSomething()` belongs only where the result is a good one: a batch that saved space, a cleared board, an export
that was written. An app that wants a habit first can still pass its own `SuiteOfferRules`. Every app also keeps a plain "Plans" row in Settings or its nearest equivalent.

## What stays out of scope

Scripture Alone. A lifetime Suite or Player Won (only Ultimate has a lifetime). A Suite account or login. A hub app. Google Play Billing, in any app, ever (owner decision 2026-12-11: none of the apps use Play Billing). Android Suite/bundle purchases happen on the web through the shared licensing service, in DIRECT builds distributed outside Play; no paid-unlock or web-checkout path exists inside any Play-distributed build. Until then Android/Windows are unlocked from iOS, or by ES's own license-key path.

## Prices

Kept out of this repo (it is open source). The proposal and the Hopps sales evidence are in the owner's private notes (`MILLER-SUITE-PRICING.md`). Nothing is created in ASC until the owner approves.

## Stages

1. This document. 2. `_shared/MillerSuite` Swift package + tests (logic tested without UI/simulator; CloudKit and Keychain stores compile but are exercised only in an on-device lane). 3. Worker extension `/suite/*` with tests (done, branch `windows-paid`, commit 359f57c); no Go change needed because tokens are ESL1. 4. After approval: ASC subscription groups per app via `rocket`, worker deploy, per-app wiring by each app's session.

## Multiplayer rule (owner)

Paid options are checked only when a multiplayer game is created, and only the starter needs the pack or tier. Invited players always join free. `SuiteAccess` therefore has no join or guest API; games call `isUnlocked`/`grants` on the starter's device only. Player Won (and Ultimate) also grant Neon Club benefits inside Parlor (`SuiteBenefit.neonClub`, owner unsure, easy to remove); the Neon Club products themselves stay Parlor-only.
