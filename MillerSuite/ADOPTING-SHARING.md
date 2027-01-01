# Sharing purchases between the apps

Two apps see each other's purchases only if they look in the same place. Let the package pick that place.

`com.example.shared` below stands for your apps' one shared identifier. Use the same value in every app.

## 1. Entitlements (every platform target, including TV and generated `project*.yml` entitlements)

```xml
<key>keychain-access-groups</key>
<array>
    <string>$(AppIdentifierPrefix)$(CFBundleIdentifier)</string>   <!-- the app's own group FIRST -->
    <string>$(AppIdentifierPrefix)com.example.shared</string>
    <string>$(AppIdentifierPrefix)com.example.shared.entitlement</string>
</array>
<key>com.apple.developer.icloud-container-identifiers</key>
<array><string>iCloud.com.example.shared</string></array>   <!-- keep the app's own containers -->
<key>com.apple.developer.icloud-services</key>
<array><string>CloudKit</string></array>
```

And in **Info.plist** (and `project.yml` where it generates the plist), in the same change:

```xml
<key>MillerSuiteIdentifier</key>            <!-- every target that uses the suite, Mac included -->
<string>com.example.shared</string>
<key>MillerSuiteCloudKit</key>              <!-- every target that is not a native macOS one -->
<true/>
```

The group, service and container names are all derived from `MillerSuiteIdentifier`; without it nothing is shared,
and `configurationProblems()` says so. Never set `MillerSuiteCloudKit` without the iCloud entitlement: `CKContainer`
traps.

- **Own group first**: the first group is where items written without a group go. If the app already lists an own group,
  keep it exactly as spelled (renaming it strands what is stored there) and keep it first.
- An app whose only group was a suite group keeps finding its old items; new ones go to its own group.
- Macs need a provisioning profile that carries these (App Store, TestFlight, or Developer ID with a profile).
  A build without one shares nothing through the keychain; `configurationProblems()` says so.

## 2. App ID (developer portal, or automatic signing)

Enable **iCloud with CloudKit** on the App ID and assign the container `iCloud.com.example.shared`.
Regenerate the profiles. Keychain sharing needs no portal switch. The record type `SuiteEntitlement`
must exist in the container's **production** CloudKit schema.

A Miller Suite plan and a Player Won plan can run side by side, so each store keeps, besides the one entitlement, the best
plan per family (keychain accounts and CloudKit record names `family.utility` and `family.game`, same record type). Each
app uses the best plan that covers its own family.

## 3. Code

Replace the app's own store list, group and service names, prefix probe and environment list:

```swift
let access = SuiteAccess.standard(bundleID: bundleID, catalog: catalog, trust: AppleChainTrust(rootCertificateDER: root))
```

If the app needs to build `SuiteAccess` itself (its own `own` source, clock or test seam):

```swift
let verifier = SuiteVerifier.forThisBuild(trust: trust, allowedBundleIDs: catalog.sellingBundleIDs.union([bundleID]))
let access = SuiteAccess(verifier: verifier, stores: SuiteSharing.stores(), own: own, catalog: catalog)
```

The app's family comes from `catalog` and the running bundle id. Where the two differ (a test host, say), pass `family:`.

- Use `SuiteSharing.stores(cloud: false)` for an offline quick check. Tests and capture runs should pass no stores.
- Do not pass a hand-written environment set or `SuiteEnvironment.forThisBuild` to `SuiteVerifier.init`: that skips
  the Mac TestFlight / App Review check. Use `.forThisBuild(...)`, or `await SuiteEnvironment.current()`.
- Delete custom keychain stores; the standard set covers the Mac data-protection keychain.
- In a debug build, log `SuiteSharing.configurationProblems()`. A store the build cannot use is also named in
  `access.lastErrors`.
- A custom `SuiteOwnSource` should return refunded lifetimes and refunded subscription transactions from
  `revokedTransactions()`, and nothing when StoreKit does not answer.
- Do not read entitlements with `dlsym("SecTaskCreateFromSelf")`: App Review can treat it as private API.

## 4. Package copy and registry

Re-vendor the whole `MillerSuite` folder (or move the pinned Ark commit that CI checks out) to 1.1.0 or later, and
bundle the current registry: an app rejects a purchase sold by an app its registry does not list.

An app that is as much a game as a utility goes in both `games` and `utilities`. Miller Suite, Player Won and Ultimate
each cover it, and its paywall sells all three: pass `family: .both`.

## 5. Check on devices

Buy in one app, open a second (same Apple Account, same device) and a third on another device. Repeat from a Mac
TestFlight build. Until every app ships the update, copies not yet updated only see what reaches the earlier keychain
group or iCloud.

## Known limits

- A Mac copy that has not updated reads the old file keychain, which the standard set does not write; it gets the
  purchase from iCloud, if it uses iCloud.
- A refund is learned by the app that sold the purchase. Until that app is opened again, other apps still honour
  their stored copy: a subscription until it ends, a lifetime until then. Keep `Transaction.updates` running and
  call `refresh()` from it, so that opening the app is enough.
- A refund takes back the one period it was for. A copy of an earlier period that was set to renew keeps its 16 days
  past the end.
- Purchases made with StoreKit Testing in Xcode are not counted: Xcode signs them with its own certificate, not
  Apple's. Test the suite plans with a stub `SuiteTrust`, or in the sandbox.
- Older package copies ignore shared refunds.
- Older package copies reject Ultimate Lifetime, and may overwrite it in the shared places with a lesser plan.
