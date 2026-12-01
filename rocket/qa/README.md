# QA Harness

A reusable, zero-dependency interactive QA checklist server for release
waves. One Node file (`qa.mjs`), no npm install, no build step.

```sh
rocket qa                       # serve the newest round on port 4400 (this Mac)
rocket qa serve --lan           # also on the LAN, for a phone (see docs/qa.md#access)
rocket qa summary               # per-app counts + fail/needs-change details
rocket qa rc-status             # per-app release-candidate / submitted state
rocket qa reset --round X       # archive state, start fresh
node test-rc.mjs                # self-test (never touches App Store Connect)
rocket qa author <app>          # optional AI: draft checklist items → <app>.draft.json
```

**Full documentation moved to [../docs/qa.md](../docs/qa.md)** — checklist +
state schemas, the Claude monitoring contract, RC detection, the
green-board → submit gate, the HTTP API, and how to author a new round.

Items can carry a `minBuild` (first TestFlight build with the behavior) and
checklists a `currentBuild` (latest build shipped, kept current by fix agents
via `POST /api/state {app, currentBuild}` / `{id, minBuild}`). Until
`currentBuild` catches up, the item shows greyed as `⏳ awaiting build N` and
drops out of the untested counts; CLIs report a distinct `awaiting-build`
column. RC math is unaffected — every item must still pass. Details in
[../docs/qa.md](../docs/qa.md#minbuild--currentbuild--the-awaiting-build-system).

Tapping **Submit** on an RC app first opens a full-screen review sheet showing
the live ASC draft (What's New, description, keywords, per-device screenshot
strips) via `GET /api/submit-preview` — see
[../docs/qa.md](../docs/qa.md#the-submission-review-sheet-submit-preview).

## The example round

`checklists/example/` is a small made-up round that shows the schema. It is
served only while it is the only round: once you add your own (name them
`YYYY-MM-…`), bare commands use the newest of yours. Copy it to start one. It
stages no release, so it never shows a Submit button. State lands in `state/`,
which is created on first use.
