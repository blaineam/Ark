# Troubleshooting

Failures that come up when shipping with this tooling, with their root
causes and fixes. Each one is reflected somewhere in the code — pointers
included.

## `appintentsmetadataprocessor` noise vs real warnings

Archive logs are full of `appintentsmetadataprocessor` lines ("warning:
skipping file…", extraction chatter) on any app that links App Intents.
**They're noise** — the processor scans every linked binary and grumbles
about the ones with no intents. Don't burn time on them, and don't let them
mask real output: the signal is the *final* exit status and the
`error:` lines. `local-ci-archive.sh` writes the full log to
`logs/<platform>-archive.log` and tails the last 30 lines on failure — read
the tail, then the file, in that order.

## Upload accepted, submission refused: beta SDK

Symptom: `altool`/`rocket build` says the upload succeeded, the build goes
VALID in ASC, and only `rocket submit` fails — 409
`BUILD_SDK_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION` /
`BUILD_XCODE_NOT_ALLOWED_FOR_APP_STORE_SUBMISSION` on the appStoreVersion.
Apple validates the SDK at **submission**, not at upload, so the bad binary
has already spent one of the app's per-day upload slots. A common way to get
here: the machine-wide `xcode-select` points at a beta Xcode (say, for new-OS
device work), so every local archive inherits the beta SDK.

Fix (already in `local-ci-archive.sh` §1a): the script resolves its own Xcode
(`XCODE_APP` / `LOCAL_CI_XCODE` / inherited `DEVELOPER_DIR` →
`/Applications/Xcode.app` → `xcode-select -p`), exports it as `DEVELOPER_DIR`
for everything it spawns, and **refuses beta toolchains** — by path, by
version string, or by a seed build number (`27A5252f`; releases like `17F113`
never end in a letter). `ALLOW_BETA_XCODE=1` overrides for TestFlight-only
runs. Keep a release Xcode installed at `/Applications/Xcode.app` next to the
beta.

## WAITING_FOR_REVIEW "editability"

ASC **half-accepts some writes** to a version in `WAITING_FOR_REVIEW` —
the API doesn't always reject, it silently mutates the version sitting in the
review queue. That's why:

- Rocket's `EDITABLE` set (`lib/asc.mjs`) deliberately excludes it — `meta`
  skips the platform, `draft` won't return it, `submit` refuses it.
- The screenshot uploader (`asc-screenshots.mjs`) **soft-skips** an in-review
  version with a printed explanation, exit 0. `--allow-in-review` overrides
  when you really do want to swap a submitted listing's screenshots.

If an in-review version must change: **developer-reject the submission**
first (pull it from the queue), edit, resubmit.

## macOS export: installer certificate validation

Symptom: `Provisioning profile … doesn't include signing certificate
"3rd Party Mac Developer Installer"` during a manual-signing macOS export.

Cause: native macOS App Store exports wrap the app in an installer `.pkg`;
with manual signing xcodebuild auto-picks an installer identity and then
*wrongly validates it against the app's provisioning profile*.

Fix (already in `local-ci-archive.sh`'s `make_export_options`): name it
explicitly in ExportOptions — `installerSigningCertificate: "3rd Party Mac
Developer Installer"`. Related: macOS profiles are `.provisionprofile` keyed
on `com.apple.application-identifier`; an iOS `.mobileprovision` must never
be matched for a mac export (the profile finder filters by platform).

## Cloud signing 401

Symptom: export with automatic signing dies with a 401 / authentication
failure from Apple's signing service, even though the same key uploads builds
fine.

Cause: cloud signing (`-allowProvisioningUpdates` creating/fetching
distribution profiles) requires an API key with certificates/profiles
permission; a metadata/screenshots-scoped key can't. Fix: keep manual App
Store profiles cached for **every** bundle in the archive (main app + each
appex + watch app — manual signing is all-or-nothing), or mint a privileged
key. See [building-signing.md](building-signing.md#manual-vs-cloud-signing).

## Transient ASC fetch timeouts

The ASC API occasionally times out or 5xx's a single GET (most visible
during `rocket submit`'s 30-second build polls, which can run for an hour).
`cmdSubmit` treats a failed poll as a hiccup — logs
`poll hiccup (<reason>) — retrying` and keeps polling — and re-mints the JWT
on every iteration so a long PROCESSING wait can't outlive the ~19-minute
token. If a one-shot command (`status`, `meta`) trips on a transient, just
re-run it; everything Rocket writes is idempotent or re-runnable.

## Simulator parallel-clone flakes

Symptom: simulator test runs randomly fail to boot/clone ("Unable to boot
device", cloned-simulator timeouts) when Xcode fans tests out across
simulator clones — especially with several devices already booted for
screenshot capture.

Fix: run suites with `-parallel-testing-enabled NO` (and keep capture and
test runs from sharing a moment). Determinism beats wall-clock here; flaky
suites that "never ran to completion" are treated as bugs to fix, not
background noise.

## xcodebuild exit-code masking — never pipe

`xcodebuild … | tail` (or any pipe) makes the **pipe's** exit status the
command's: a failed build reads as success and you find out at upload time —
or worse, you don't. Always redirect to a file and inspect it:

```sh
xcodebuild … > /tmp/build.log 2>&1 || { tail -40 /tmp/build.log; exit 1; }
```

`local-ci-archive.sh` and `capture-lib.sh` both follow this pattern.

## codesign "detritus" / FileProvider xattrs

Symptom: `resource fork, Finder information, or similar detritus not allowed`
at codesign time, possibly *returning* after you stripped the xattrs.

Cause: iCloud FileProvider locks `com.apple.FinderInfo` /
`com.apple.fileprovider.fpfs#P` xattrs on anything under a synced root
(`~/Documents`) and **re-injects them within seconds** on tagged repo dirs.

Fixes: build outside the synced root — the shared CI puts everything under
`~/Library/Developer/Xcode/local-ci/`; ad-hoc builds in synced repos
must pass `-derivedDataPath /tmp/…`; strip-xattrs build phases
need `basedOnDependencyAnalysis: false` or incremental builds skip them.
Full story in [building-signing.md](building-signing.md#the-fileprovider-xattr--codesign-detritus-trap).

## Game Center config shipped but no leaderboards/achievements appear in-game

Symptom: the app ships, everything looks right in App Store Connect — names,
formatters, sort orders, point values, all images processed — and players see
**nothing**. `rocket gc` reported `0 created · 0 updated · 34 already matching`,
which read as fully converged.

Cause: an entity created by Rocket is a **draft**. Its version sits in
`PREPARE_FOR_SUBMISSION` with no release record, so it never enters the
submission pipeline. Publishing is a separate POST to
`gameCenterLeaderboardReleases` / `gameCenterAchievementReleases`, and
"already matching" means "matching the spec", not "shipping to players".

**Read liveness from version state, not from release records.** The version
lives on the `/v2/` namespace (there is no `versions` relationship under `/v1/`):

```
GET /v2/gameCenterLeaderboards/{id}/versions   → { version, state }
     PREPARE_FOR_SUBMISSION = draft   READY_FOR_REVIEW = staged   LIVE = visible
```

Counting release records is wrong in both directions: a `LIVE` board can have
zero releases, and a release record's own `live` attribute is `false`
until the app version actually ships.

Fix, and the ordering that prevents it:

```
rocket gc <app> --dry-run     # reports "N live · N staged · N NOT published"
rocket draft <app> <version>  # an EDITABLE version must exist first
rocket gc <app>               # publishes drafts; exits non-zero if any remain
rocket submit <app> <version> # refuses to submit with unpublished drafts
```

### Two 409s that mean opposite things

```
no editable Game Center enabled versions   → too late; draft a new app version
unmodifiable LeaderboardVersion            → nothing to do; already live/staged
```

The second is **not** an error, so don't conflate them. Full contract in
[gamecenter.md](gamecenter.md#releases-and-version-state--configured-is-not-visible-to-players).

## Game Center challenge images: silent dimension failure

Symptom: `rocket gc` reports `✓ image x (uploaded)` but the challenge image
never goes live; the asset sits in a failed state with
`IMAGE_INCORRECT_DIMENSIONS`.

Cause: **ASC accepts the upload of a wrong-sized challenge image and only
fails it later, in asset processing — nothing errors at upload time.**
Challenge images are *not* the 512×512 that leaderboards/achievements take:
they must be **3840×2160, 16:9, RGB, no transparency**.

Fix: export at 3840×2160 with no alpha channel and re-run `rocket gc` — the
image sync detects the non-COMPLETE asset, deletes it, and re-uploads
(`· image x (replacing incomplete)`). Details in
[gamecenter.md](gamecenter.md#dimension-gotchas--read-this-twice).

## Stale build attached by submit

Symptom (historical, now guarded): `rocket submit` attached an older build
(say, 23 instead of 24) because an older same-version upload was already VALID
while the fresh one was still PROCESSING.

Guard: `cmdSubmit` only ever accepts the **newest** upload
(`sort=-uploadedDate`), waiting through its PROCESSING; if the newest is
FAILED/INVALID it stops and tells you to fix it or pin `--build <n>`.

**Second variant:** "newest visible" isn't enough either.
ASC's builds list lags uploads by several minutes, so right after
`rocket build` the newest build the API *returns* can still be the previous
(already VALID) one — on one platform and not another, if only one upload
has registered.

Guard: `cmdSubmit` reads the expected build number from the app project
(max `CURRENT_PROJECT_VERSION` across `project.yml` / `project.pbxproj`;
skipped for `pipeline: xcodecloud` apps, whose counter lives in CI) and
refuses any visible-newest below it, polling until the real upload appears.
When the project number is unknowable, the build already attached to the
draft sets the floor instead — submit never silently re-attaches a build
number ≤ the one already on the version. Both floors are skipped when you
pin `--build <n>` explicitly. On `--no-wait` or timeout it errors with the
mismatch spelled out rather than shipping the stale binary.

## INVALID_BINARY right after submit, and a submission that can never be re-run

Two failures, back to back — the first breaks the release, the second makes it
unfixable.

**Bug 1 — submit racing build processing.** Attaching a build the instant it
*appears* and submitting it while the binary is still processing makes ASC flip
the appStoreVersion to `INVALID_BINARY` and auto-**REJECT** the
reviewSubmission item.

The `processingState === 'VALID'` check was already there. It was reading the
wrong source: `/v1/builds` (the **list**) is served from an index that can show
a just-uploaded build as VALID before processing has actually finished. The
build's own resource, `/v1/builds/{id}`, is the truth — it goes
`PROCESSING → VALID | INVALID | FAILED`.

Guard: after the list nominates a build, `cmdSubmit` re-reads
`buildById(a, newest.id)` and keeps polling unless *that* says VALID
(`build N listed VALID but builds/<id> says PROCESSING — waiting…`). It checks
once more after attaching and before submitting, since processing can still
fail in between — if it flipped, submit aborts rather than shipping it.

**Bug 2 — no recovery from the wedged submission.** `submitVersionForReview`
reused any open submission matching
`filter[state]=READY_FOR_REVIEW,UNRESOLVED_ISSUES`. But a submission in
`UNRESOLVED_ISSUES` (what an auto-rejected item leaves behind) accepts
*nothing* more:

```
POST /v1/reviewSubmissionItems      → 409 reviewSubmission state does not allow adding more items
PATCH /v1/reviewSubmissions/{id}    → 409 appStoreVersions with id … is not in valid state
```

and the item POST failure was swallowed by a `try/catch` that only logged it,
so the run marched on to the PATCH and died there with a message pointing at
the *version* rather than the submission. Net effect: fix the binary all you
like, submit could never succeed again for that version.

Guard: `UNRESOLVED_ISSUES` submissions are no longer reused. By default submit
stops with the submission id and what to do about it. `--cancel-stuck` cancels
it (`PATCH {canceled: true}`), waits for it to actually leave the open set,
and opens a fresh submission:

```bash
rocket submit MyApp 1.1.3 --cancel-stuck
```

A failed item-add is now fatal too, instead of leaking into a confusing PATCH
error — except when the version is already an item on the submission, which is
checked first and is fine.

Canceling is destructive and ASC-visible, so it's opt-in: rocket never cancels
a submission you didn't ask it to. You can equally clear it by hand in App
Store Connect (App Review → Remove/Cancel Submission) and re-run plain
`rocket submit`.

**Follow-up — a cancel can take a while.** After `--cancel-stuck`, the canceled
submission can leave the open set at once but sit in `CANCELING`, still holding
the version, so every item POST 409s "not in valid state". The real cause is
only in the 409's `meta.associatedErrors`:
`ITEM_PART_OF_ANOTHER_SUBMISSION … reviewSubmission with id <canceled one>`.

Guards: ASC errors now carry `meta.associatedErrors` in the message and on
`err.codes` / `err.associated`. After canceling, submit polls the canceled
submission until it reads `COMPLETE` (it has let go of its items by then).
If the version is still held by *that* submission, the item-add retries for
about 3 minutes. If another submission holds it, such as a live review, it
fails at once and names that submission instead of retrying.

## `rocket draft` warns about a different version than asked

ASC only allows one editable version per platform, and `editableVersion`
returns whatever draft holds that slot before considering creation. So if a
`1.1.0` draft is already sitting in PREPARE_FOR_SUBMISSION, `rocket draft App
1.2.0` can't create 1.2.0 — it warns with the existing draft's version
(`⚠ IOS: editable draft is 1.1.0 (PREPARE_FOR_SUBMISSION), not 1.2.0`)
instead of claiming "draft ready". Fix the version string on the existing
draft in ASC (or release/delete it) — then re-run. The QA preflight catches
the same case before submit.

## Export compliance rejection at submit

`reviewSubmissions` errors if the attached build hasn't answered export
compliance. Answer it in the binary (`ITSAppUsesNonExemptEncryption` in the
Info.plist) so every upload is pre-answered — the API flow has no prompt.

See also: [README](../README.md) · [building & signing](building-signing.md) ·
[screenshots](screenshots.md) · [gamecenter](gamecenter.md) · [QA](qa.md)
