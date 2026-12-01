# Building & signing — `rocket build` / `_shared/local-ci-archive.sh`

> Source of truth: `_shared/local-ci-archive.sh`, `rocket.mjs`
> `cmdBuild`/`buildScriptFor`, plus your per-app `.local-ci.conf` files.

`rocket build <app>` prefers the app's **own** release script
(`Scripts/asc-upload.sh`, `scripts/asc-upload.sh`,
`Scripts/local-ci-archive.sh`, `scripts/local-ci-archive.sh` — first hit
wins; an app's signing/targets may be tuned, e.g. Blip's sandboxed
BlipAppStore needs automatic signing) and falls back to the shared
`_shared/local-ci-archive.sh`. Either way it runs in the app dir with
`ASC_API_KEY_ID` / `ASC_API_ISSUER_ID` / `ASC_API_KEY_PATH` injected from
`~/.rocket/config.json`. Apps with `"pipeline": "xcodecloud"` skip all of
this (Xcode Cloud builds on push); `--local` forces a one-off local archive.

## The shared pipeline, in order

1. Source `.local-ci.conf` (if present, from the CWD).
   - **1a. Pick the Xcode** — `XCODE_APP` / `LOCAL_CI_XCODE` / an inherited
     `DEVELOPER_DIR` → `/Applications/Xcode.app` → `xcode-select -p`, exported
     as `DEVELOPER_DIR` for every `xcodebuild`/`xcrun`/`altool` in the run (the
     machine-wide `xcode-select` is left alone). A **beta toolchain is refused**
     unless `ALLOW_BETA_XCODE=1`: Apple accepts a beta-SDK upload and rejects
     it only at review submission, after it has burned a daily upload slot —
     see [troubleshooting](troubleshooting.md#upload-accepted-submission-refused-beta-sdk).
2. Discover the `.xcodeproj` (CWD glob, then one level deeper, or
   `PROJECT_PATH`).
3. Route **all outputs under
   `~/Library/Developer/Xcode/local-ci/<project>/`** (archive, DerivedData,
   exports, logs), with a `build/local-ci` symlink in the project for muscle
   memory. This is not cosmetic — see the xattr trap below.
4. Auto-detect `DEVELOPMENT_TEAM` (exact-match awk; the
   `DEVELOPMENT_TEAM_*` family of settings share the prefix and used to
   poison the grep).
5. Resolve the ASC key (env → `~/.appstoreconnect/private_keys` →
   `~/private_keys`); require `ASC_API_ISSUER_ID` unless `SKIP_UPLOAD=1`.
6. Discover schemes per platform (override var → scheme named like the
   project → first scheme whose `SUPPORTED_PLATFORMS` includes the SDK key).
   Candidate platforms: macos, ios, tvos, visionos, watchos.
7. Sync App Store provisioning profiles from Xcode's UserData cache into
   `~/Library/MobileDevice/Provisioning Profiles/` (headless; profiles stay
   fresh as long as you develop in Xcode normally).
8. Run `PREBUILD_CMD` (fail = abort).
9. Per platform: **archive** (with `-allowProvisioningUpdates
   -skipMacroValidation -skipPackagePluginValidation`, full log to
   `logs/<platform>-archive.log`) → **export** → **upload** (`xcrun altool
   --upload-app`). A platform failure is recorded and the loop continues.
10. If *everything* succeeded: run `POSTBUILD_CMD` (inherits TEAM_ID +
    ASC env), then the optional `WITH_SCREENSHOTS=1` review-mode screenshot
    render (non-fatal).

## `.local-ci.conf` knobs (env vars work too)

```sh
PLATFORMS="ios tvos"                # subset; default = all auto-detected
PROJECT_PATH=/abs/path.xcodeproj    # if discovery is ambiguous
TEAM_ID=ABCDE12345                  # override auto-detect
MACOS_SCHEME / IOS_SCHEME / TVOS_SCHEME / VISIONOS_SCHEME / WATCHOS_SCHEME
SKIP_UPLOAD=1                       # build only
PREBUILD_CMD="./scripts/coverage-check.sh"     # runs before archive; fail = abort
POSTBUILD_CMD="./scripts/notarize-dev-id.sh"   # runs only if every platform succeeded
CONFIGURATION=Release               # Debug for smoke tests
FORCE_AUTOMATIC_SIGNING=1           # skip manual-profile lookup (cloud signing)
ASC_API_ISSUER_ID="${ASC_API_ISSUER_ID:-<uuid>}"  # issuer isn't a secret; the .p8 is
WITH_SCREENSHOTS=1                  # render review-mode screenshots after success
XCODE_APP=/Applications/Xcode.app   # which Xcode archives (default; LOCAL_CI_XCODE /
                                    # an inherited DEVELOPER_DIR work too) — never a beta
ALLOW_BETA_XCODE=1                  # TestFlight-only: App Review refuses beta-SDK builds
```

Examples:

- Gate every archive on a coverage ratchet: `PLATFORMS="ios"`,
  `PREBUILD_CMD="./scripts/coverage-check.sh"` (the gate can also regenerate an
  XcodeGen project, so no separate generate step).
- An app whose watch app ships *embedded* pins `PLATFORMS="ios"` — a standalone
  watchOS export fails (`method app-store-connect is invalid for watchOS`).
  `POSTBUILD_CMD` can then build/notarize/publish a Developer-ID distribution
  after the App Store upload.
- Pinning a scheme (`TVOS_SCHEME="MyAppTV"`) stops auto-discovery crawling a
  slow multi-scheme project.

## Manual vs cloud signing

`exportArchive` can sign two ways, and the script picks per archive:

- **Cloud (automatic) signing** — `signingStyle: automatic` plus the ASC API
  key passed via `-authenticationKeyPath/-authenticationKeyID/
  -authenticationKeyIssuerID -allowProvisioningUpdates`. This lets Xcode
  fetch/create distribution certs+profiles headlessly, **but only if the API
  key has cloud-signing permission** (Admin / App Manager with "Access to
  certificates, identifiers & profiles"). A screenshots/metadata-scoped key
  gets a **401 from Apple's signing service** during export — that's the
  symptom that the key can't cloud-sign, not that your credentials are wrong.
- **Manual signing** — the default attempt: for **every bundle in the
  archive** (main app, each `.appex`, the watch app) the script looks for a
  cached App Store profile in `~/Library/MobileDevice/Provisioning Profiles/`
  whose `application-identifier` entitlement equals `<team>.<bundleId>`.
  Selection rules (all in `find_appstore_profile`):
  - App Store profiles are recognized by having **no `ProvisionedDevices`**.
  - **Xcode-managed profiles are skipped** — they can't be used with manual
    signing ("requires a manually managed profile").
  - Platform-correct only: iOS-family = `.mobileprovision` keyed on
    `application-identifier`; macOS = `.provisionprofile` keyed on
    `com.apple.application-identifier`. (A macOS export must never pick up an
    iOS profile, and vice versa.)
  - **All-or-nothing:** manual signing does NOT auto-resolve bundles missing
    from the `provisioningProfiles` dict — an unmapped appex fails with
    "requires a provisioning profile". If *any* nested bundle lacks a cached
    profile, the script falls back to automatic signing for the whole export.

  So keep **one manual App Store profile per nested bundle** ("MyApp AppStore",
  "MyApp Watch AppStore", "MyApp Watch Widget AppStore") installed locally.

- **macOS extra:** App Store exports wrap the app in an installer `.pkg`.
  With manual signing the script must name the installer identity explicitly
  (`installerSigningCertificate: 3rd Party Mac Developer Installer`) or
  xcodebuild auto-picks one and then *wrongly validates it against the app
  profile* ("Provisioning profile … doesn't include signing certificate
  '3rd Party Mac Developer Installer'").

### Profile regeneration patterns

- Profiles expire annually; Xcode auto-refreshes its UserData cache whenever
  you build/open the project (or run "Download Manual Profiles" in
  Settings → Accounts). Step 7 of the pipeline mirrors that cache headlessly.
- New bundle / new capability: create the manual App Store profile via the
  ASC API (or the portal), download once, and it lands in the cache → gets
  synced on the next run.
- **Capability gotcha:** some capabilities — notably **DECLARED_AGE_RANGE**
  (the 26-SDK age APIs) and **Sign in with Apple at Work & School (SCA)** —
  are **not in the public ASC API's capability enum**, so you cannot attach
  them to a bundle id programmatically. The working pattern: let Xcode
  auto-signing assign the capability to the bundle id once (build with
  automatic signing in the IDE), *then* mint the manual App Store profiles —
  the portal profile picks up the capability that the API can't name.

## Build numbers

Conventions this tooling assumes (ASC enforces some, the rest are policy):

- **Integer-only, ascending.** `CFBundleVersion` is a plain integer
  (`26`, `27`, …) that only ever goes up. ASC orders builds within a release
  train by upload date, and `rocket submit` sorts `-uploadedDate` and only
  accepts the **newest** upload for the version — dotted or reused build
  numbers make "which build is this" ambiguous for both ASC and you.
- **Train ordering:** ASC groups builds by *marketing* version
  (`preReleaseVersion.version`); a new marketing version starts a new train
  and the build counter keeps climbing globally (simplest: never reset it).
- **Collisions:** uploading a build number that already exists in the train
  is rejected at upload time by ASC ("…has previously been used") — bump and
  re-archive; there is no overwrite.
- **Xcode Cloud has its own counter.** That's the whole reason
  `pipeline: "xcodecloud"` apps skip the local archive: two pipelines
  uploading into one train race each other's numbers
  (see [README — build pipelines](../README.md#build-pipelines-pipeline-in-rocketconfigjson)).

## The FileProvider xattr / codesign-detritus trap

iCloud's FileProvider locks `com.apple.FinderInfo` and
`com.apple.fileprovider.fpfs#P` xattrs on directories under iCloud-synced
roots (`~/Documents` on most setups) — unremovable even by root — and
codesign rejects bundles carrying them with **"resource fork, Finder
information, or similar detritus not allowed"**. Worse, on a
FileProvider-tagged repo dir the xattrs get **re-injected within seconds** of
stripping them, so strip-and-retry loses the race.

Mitigations, in order of preference:

1. The shared script's approach: route archive/DerivedData/exports/logs under
   `~/Library/...` (outside any synced root). This is why `BUILD_DIR` is not
   in the project.
2. Any ad-hoc `xcodebuild` you run against a repo that lives under iCloud
   must pass `-derivedDataPath /tmp/<something>` for the
   same reason.
3. If a project has a strip-xattrs build phase, mark it
   `basedOnDependencyAnalysis: false` — stamp-output strip phases get
   skipped on incremental builds and the detritus failure comes back.

And one universal rule: **never pipe `xcodebuild` output**
(`xcodebuild … | tail`) — the pipe masks the exit code and a failed build
reads as success. The shared script always redirects to a log file and tails
the file on failure instead.

## Outputs

Under `~/Library/Developer/Xcode/local-ci/<project>/` (symlinked from
`<project>/build/local-ci`):

```
<platform>.xcarchive                the archive
<platform>-export/                  the exported .ipa (iOS/tvOS) or .pkg (macOS)
<platform>-ExportOptions.plist      the generated export plist (inspect to see which signing won)
logs/<platform>-{archive,export,upload}.log
```

See also: [the release lifecycle](../README.md#the-release-lifecycle) ·
[screenshots](screenshots.md) · [troubleshooting](troubleshooting.md)
