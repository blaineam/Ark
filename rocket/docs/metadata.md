# Metadata — `appstore-metadata.md`

> Source of truth: `lib/metadata.mjs` (parsing + field map), `rocket.mjs`
> `cmdMeta`/`cmdMetaWith`/`cmdMetaPull`/`cmdInitMeta`, `lib/asc.mjs`
> (the ASC endpoints).

Each app keeps its App Store listing copy in one markdown file:

- **Location:** `<app dir>/appstore-metadata.md`. Translations live beside it as
  `appstore-metadata.<locale>.md` — see [localization.md](localization.md). If it's not there, `meta`
  also checks `<Apps root>/<app name>/appstore-metadata.md` (for apps whose
  `.xcodeproj` is nested a level down).
- **Lifecycle:** seed it once with `rocket meta-pull <app>`, edit + commit,
  push with `rocket meta <app>` whenever the listing should change.

## File format

A plain markdown file of `## <field>` sections. Parsing rules
(`parseMetadata`):

- A section header must be exactly `## key` on its own line — lowercase
  letters, digits, and underscores (matching is case-insensitive; keys are
  lowercased).
- Everything between one header and the next is the value, trimmed.
- Unrecognised sections are silently ignored — comments, scratch notes, and
  HTML comments are safe to keep in the file.

## Every field `meta` reads (and where it lands in ASC)

| Section | ASC target | ASC attribute | Max chars |
|---|---|---|---|
| `name` | appInfoLocalization (app-level) | `name` | 30 |
| `subtitle` | appInfoLocalization | `subtitle` | 30 |
| `privacy_policy_url` | appInfoLocalization | `privacyPolicyUrl` | 255 |
| `description` | appStoreVersionLocalization (per draft) | `description` | 4000 |
| `keywords` | appStoreVersionLocalization | `keywords` | 100 |
| `promotional_text` | appStoreVersionLocalization | `promotionalText` | 170 |
| `whats_new` | appStoreVersionLocalization | `whatsNew` | 4000 |
| `marketing_url` | appStoreVersionLocalization | `marketingUrl` | 255 |
| `support_url` | appStoreVersionLocalization | `supportUrl` | 255 |
| `review_notes` | appStoreReviewDetail (per draft) | `notes` | 4000 |
| `review_first_name` | appStoreReviewDetail | `contactFirstName` | 50 |
| `review_last_name` | appStoreReviewDetail | `contactLastName` | 50 |
| `review_phone` | appStoreReviewDetail | `contactPhone` | 50 |
| `review_email` | appStoreReviewDetail | `contactEmail` | 100 |
| `demo_account_name` | appStoreReviewDetail | `demoAccountName` | 100 |
| `demo_account_password` | appStoreReviewDetail | `demoAccountPassword` | 100 |

Length limits are enforced **client-side with truncation**: a field over its
max prints a `⚠ <field> is N chars, ASC max M — truncating` warning and the
truncated value is what gets pushed. Trim it in the file, don't rely on the
chop.

**Keep the App Review phone and email out of the file** when the repo is
public. Leave `review_phone` and `review_email` out and put them in
`~/.rocket/config.json` instead (or in `ROCKET_REVIEW_PHONE` and
`ROCKET_REVIEW_EMAIL`, for CI secrets):

```json
{ "reviewContact": { "phone": "+10000000000", "email": "you@example.com" } }
```

A value in the file still wins. With none anywhere, `rocket meta` leaves the
field alone, so App Store Connect keeps the contact it already has.

**HTML comments in `review_notes` are stripped** before the push, so you can
explain the section to the next person without the note reaching App Review.
A comment on lines of its own is removed along with its line break, an inline
one is cut in place, and an unclosed `<!--` is left as written. A section
that holds only a comment is skipped, so it doesn't blank the notes in ASC.
Every other field is pushed as written, comments included.

### Per-platform overrides

A universal app can give one platform its own copy with a suffixed section:
`## description_ios`, `## review_notes_macos`, and so on. The suffixes are
`_ios`, `_macos`, `_tvos` and `_visionos`. `rocket meta` pushes each
platform's override to that platform's version in place of the base field,
and says so (`IOS: using description_ios, review_notes_ios`). Platforms
without an override get the base field. An override without a base field
applies to its platform only; the others get nothing for that field.

Only per-version fields (description, keywords, what's new, URLs, review
details) can vary by platform. Name, subtitle and privacy URL are app-level,
so `subtitle_ios` is ignored with a warning. Overrides follow the same rules
as their base: length limits, comment stripping for `review_notes_*`, and
review sections skipped in translated files.

Blip is the example: its base `description` is the Mac menu-bar copy, and
`description_ios` / `review_notes_ios` hold the iPhone and iPad text. Before
overrides existed, `rocket meta` pushed the Mac description to the iOS version.

