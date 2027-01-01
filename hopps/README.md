# Hopps 🐰

> Ears up on every store, review and inbox. *You can't manage what you don't measure.*

Hopps is the operational-awareness member of the [Ark](../README.md) suite. It's a dashboard that runs as a
background service on your Mac, reachable from any device on your **Tailscale** tailnet. It shows how every app
in the portfolio is doing, using **only what the stores, your website edge and your social accounts already
report to you**. No analytics SDK ships in any app.

And it closes the loop: support email becomes tickets, the data becomes suggestions, and each one has a
**✨ Fix with Claude** button. Claude Code edits files in a separate git worktree and reports a diff. By default
nothing is built or run: you do that after reading it.
A fix built from other people's words waits for you to read its prompt and tap **Start**, and every change waits
for your **Approve** (auto-ship exists for requests you type yourself, and is off by default). A worktree is not a
sandbox: read [Fix jobs and prompt injection](#fix-jobs-and-prompt-injection) before using it.

## Setup

### What you need

- **Node 22.13 or newer** (Hopps uses the built-in `node:sqlite`). No npm packages to install.
- **A Mac** for the full feature set (Keychain, the background service, Claude jobs, Xcode). Another node can run
  in Docker, which collects and serves the dashboard only.
- **The [`claude` CLI](https://claude.com/claude-code)** for triage, drafts, digests and fix jobs. These send
  emails, reviews, crash text and store numbers to your Claude account.
- **Google Chrome** (or Chromium, Edge or Brave) for PDF reports and the public social pages.
- **[Tailscale](https://tailscale.com)**, if you want to open the dashboard from other devices.

You bring your own accounts. Every source is optional, and one that isn't set up shows on the Health page with what
it needs.

### 1. Get the code and list your apps

```sh
git clone https://github.com/blaineam/ark.git
cd ark
node rocket/rocket.mjs setup      # App Store Connect API key + the folder holding your apps
alias hopps="$PWD/hopps/bin/hopps"   # the commands below assume this
```

Hopps reads Rocket's app registry and App Store Connect key (`~/.rocket/config.json`, used in place). Without Rocket,
or for a project Rocket doesn't ship, add apps to `~/.hopps/config.json` yourself. Each needs a `dir` (its
checkout), and the App Store sources need Rocket's key.

```jsonc
{ "apps": { "MyApp": { "dir": "/path/to/myapp", "bundleId": "com.example.myapp" } } }
```

### 2. Configure

```sh
hopps setup            # guided; every section can be skipped and re-run: hopps setup play
hopps collect all      # first pull (the daemon also does this on its own)
```

Setup first **detects what it can**: search keywords from each app's `appstore-metadata.md`, Play package names from
the Android build files, Microsoft Store IDs from Rocket, and Play, Microsoft and Cloudflare credentials from the
environment variables `PLAY_SERVICE_ACCOUNT_JSON`, `MS_CLIENT_SECRET`, `MS_TENANT_ID`, `MS_CLIENT_ID` and
`CLOUDFLARE_API_TOKEN`. Credentials found that way are saved to your Keychain. The daemon repeats this at startup,
so new apps appear on their own. Then setup asks for the rest:

| Section | What to have ready |
|---|---|
| `claude` | a token from `claude setup-token`, so background jobs can run without a terminal |
| `asc` | your vendor number (Sales & Trends); whether to create Analytics Report requests |
| `play` | a service-account JSON with read, financial-data and review-reply access; the reports bucket |
| `ms` | an Entra app's tenant ID, client ID and secret with Partner Center access |
| `cloudflare` | your zone ID, a token with Zone → Analytics: Read, and your site's domain |
| `mail` | an IMAP login (iCloud needs an app-specific password) and your support domains |
| `social` | public handles only; no API keys |
| `keywords` | search terms to track per app |
| `jobs` | the name that signs drafted replies, and the auto-ship policy (leave it off) |

Secrets go to the macOS Keychain (service `hopps`). Secret prompts show a • per character and confirm the save by
reading it back.

### 3. Run it

```sh
hopps serve            # in the foreground, at http://127.0.0.1:8787/
hopps install          # or: in the background, published on your tailnet
```

`hopps install` writes the LaunchAgent `~/Library/LaunchAgents/dev.ark.hopps.plist` and, if the Tailscale CLI is
there, runs `tailscale serve` so the dashboard is at `https://<mac>.<tailnet>.ts.net/`. It adds that name to
`allowedHosts`, turns `trustTailscaleHeaders` on and, if the list is empty, puts your own Tailscale login in
`allowedLogins`. `--no-tailscale` skips all of that; `--ts-port=N` serves another HTTPS port. The plist records the
paths to Node and to this checkout, so run `hopps install` again after moving either. Any other LaunchAgent that
runs `hopps.mjs serve` is unloaded and its plist deleted, so two daemons never run side by side. `hopps uninstall`
removes the agent and turns `tailscale serve` off on port 443; your data stays.

Read [Safety model](#safety-model) and [Fix jobs and prompt injection](#fix-jobs-and-prompt-injection) before
connecting a mailbox or starting a fix.

### Settings

`~/.hopps/config.json` (mode 0600) holds settings, never secrets. `lib/config.mjs` documents every key and its
default. The ones you are most likely to set by hand:

| Key | What it does |
|---|---|
| `owner.name` | signs drafted replies; unset means unsigned |
| `cloudflare.domain` | your site's apex, e.g. `example.com` (env `HOPPS_SITE_DOMAIN`). Used for app page links, icons of apps that aren't on a store, and `<app>.example.com` subdomains. Unset: app pages are matched by path on any host in the zone |
| `cloudflare.appsPathPrefix` | where app pages live (default `/apps/`); per app, `sitePath` and `siteHosts` |
| `projects` | other repos Claude may work in from the dashboard, e.g. `{ "example.com": "~/sites/example" }` |
| `imap.host`, `imap.port`, `imap.supportDomains`, `imap.authservIds` | mail; see [Mail that acts](#mail-that-acts) |
| `aliasSources` | folders of `.swift` files whose `name: "…"` entries become app aliases (`MyApp Helper` → MyApp) |
| `qa.paused`, `qa.foreignTargets`, `qa.vendoredDirs` | hold automatic QA runs; coverage targets and folder names that are dependencies rather than your code |
| `qa.github`, `qa.githubJobs` | `false` stops reading test runs from GitHub; `{ "MyApp": { "job name": "suite" } }` files a job's result under a suite |
| `qa.githubWorkflows` | `{ "MyApp": ["apple.yml"] }` names workflow files that are test runs whatever they are called, on any branch |
| `security.audit` | your private audit file for the Security page: `{ "repo": "you/private-repo", "path": "audit.json", "ref": "main" }` or `{ "file": "~/audit.json" }`; set it with `hopps security audit` |
| `jobs.autoDigest` | `false` turns off the weekly AI digest |
| `ntfy`, `push.subject`, `mesh` | notifications and multiple nodes, below |

### What leaves your machine

Besides the store, Microsoft, Google and Cloudflare APIs you configure, your mail server, the push services and
Claude, Hopps calls: Apple's public iTunes lookup, search and chart feeds; `play.google.com` listing pages;
[AppGoblin](https://appgoblin.info) for chart history (it is sent your apps' public App Store IDs, with no setup
needed); `open.er-api.com` for exchange rates; and, for the handles you set, YouTube, Instagram, Product Hunt and
`api.fxtwitter.com`. Reading public pages that way may not suit every site's terms: leave a handle unset to skip it.

## What it measures

| Area | Source | What you get |
|---|---|---|
| Chart history | AppGoblin (public) | about 90 days of past category chart positions, kept from then on |
| Ratings & listing | iTunes Lookup (public) | star average + count per storefront, current-version rating, live version, price, genre |
| Placement | iTunes RSS charts + Search (public) | position in your category's top 200 (free/paid, iOS/Mac) per storefront; search rank for your keywords |
| App Store Connect | ASC API (Rocket's key) | versions/review state per platform; customer reviews + replies; **Sales & Trends** downloads, updates, re-downloads, IAP, proceeds (≈USD) by **device type**, country, version |
| ASC Analytics Reports | ASC API (ONGOING request) | impressions, product-page views, store downloads, sessions, active devices, installs/deletions, crashes (with the all-crashes *Expanded* count), the **opt-in share** of downloaders, purchases and paying users, subscription states and events, by device, **OS version**, territory, **source type** (search, browse, web referrer, app referrer) |
| App Store subscriptions | ASC Sales & Trends SUBSCRIPTION + SUBSCRIPTION_EVENT (daily, ~6 months back) | paid / trial / billing-retry / grace subscriptions and proceeds per renewal by plan, country, device → **MRR, ARR and a 12-month forecast** on the Income page; trial starts, conversions, renewals, cancellations |
| Google Play | Play Developer API + Reporting API + reports bucket | reviews + replies, crash/ANR rate (vitals), installs/uninstalls/active devices by **device model**, Android version, country; daily + total rating |
| Crashes | Play Developer Reporting API (errorIssues + errorReports) · ASC diagnostic signatures + TestFlight crash feedback | every Play crash and ANR of the last 28 days with users, events, versions and 1–3 full sample stacks (device, Android, app version); App Store hangs, slow launches and disk writes per build with the heaviest call stack; TestFlight crash logs grouped by signature |
| App Store crashes | Xcode Organizer's on-disk cache (`~/Library/Developer/Xcode/Products/<bundle>[ (macOS)]/Crashes/Points/*.xccrashpoint`), hourly, Mac only | App Store **production** crash points (Apple's API rejects `diagnosticType=CRASHES`): Organizer's signature, symbolicated sample logs (masked, trimmed), versions, OS versions, devices, 365-day events and devices, App Store vs TestFlight share. Hopps **sweeps Organizer itself** (`open -g xcode://organizer/crashes/view?…` per app and platform — no permissions needed) every night once the Mac is idle, right after Apple's crash counts show something new for an app, and on demand (🔄 Sweep now, `hopps organizer-sweep`); the Crashes page shows each app's cache age and the last sweep — `docs/ORGANIZER-SWEEP.md` |
| Microsoft Store | Partner Center analytics | acquisitions by **device type** / OS / market, ratings, reviews + replies, failure hits |
| Website | Cloudflare GraphQL (edge logs) | site page views/uniques/countries; per-app-page views by **referrer**, device type, country, next to ASC web-referrer page views |
| Social | **public profile pages — no API keys** (plain fetch for YouTube, headless Chrome for Instagram + Product Hunt, the FxTwitter public mirror for X) | per-video views, followers/posts over time, every Product Hunt launch's votes/comments/daily-weekly-monthly rank, attributed to apps by name |
| Security | GitHub, through the `gh` CLI's own sign-in, every 3 hours, one read at a time (after a "slow down" only the gaps, minutes later) · an audit file you keep in a private place | per app: open library, code-scan and leaked-key alerts, when each scan last finished, and what your own code audits found, as red / yellow / unknown / green |
| Support | **read-only** IMAP (Inbox + Archive; iCloud by default) | "Send Feedback" mail with the subject `<App> — <Bug Report\|Feature Request\|Question>`, replies (threaded onto the ticket), and mail to per-app aliases on your domain → tickets, with app version, OS, device and language when the mail's footer lists them |

## Time ranges, history and reports

- **👥 Users**: active devices per store with the day they're from, Apple's **opted-in share** (App Opt In report,
  or estimated from opted-in installs ÷ downloads) and an ≈ all-users estimate, downloads, installs vs deletions,
  sessions per device-day, subscribers and paying users — App Store analytics only ever describe people who
  opted in; downloads, purchases, subscriptions and everything on Google Play count everyone.
- **📈 Sales loop** (`lib/growth.mjs`, off until `hopps growth on`): where the most buyers are lost, one change at
  a time. It reads two steps from what the stores already report, *seen → downloaded* and *downloaded → paid*,
  ranks apps by money lost, and says when an app has too few visitors for any test. A test's length is fixed
  before it starts (whole weeks, 2 to 13). A before/after result is corrected by the apps nobody touched in the
  same weeks; without any, it asks for twice the evidence. Only clear harm, or three 1–2★ reviews, ends one
  early. **No proof means the original comes back.** Prices, plans, free limits, discounts and ads are refused as
  tests, new pictures and text wait for your *I've seen it*, and a price change voids a running test. Hopps
  changes nothing itself: `hopps growth work` lists what the release pipeline should build, show, read or put
  back. The weekly report in `Hopps Reports/Growth/` holds sales figures, so keep it private.
- **🛡 Security** (`lib/posture.mjs`): is each app safe, and when was that last checked. Red = a serious problem is
  open in a version that is out; yellow = something smaller; green = every check ran in time and nothing that matters
  is open. **A check that never ran, is switched off or is too old is unknown, never green** (libraries count for
  2 days, the code scan for 10, the rest for 100). Hopps only reads: it changes no alert and no repository, and keeps
  the kind of a leaked key, never the key. A new leaked key sends a notification; other alerts only show on the page.
- **💵 Income**: MRR and ARR from today's App Store subscriptions, a month-by-month forecast of developer proceeds
  from today's subscribers (renewals on their anniversaries, trial conversions, billing-retry recovery, churn
  from observed renewal and conversion rates shrunk towards conservative priors), per app and per plan, with the
  observed event counts behind every rate. Nothing is assumed about subscribers who haven't arrived yet.
- **Every view has a range picker**: last 7 / 30 / 90 days, 6 or 12 months, this or last month, this or last
  quarter, year to date, last year, all time, each compared with its previous period.
- **Hopps keeps its own copy of every metric.** Providers expire detail fast (Cloudflare's per-page data is
  only queryable for days, Play reviews for a week, Apple's daily sales for a year). Hopps polls inside those
  windows and keeps every day in `~/.hopps/hopps.db` indefinitely, with a **nightly backup** (`VACUUM INTO`,
  last 30 kept) in `~/.hopps/backups/`, or wherever `backups.dir` points.
- **QA**: Soren's latest result per app (suites, running now, history, failing output), from `~/.soren`. For apps with a
  `soren.config.mjs`, the daemon on a worker also **queues QA runs on its own** when a release is getting ready or the
  toolchain changes. That loads the config and runs your repo's local test suites. `qa.paused: true` stops it.
  Test runs that GitHub did for an app's own repository are read through `gh`: each card shows them as they go (waiting for
  a Mac, running, passed, failed), and a finished run counts like one done here, suite by suite when it uploads Soren's
  results, job by job when it doesn't. A card is green only when everything passed on the version tested last. A result
  from before the code changed, red or green, is shown as an older one that waits for its next run, and raises no alarm. A run that was stopped counts for the jobs it had finished. `qa.github: false` turns this off.
- **Did this build's code pass?** Once `soren build MyApp 1.2 34 --commit <sha>` has noted which commit a build was made from,
  the app's card is judged by that build: the one with the store, or the newest. Every suite in the app's
  `release.requireGreen` needs a stored pass on the same app code (only tests, notes, pictures or build setup may differ),
  wherever it ran. The card names each suite that has none. Runs made outside Soren come in with `soren add`, from their logs.
- **Globe**: where installs, site visits and traffic, proceeds, updates and ratings come from, per country, on a
  spinnable world (no libraries; Natural Earth outlines). Social has no geography, so it isn't on it.
- **PDF reports**: 📄 on any view (or `hopps report lm`) prints a multi-page report. It covers headlines with
  deltas, daily charts, a per-app table, device/country/store mix, reviews, support and fixes shipped, releases,
  social, and what to do next. Headless Chrome renders it with no new dependencies. **Monthly and quarterly
  reports save themselves** to `~/Documents/Hopps Reports/<year>/` on the 2nd of each month/quarter and catch up
  after downtime.

### The audit file

What GitHub can't see (the build setup, what leaves the device, a read of the code) comes from a JSON file that you or
an agent write after an audit. **It lists weaknesses that aren't fixed yet: keep it in a private repo**, never beside
public code. Hopps reads it again every 15 minutes, and keeps the last good copy when it can't be read.

```jsonc
{ "owner": "you", "audit": { "last": "2031-05-01", "next": "2031-08-01" },
  "apps": [{ "id": "myapp", "name": "MyApp", "group": "app",       // or "behind": a service or library
    "repos": ["myapp"], "aliases": ["My App"],
    "worst": ["myapp-01", "One plain sentence for the card."],
    "checks": { "privacy": { "r": "ok", "at": "2031-05-01T10:00Z", "note": "" } } }],   // secrets build audit privacy; r: ok found none na
  "findings": [{ "id": "myapp-01", "apps": ["myapp"], "title": "What can happen, in plain words.",
    "severity": "high",             // critical high medium low info
    "state": "handed over",         // new, handed over, being fixed, fix written, in the next release, waits on you, accepted, fixed
    "note": "", "before": false,    // true: only matters if the next release goes out without the fix
    "packages": ["left-pad"],       // library alerts this finding already covers
    "covers": "privacy",            // the check this finding belongs to
    "short": "A few words for the list", "waits": "The next build",
    "ships": [{ "app": "myapp", "version": "2.0", "build": "20", "platform": "IOS", "tested": true }] }] }
```

**Where a fix stands.** Each finding shows one of five stages: *not in the app yet* (a fix that is only written counts here),
*applied* (in the app's code or final build), *tested* (that build's full tests passed), *waiting for review* and *released*.
Write the version that carries the fix into `ships` once. From then on Hopps reads the rest from the stores: with the store,
it stops alarming; out, it is released; turned down or pulled, it is open again. Only the named build or a later one counts.
`platform` is `IOS`, `MAC_OS`, `TV_OS`, `VISION_OS`, `ANDROID`, `WINDOWS` or `GITHUB` (a release tag); the version furthest
behind decides. An entry without a version says the fix is in that app's code; `state` `applied` or `tested` says it for all.
Two lists on top of the page count what isn't fixed yet and what is fixed but hasn't been through its tests.

A `fixed` finding also takes `fixedAt` and `proof` (where it was fixed, in one sentence).

## What it does about it

- **Suggestions.** Hourly rule checks: unanswered critical reviews, current version trailing its lifetime rating,
  1–2★ clusters, ±30% week-over-week downloads, weak page-view → download conversion, Play vitals over the
  bad-behavior line, entering a category top 200, stale releases, support email waiting > 3 days, and site
  traffic the App Store can't attribute (→ add campaign tokens). Plus a weekly **AI digest**, where Claude reads an
  aggregate snapshot and proposes 3–8 grounded actions.
- **One-tap actions.** *Fix with Claude* (tickets, suggestions, roadmap cards, or free text on any app page) ·
  *Write reply* (your own words, no Claude) or *Draft reply* (Claude's, to edit) for store reviews → *Post* · *Add to plan* · reply drafts for support email (open in Mail).
- **🚀 Release.** On any app page. It works in two steps:
  1. **Plan (read-only).** Hopps reads App Store Connect (live and in-review versions per platform, the newest
     build number), the commits and Hopps fixes since the live version, and has Claude draft the "What's New"
     notes in that app's own style. You see the version, build, notes and any blockers, all editable.
  2. **Release (after your confirm).** In an isolated worktree it writes the notes and changelog, bumps the
     version (the app's `Scripts/bump-version.sh`, else `project.yml` or only the app's own values in the pbxproj), runs Levi for
     the Big 8, commits and pushes. Then Rocket, pointed at the worktree through a throwaway
     `ROCKET_CONFIG_DIR`, runs **draft → meta → build → wait for that exact build to be VALID → submit
     `--build <n>`**.

  Apple platforms only. An interrupted release is never replayed automatically.
- **Store campaigns.** Tag the store links on your website per page with `pt/ct` (App Store), `referrer=utm_…` (Play)
  or `cid` (Microsoft). Hopps reads the results back from ASC's Detailed engagement/download reports and
  Play's store-performance files (listing visitors and installs by campaign, traffic source, search term, country).
- **App Review monitor.** Every 15 minutes Hopps reads each app's review submissions from App Store Connect
  (and the Microsoft Store's pending certification). It records **waiting → in review → result** with times
  (live timers plus median wait and review time per store and platform) and notifies (Mac + iPhone, see
  [Notifications](#notifications-mac--iphone)) on in review, approved, live and rejected — on the App Store
  (iOS, macOS, tvOS, visionOS), the Microsoft Store (certification passed, then published) and Google Play
  (live). One alert per real transition: a cycle remembers the state it last alerted about, and an approval
  reported by both the API poll and Apple's email alerts once.
  - **When a rejection comes in**, Hopps raises an alert and captures the reason. Microsoft's certification
    report carries it. Apple's API doesn't expose the Resolution Center message, and Apple's "There's an issue" email
    doesn't include it either (it does carry the Submission ID, which Hopps uses), so you paste the reason on
    the card.
  - **App Store Connect's emails** are read from Inbox, Archive and Deleted Messages (`imap.appleMailboxes`; add
    Junk if yours land there). They give exact status-change times and upload-processing errors (ITMS codes, with a
    ✨ Fix button). They and App Review mail count only with exactly one From address and a DMARC pass from your own
    mail server ([Mail that acts](#mail-that-acts)).
  - **Claude then classifies the reason** (metadata / code / reply / business) with no tools, drafts a plan and a
    Resolution Center reply, and suggests a fix on the rejection's suggestion card. With `review.autoFix: true`
    (off by default) the fix job is also created, waiting for your **Start**. Nothing runs, ships or resubmits on
    its own.
  - **🔁 Resubmit** (your tap) pushes the metadata to the rejected version with Rocket and sends the same build
    back. Code fixes go out through 🚀 Release.
- **💥 Crashes.** One row per store issue (Play), diagnostic signature, TestFlight crash signature or Xcode
  Organizer crash point (`asc-org:<bundle>:<pointId>`), deduped by the store's id, with the stack (your own frames
  highlighted), versions, devices and a link to the console.
  - **App Store production crashes** come from Xcode Organizer's cache on the Mac (collector `asc-organizer`,
    hourly; `crashes.organizerDir` to move it, `crashes.organizerBundles` maps a bundle id Rocket doesn't know).
    A point last seen before the live App Store version shipped, only in older versions, is filed as **fixed —
    resolved (older version)**, so it isn't triaged or auto-fixed; it regresses if it shows up in the live version
    or later after its release.
  - **Fix with Claude** runs a crash-specific fix job: find the root cause from the stack, add a test that matches it
    and fix it. Only with `jobs.execution: "host"` ([unsafe](#fix-jobs-and-prompt-injection)) does the job
    reproduce the failure and run the app's Soren suites (not fleet/e2e/device). Hopps commits it with `[ci skip]` — it rides the next release. **Hand off to Claude
    desktop** opens it as an interactive session instead; **Ignore** puts it away.
  - **Lifecycle:** new → fixing → fixed (the job shipped, or a commit on the default branch names the crash's
    exception or top in-app frame) → **regressed** when it shows up again in a build that has the fix. Outside TestFlight that means a release submitted after
    the fix is live (until then it reads **fixed · awaiting release**), in a version newer than every version
    seen before the fix.
  - **Drafted fixes for simple crashes** (`jobs.autoFixCrashes`, **off by default**, at most
    `autoFixCrashesPerDay` = 3). A cheap no-tools Claude pass (`jobs.crashTriageModel`, default haiku; at most
    `crashTriagePerDay` = 30) classifies each new crash. *Simple* = the top frame is the app's own code, the cause is
    deterministic, and a clear local fix exists, with ≥ 75% confidence, seen in the last 14 days, stack not
    obfuscated. With the setting on, those get a fix job **drafted**: it waits for you to read its prompt and tap
    Start. A stranger can write crash text and TestFlight comments, so that verdict never starts or ships anything.
  - **Crashes for a scheduled session** (`jobs.unattendedCrashFixes`, **off by default**). `hopps crashes` prints the
    open crashes for a session of yours that fixes them with nobody there. It never prints the report. It prints facts
    rebuilt from it: counts, dates, versions, a failure name from a fixed list, and places (file, line, names) that
    exist in the app's own code. Each crash says who it is for: `fix`, `owner` (purchases, sign-in, encryption, saved
    data, or two fixes that didn't work) or `wait` (no readable place in your code). `hopps crashes try <ref>` counts an
    attempt. Name the exception or the top frame in the commit message and Hopps links the fix.
- **Plan.** A small kanban (Ideas → Up next → In progress → Shipped) fed by you, tickets and suggestions.

## Ad-hoc installs (📲 Ad hoc)

For apps that never go through the App Store or TestFlight (and devices without Developer Mode), Hopps signs
Ad Hoc builds for your own iPhones and iPads and serves them over the air on your tailnet.

```jsonc
// ~/.hopps/config.json on the Mac — just your team; apps are added from the page
"adhoc": { "teamId": "ABCDE12345" }
```

- **Choose apps** under **Add an app**: any Rocket app (its shared scheme is guessed, editable). Another Xcode
  project/workspace goes in `adhoc.apps` in `config.json` on the Mac. **Which project gets built comes only from
  those two local files**, never from the browser or a mesh peer, because building runs a project's scripts. Each card has **Remove** and **Bundle ID**, an override for when the project's
  own ID belongs to another team (Apple answers 409 "not available"); the archive is then built with that
  `PRODUCT_BUNDLE_IDENTIFIER`, so it installs as a separate app. The list is replicated across the mesh;
  `adhoc.apps` in config still works and can't be removed from the page.

- **Register a device:** open Hopps → Ad hoc on it, tap **Register this device**, install the profile from
  Settings. iOS posts the device's UDID back (Apple's *Profile Service* flow) and the profile removes itself. The
  device waits in Pending until you **Approve** it. Devices already registered for development show as *not
  allowed*; **Allow** puts them on the list.
- **Allow / remove** registers the UDID with your developer account (via Rocket's App Store Connect key) if it
  isn't already, updates Hopps' allow-list (replicated across the mesh), and rebuilds every app.
- **Package macros and plugins:** Xcode's trust checks stay on. If your build needs them skipped, set
  `adhoc.skipPackageValidation: true` (or `skipPackageValidation` on one `adhoc.apps` entry), or approve them once in
  Xcode.
- **Builds** (`adhoc-build` jobs, on the Mac): archive (reused while the checkout hasn't changed, so a device
  change is only a re-sign), one `Hopps Ad Hoc <bundle id>` profile per bundle with exactly the allowed devices,
  export with your Apple Distribution certificate, publish the `.ipa`. **Rebuild** picks up new code;
  **Clean build** re-archives regardless.
- **Install:** the **Install** button is an `itms-services://` link to Hopps' manifest. Tailscale must be on.
  A NAS node mirrors the latest `.ipa` from the Mac (checksum-verified), so installs keep working while the Mac
  sleeps.
- **Apple's limits:** 100 devices per class each membership year; removing one doesn't free its slot until
  renewal. Copies already installed keep launching until their profile expires (about a year after the build).

## Notifications (Mac + iPhone)

Every alert — review status, approvals and going live, rejections, new crashes, a fix ready to approve, QA going
red, ad-hoc builds and devices — goes to the Mac's Notification Center **and** by standard Web Push to
every device enabled in **Settings › Notifications**. Tapping one opens the matching Hopps page.

**On the iPhone (iOS 16.4 or later):**

1. Open your dashboard's HTTPS address (e.g. `https://my-mac.example-tailnet.ts.net`) in **Safari**.
2. Tap **Share** › **Add to Home Screen** › **Add**.
3. Open **Hopps from the Home Screen** (push only works in the Home Screen app, not in a Safari tab).
4. Tap **🔔 Settings** (under **More** on a phone) › **Enable notifications on this device** › **Allow**.
   A test notification arrives within a few seconds.

With more than one node, pick one dashboard per device. In Settings › Notifications you choose which types to send
(they apply to the Mac and every device), send a test, and remove devices. iOS turns off a Home Screen app's
notifications if you delete it from the Home Screen — add it again and re-enable. Push services require a contact
for the sender: Hopps uses `push.subject` if set, else your dashboard's address.

How it works: RFC 8030/8291/8292 Web Push built on `node:crypto` (no dependencies) — VAPID ES256 JWTs and
`aes128gcm` payload encryption (`lib/webpush.mjs`, tested against RFC 8291's vector). The VAPID key pair is a Hopps
secret `vapid-keys` (Keychain on a Mac, `secrets.json` elsewhere; a node without it fetches it from a peer over
the mesh). Subscriptions (`push_subs`) and sent alerts (`notifications`, the dedupe log) replicate across the mesh,
and only the leader sends, so either node can reach every device and nothing arrives twice. A subscription the
push service reports gone (404/410) is retired. Subscriptions are accepted only for Apple, Mozilla, Google and
Windows push endpoints.

### iPhone in Lockdown Mode: the ntfy app

Optional. Lockdown Mode silently drops Web Push (Apple accepts every send, nothing shows), but native-app
notifications still work. So Hopps can also publish every alert to **your own [ntfy](https://ntfy.sh) server**, and
the official ntfy iOS app shows it. Same per-type switches and dedupe as above; only the mesh leader publishes; a
failing ntfy server never holds up Web Push or the Mac banner (or the other way round).

Priority: rejections, crashes and QA failures **high** (4); approvals, fixes and tests **default** (3); review status
and ad-hoc builds **low** (2). Tags are emoji (❌ 💥 🧪 ✅ 🔧 👀 📱). Tapping an alert opens the Hopps page.

**Server.** Keep it private: bind it to loopback and publish it on your tailnet only (e.g. `tailscale serve` in front
of it), with `auth-default-access: deny-all`. Hopps expects a write-only publisher and a read-only reader that must
be named `iphone`:

```sh
ntfy user add hopps && ntfy access hopps hopps write-only
ntfy user add iphone && ntfy access iphone hopps read-only
ntfy token add hopps          # the publish token
```

For instant delivery on iOS, ntfy needs `upstream-base-url: https://ntfy.sh`. Your server then sends ntfy.sh a
**poll request** carrying only the message ID and a hash of the topic URL, which wakes the app through Apple's push
service; the app fetches the title and text from your server. ntfy.sh and Apple see that a notification happened
and when, not what it says. Hopps sends no attachments.

**Hopps.** Set `ntfy: { url, topic, clickBase }` in `config.json` (or `HOPPS_NTFY_URL` / `HOPPS_NTFY_TOPIC` /
`HOPPS_NTFY_CLICK_BASE`). `clickBase` is the dashboard a tapped alert opens; it defaults to this node's `ts.net` name
or `publicUrl`. The secrets are `ntfy-token`, and `ntfy-phone-password` / `ntfy-phone-token` if you want Settings to
show the phone login. On a Mac, add each to the Keychain (it prompts for the value):
`security add-generic-password -U -s hopps -a ntfy-token -w`. Elsewhere use `HOPPS_NTFY_TOKEN` and friends, or
`secrets.json`.

**iPhone.** Install **ntfy**, set your server as its **Default server**, add the `iphone` user for it (Hopps ›
**Settings › Notifications › iPhone app (ntfy) › Show phone login**), and subscribe to your topic. Keep Tailscale on
if the server is tailnet-only. Then tap **Send test via ntfy**.

## Safety model

- **Secrets** live only in the macOS Keychain (service `hopps`). `~/.hopps/config.json` (0600) holds ids and
  settings, never secrets. ASC reuses Rocket's key path; nothing is copied.
- **A refused login is never retried.** If the mail server rejects the password (changing an Apple Account password
  revokes its app-specific passwords) the mail collector pauses until the password changes — repeated failures can
  lock the account. Save a new one with `hopps setup mail`, then restart the daemon.
- **Mail is read-only.** `EXAMINE` + `BODY.PEEK` only. Hopps can't mark, move, delete or send mail.
  Non-support mail is never stored.
- **Email, reviews and crash reports are untrusted.** Crash text is masked (emails, tokens, keys) when it's
  stored, tester emails are only kept as hashes, and every prompt puts such text (and anything a model wrote after
  reading it) in an `untrusted-<random>` block that it can't close, with control and invisible characters removed.
  That lowers the chance of prompt injection; it does not prevent it.
- **Nothing that can run code starts without your tap.** Triage, reply drafts, digests and crash triage run on
  their own with no tools, capped per day (`jobs.triagePerDay` 30, `triagePerSenderPerDay` 5,
  `crashTriagePerDay` 30). A fix job from a ticket, crash, suggestion, roadmap card, review or mesh peer is created
  as *awaiting start*: the Fixes page shows its full prompt, and the task text is frozen at that moment.
- **Approve pushes what you reviewed.** Hopps records the base commit, refuses a job that made its own commits,
  moved HEAD or changed git settings that run programs or redirect pushes, makes the commit from the tree it
  scored, and later pushes that commit hash only (replayed once if the branch moved). A diff too big to show in
  full can't be approved. Hopps runs git for fix jobs with hooks and fsmonitor off, so a **pre-push hook (Git LFS
  uses one) doesn't run**.
- **Auto-ship is off** (`jobs.autoShipLowRisk`). On, it applies only to a request you typed yourself on this node,
  and only with `jobs.execution: "host"`: a change nothing has built or tested is never low risk.
  Low risk means: only `.xcstrings`/`.strings`/`.stringsdict`, Android `res/values*/strings.xml`, `i18n/*.json`,
  `appstore-metadata*.md`, `README.md` or a changelog; plain files, nothing hidden or under `docs/`; small; no
  links, addresses or markup added; Claude reported low risk and no failed tests. It is a filter, not a proof.

- **One way round the tap, if you turn it on.** With `jobs.unattendedCrashFixes: true`, a scheduled session outside Hopps can
  read `hopps crashes` and act on it, so a crash report can lead to a code change nobody started by hand. The report's
  words can't get through (`lib/crash-facts.mjs`), but the numbers and the places in your code still come from it: give
  that session your tests and checks as its limit, and keep releases behind them.

### Fix jobs and prompt injection

A fix job's prompt may rest on text a stranger wrote. `jobs.execution` decides whether anything can run during it.
The reasoning and test results are in [docs/FIX-JOB-SANDBOX.md](docs/FIX-JOB-SANDBOX.md).

**`"none"` (default): the agent only edits files.** It gets `Read`, `Edit`, `Write`, `Glob` and `Grep`, limited to
the job's worktree, and no shell, so nothing it writes is executed during the job. A repo with a symlink that leads
outside the worktree is refused. The result is marked **not built or tested**, whatever the agent says about tests,
and is never low risk.

**`"host"` (unsafe, opt-in): a fix job can run any code as your user account. Hopps does not sandbox it.** The
agent also gets build and test runners (`xcodebuild`, `swift build/test`, `gradlew`, `cargo`, `npm test`,
`node --test`, and Soren for crash fixes). They run code from the repo, **including code the job wrote a moment
earlier**. That code is bound by none of the limits above. It can read your files, use your git and SSH credentials,
reach the network, ask the Keychain for items `security` may read (Hopps' own secrets included), see the Claude
token in its environment, change `~/.gitconfig`, install something that outlives the job, or push on its own. The
review, risk score and git checks protect what *Hopps* pushes; they can't protect the machine. If strangers can
reach your tickets or crashes, run such a worker only in a dedicated macOS user or a disposable VM that holds no
signing keys, store credentials or personal data.

Any other value stops the job; there is no fallback to `host`. Running builds in a disposable VM is designed but
not built yet.

In both modes Hopps runs `claude` with `--restricted --safe-mode --strict-mcp-config` (no user, project or local
settings, hooks, plugins, skills, CLAUDE.md or auto-memory loading; no MCP), denies anything not on a short
allowlist, and passes an allowlisted environment (`jobs.envPassthrough` adds names). This needs a current Claude
Code; an older one rejects the flags and the job fails.

**Limits of `"none"`.** The folder limit is enforced by the Claude CLI, not by the operating system. Check that your
version enforces it (a paid model call, with the CLI signed in):

```sh
HOPPS_LIVE_CLAUDE=1 node --test lib/live-containment.test.mjs
```

And **approved code still runs** when you or anything automatic (releases, Hopps' own QA runs) later builds it. Read
the whole prompt before **Start** and the whole diff before **Approve**; discard anything that asks for or does more
than the fix. The mesh token counts as your tap: a peer that is broken into can start or approve jobs on the worker.

### Mail that acts

Anyone can type any From address. App Review mail, App Store Connect mail and GitHub notifications count only when
there is exactly one From address and your mail server's `Authentication-Results` shows `dmarc=pass` for its
domain. `imap.authservIds` lists the servers you trust (default for iCloud: `icloud.com`, `mail.me.com`). List only
a server that always writes its own DMARC verdict above whatever the sender included. With no match the mail is
ignored and the mail log says so. Junk is not read unless you add it.

Support mail needs `imap.supportDomains` (your domains; none by default) for per-app aliases such as
`<app>@yourdomain` and for direct mail naming an app. `owner.name` is how drafted replies are signed.

- **Anyone who is let in is a full admin** (fix jobs, releases, store replies). See *Who gets in* below.
- **Network exposure.** The server binds `127.0.0.1`. `tailscale serve` publishes it over HTTPS to your tailnet
  only. Requests need a Host that matches exactly (localhost, `publicUrl` or `allowedHosts`: the DNS-rebinding
  guard), every write needs an `X-Hopps: 1` JSON request (no cross-site forgery), and GETs that start work are
  refused when another site sends them.
- **Ad-hoc installs** are served only to identified tailnet devices, like the rest of the dashboard. The one
  write that skips the `X-Hopps` check is the device-enrollment callback, which needs a single-use challenge from
  a profile downloaded within the hour, and only queues the device for your approval.
- **The dashboard password** (`hopps password`) is stored as a scrypt hash, sessions are HttpOnly, Secure,
  SameSite=Strict cookies held as SHA-256 hashes for 30 days, and sign-in is limited to 10 attempts per address and
  100 failures in all per 15 minutes.

### Who gets in

Without a password session, only these. A header never counts unless the connection it arrived on may send it.

| Way in | Needs |
|---|---|
| Tailscale identity (`tailscale serve`) | `trustTailscaleHeaders: true` (`hopps install` sets it), the connection from this machine or a trusted proxy, and the login listed in `allowedLogins` (`hopps install` adds yours). `allowAnyTailnetLogin: true` lets in every identity on the tailnet, shared users included. |
| This machine | A loopback connection with a `localhost` / `127.0.0.1` Host and no forwarding headers. On automatically **only** when `publicUrl`, `trustProxy` and `trustedProxies` are all unset; `trustLoopback: true` or `false` decides it outright. Every local user and process counts. |
| Tailnet address behind a proxy | `tailnetSkipsPassword: true` and a `trustedProxies` entry. This is the whole tailnet: `allowedLogins` can't narrow it. |

With `trustTailscaleHeaders` on, any program on this machine can also send the identity header, whatever
`trustLoopback` says.

**Behind a reverse proxy**, set `publicUrl`, and set `trustedProxies` to the address (or small CIDR) Hopps sees the
proxy connect from. Only that address may set `X-Forwarded-For` and `X-Forwarded-Host`. A failed sign-in is logged
with the `socket` address to use. Don't list a whole LAN, or a Docker gateway that other clients also arrive
through. The proxy must send the public name as `Host` (or `X-Forwarded-Host` from a trusted address) and append the
client to `X-Forwarded-For`. A proxy on the same machine that adds no forwarding headers makes every visitor look
local: setting `publicUrl` turns that way in off.

| Setting | Environment | Default |
|---|---|---|
| `trustTailscaleHeaders` | `HOPPS_TRUST_TAILSCALE_HEADERS=1/0` | off |
| `allowedLogins` | `HOPPS_ALLOWED_LOGINS=a,b` | none |
| `allowAnyTailnetLogin` | `HOPPS_ALLOW_ANY_TAILNET_LOGIN=1` | off |
| `allowedHosts` | `HOPPS_ALLOWED_HOSTS=a,b` | none |
| `trustedProxies` | `HOPPS_TRUSTED_PROXIES=ip,cidr` | none |
| `trustLoopback` | `HOPPS_TRUST_LOOPBACK=1/0` | automatic |
| `tailnetSkipsPassword` | `HOPPS_TAILNET_SKIPS_PASSWORD=1` | off |
| `mesh.allowInsecure` (or `insecure` on a peer) | `HOPPS_MESH_ALLOW_INSECURE=1` | off |

## Mesh: more than one Hopps (a Mac and a Docker node)

Several installs share one picture, for redundancy:

- **Leader.** The alive node with the lowest `priority` collects (stores, inbox, insights, scheduled reports), so
  APIs are never hit twice. If the Mac (priority 1) sleeps, an always-on node (priority 2) takes over within about
  4 minutes and hands back when the Mac returns.
- **Replication.** Every minute each node pulls what changed on its peers: metrics, reviews, review cycles,
  tickets, insights, plans, and the "already read" markers. Last writer wins, and merged rows keep their origin
  stamp, so nothing ping-pongs.
- **Jobs** (Claude fixes, releases, resubmits, triage) run only on a *worker*, a node with Xcode and the claude
  CLI. On other nodes those buttons forward to the worker, or say it's offline. Node-local ids are translated to
  mesh-wide ones on the way.
- **Auth.** Nodes present a shared mesh token (`hopps mesh token`, the same value everywhere) as a bearer token.
  It opens only replication (`/api/mesh/*`) and the actions a node forwards to the worker, but those include fix
  jobs and releases: treat it as an admin password. It is sent only over https or to loopback. For plain http on a
  network you trust, use `hopps mesh add <name> <url> --insecure` or `HOPPS_MESH_ALLOW_INSECURE=1`.
- **Peers are not trusted blindly.** A worker takes from a peer no ad-hoc approvals, app definitions or build
  records, only a device waiting for approval. Every node drops unshared `kv` keys, push subscriptions that don't
  point at a real push service, and ad-hoc build records whose file name is a path. A rebuilt worker therefore
  doesn't get its ad-hoc device list back from a peer: restore it from a backup or approve the devices again.
  Other replicated data (reviews, tickets, crashes, review cycles, plans) is accepted as is, so a peer that is
  broken into can still feed the worker false data.

```sh
hopps mesh token                                  # on the Mac: create the shared token
hopps mesh token --set                            # on another Mac: paste the same value
hopps mesh add nas https://hopps.example.com      # each node lists the others
hopps mesh status
```

**Docker** (`docker/`): see the comments at the top of `docker-compose.yml`, which takes your node name, URL, peers,
ntfy server, site domain and time zone from a `.env` file beside it. Set the dashboard password inside the
container (`docker exec -it hopps node hopps/hopps.mjs password`) and give the node its settings in
`/data/config.json`. It is made of the `Dockerfile` (Node 24 + Chromium, builds from the ARK root), `docker-compose.yml`
(node name, priority, public URL, peers as env), and `hopps.env.example` (secrets as `HOPPS_<NAME>`). The image
trusts neither a Tailscale header nor loopback, and compose publishes the port on `127.0.0.1` only, drops all
capabilities and sets `no-new-privileges`. The `.dockerignore` at the ARK root keeps env and key files out of the
image (copy it along if you copy only parts of the tree). **Chromium runs with `--no-sandbox`** in the container,
because Docker's default seccomp profile blocks its sandbox: it renders public social pages beside this node's
secrets, so leave the social handles unset on that node if that matters, or run it with a seccomp profile that
permits the sandbox and clear `HOPPS_CHROME_FLAGS`. Config can
also come from env: `HOPPS_PORT`, `HOPPS_HOST`, `HOPPS_PUBLIC_URL`, `HOPPS_SITE_DOMAIN`, `HOPPS_NODE`, `HOPPS_PRIORITY`,
`HOPPS_PEERS=name=url,…`. Off macOS, secrets come from env or `~/.hopps/secrets.json` (0600), notifications go
to the log, and Chromium runs with `HOPPS_CHROME_FLAGS`.

## Commands

```
hopps setup [section]     hopps status            hopps collect [name|all]
hopps install|uninstall   hopps serve             hopps fix <app> "<what>"
hopps jobs                hopps approve <id>      hopps reject <id>      hopps digest
hopps password            hopps mesh [token|add|remove|status]
hopps custom-report "<name>" [--year=YYYY]
hopps report [range] [--out=file.pdf]
hopps security                   each app's standing (--json)
hopps security audit <owner/repo> <path> [--ref=<branch>] | <file> | off
hopps growth [baseline|rank|report|work|propose|…]   (hopps help)
hopps organizer-sweep [--force] [--only=<bundleId>:<platform>,…]
```

## Files

```
hopps.mjs                 CLI + setup wizard + LaunchAgent/tailscale install
lib/launchd.mjs           LaunchAgent label; finds and removes older agents running the daemon
lib/collectors/*.mjs      one module per source: meta, needs(), collect()
lib/db.mjs                SQLite (~/.hopps/hopps.db): facts time series, reviews, tickets, jobs, insights, plans
lib/metrics.mjs           cross-store metric definitions (downloads = ASC + Play + MS, …)
lib/userbase.mjs          Users page queries (opt-in share, ≈ all users)
lib/subscriptions.mjs     subscription snapshot/event parsing, rates, the income forecast
lib/organizer-sweep.mjs   drives Xcode Organizer so its crash cache refreshes; lib/sweep-schedule.mjs decides when
lib/growth.mjs            the sales loop; lib/growth-stats.mjs has its arithmetic
lib/insights.mjs          rule checks + the AI-digest snapshot
lib/jobs.mjs              triage / fix / reply / digest queue, risk scoring, ship
lib/claude.mjs            sandboxed headless Claude Code
lib/imap.mjs, mime.mjs    read-only IMAP + MIME, zero deps
lib/server.mjs            JSON API + static UI + request guards
lib/ranges.mjs            date-range presets + comparison periods
lib/report.mjs            print-ready report page, PDF writer, monthly/quarterly schedule
lib/browser.mjs           public-page fetch, headless-Chrome render + print-to-PDF
lib/autodetect.mjs        setup auto-fill from Rocket, repos, aliasSources, env
web/                      the dashboard (vanilla JS, light/dark, phone-friendly, add-to-home-screen)
```

Data stays in `~/.hopps/` (`HOPPS_HOME` moves it). Logs: `~/.hopps/hopps.log`. Tests: `npm test` in this folder.