`rocket meta-pull` rewrites the file from one platform's live listing, so it
carries review sections and platform overrides over from the old file as
written, alongside the policy sections.

## What `rocket meta <app>` actually does

1. Parses the file; splits fields into the three target maps above.
2. Resolves the app in ASC by bundle id.
3. **App-info fields** (name / subtitle / privacy URL): PATCHed once, to the
   app's *editable* appInfo localization, exact-locale (en-US unless
   `--locale`). If there's no editable appInfo the fields are skipped with a
   warning — Rocket never patches the live record or a fallback locale. With
   `--locale`, a localization the listing doesn't have yet is **created**
   (which requires `name` in that locale's file).
4. **Version + review fields**: pushed to the editable draft of **every
   platform** the app ships (IOS → MAC_OS → TV_OS, detected by "has at least
   one appStoreVersion"). Per platform:
   - No editable draft → `⚠ <plat>: no editable version (pass
     --create-version <x>) — skipped`. With `--create-version 1.2.0` the
     draft is created first (this is how `rocket release` wires it).
   - Version fields PATCH the draft's localization. **First-release quirk:**
     ASC 409s the whole PATCH if it contains `whatsNew` on a version with no
     prior release — Rocket catches that, drops `whatsNew`, warns, and pushes
     the rest.
   - Review fields upsert the draft's `appStoreReviewDetail` (PATCH if one
     exists, POST otherwise).
5. **Demo account autopilot:** if `demo_account_name` is present,
   `demoAccountRequired: true` is set for you — ASC ignores the credentials
   otherwise.

`--dry-run` does all the reads and prints exactly which fields would change
on which platform, but never PATCHes.

```sh
rocket meta MyGame --dry-run            # show the plan
rocket meta MyGame                      # push to the existing drafts
rocket meta MyGame --create-version 1.1.0   # create drafts where missing, then push
rocket meta MyGame --platform MAC_OS    # one platform only
```

With an [AI provider configured](ai.md) (optional, off by default),
`rocket meta <app> --draft-whatsnew` drafts the `whats_new` section from the
app's newest CHANGELOG entries and shows a diff; `--write` updates the
markdown file only — pushing to ASC stays this manual `rocket meta` flow.

## `rocket meta-pull <app>` — seeding from the live listing

Pulls the **current** ASC state into the file so the markdown reflects
reality before you ever push:

- App-level: `name`, `subtitle`, `privacy_policy_url` from the (preferably
  editable) appInfo localization.
- Version-level: `description`, `keywords`, `promotional_text`, `whats_new`,
  `marketing_url`, `support_url` from the first **editable** draft on any
  platform — or, for fully released apps, from the latest version of whatever
  platform has one.
- Empty/missing fields are omitted; the file is written in canonical field
  order with a header comment.

Things to know:

- It **overwrites** `appstore-metadata.md` without asking. Commit first.
- It pulls **one exact locale** (en-US unless `--locale`) and never pulls review-detail fields
  (`review_*`, `demo_account_*`) — add those by hand (start from
  `rocket init-meta`'s template if you want the section stubs).
- `rocket meta-pull --all` (or no app name) loops every registered app,
  warning-and-continuing on failures (e.g. apps not in ASC yet).

## `rocket init-meta <app>`

Writes the blank template (with the per-field limit hints and the review
sections) to `<app dir>/appstore-metadata.md`. Refuses to overwrite an
existing file.

## Example

```md
# MyGame — App Store metadata

<!-- Pulled from App Store Connect. Edit, then: rocket meta MyGame -->

## name
MyGame

## subtitle
A calm daily puzzle

## keywords
puzzle,daily,tiles,zen,matching,logic

## whats_new
New level pack, iPad landscape support, and smoother animations.

## review_notes
No account needed. The tutorial can be skipped from the first screen.
All game modes are reachable from Home → Play.
```

See also: [screenshots](screenshots.md) · [building & signing](building-signing.md) ·
[QA & submit](qa.md) · [troubleshooting](troubleshooting.md)

## Promotional text on the live listing — `rocket promo`

`promotional_text` is the one version-level field Apple lets you change on a **live** version
without a new build or review. `meta` deliberately never writes to a non-editable version
(ASC half-accepts other writes on a queued version), so the live-promo push has its own
command:

```sh
rocket promo Haven                       # en-US, dry run: shows live → file diff per platform
rocket promo Haven --locale all --apply  # every locale that has a metadata file, written
```

It targets every platform's `READY_FOR_SALE` version, compares each localization's current
text with the file, and PATCHes only what differs (≤170 chars enforced). The store page picks
the change up within a few hours.
