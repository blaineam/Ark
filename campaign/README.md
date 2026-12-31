# 📣 Campaign

A release's social posts, made from its changelog and its real screens: short clips with
[Monkr](https://github.com/blaineam/Monkr) device frames, words on the beat, and a
[Tom](https://github.com/blaineam/Tom) tune of their own. Every post waits for a yes, and
for the store to really have the version it talks about.

```sh
node campaign.mjs changes --changelog CHANGELOG.md --tag v1.4.0     # does this release deserve posts?
node campaign.mjs check campaign.json --plan plan.json              # words, frames, platforms
node campaign.mjs make  campaign.json --plan plan.json --shots shots --out out --icon icon.png
node campaign.mjs push  out                                         # to Shoutfetti, where it waits
```

`make` needs Monkr (built, with its Chromium) and Tom beside it (`MONKR_DIR`, `TOM_DIR`), and `ffmpeg`.
It writes the clips, a still for every scene, `campaign.json` and `review.html`, the one page to look at.

## The rules it holds to

- **Only a plain version starts a campaign.** `v1.4.0` does, `v1.4.0-rc.1` never does.
- **A release of fixes gets nothing.** `changes` answers `none`, `small` or `full`.
- **A post names only the platforms it waits for**, so nobody is sent to a store that doesn't have it yet.
- **A Google Play post never speaks of paid versions, limits or prices.**
- **No hype, no counts, no quotes, no reviews**, and links only to pages in the plan.
- **Windows, Linux and Android screens never go in an Apple frame.**
- **Nothing here posts.** `push` hands the campaign over with a token that can edit but not approve. The yes covers
  the exact words, networks and files; change one and it needs a new yes.

## The plan, one per app

Keep it private: it holds what you are about to say. `campaign` reads:

| Key | What |
|---|---|
| `app`, `slug` | the name, and the short name used in files |
| `platforms` | `{ "windows": { "store": "github", "id": "you/app", "files": ["windows"] }, "ios": { "store": "apple", "id": "123456789" } }`, as in Shoutfetti (`apple`, `play`, `microsoft`, `github`, `manual`); `minimum` when a platform counts from another version |
| `platforms.page` | `{ "store": "manual" }`: a post that names `page` also waits until somebody says the web page it links to is up to date |
| `networks`, `links`, `never` | where it posts, what it may link to, and patterns it may never say, each with a reason |
| `cadence` | `{ "posts": 4, "gapHours": 24, "hours": [9], "timeZone": "America/Los_Angeles" }` |
| `look` | `font` (from Google Fonts), `ink`, `text`, `accent`, `glow`, `background` (CSS gradient), `music` (a Tom style) |
| `end` | the last card: `title`, `line`, `small`, `link` |
| `accounts`, `madeForKids`, `youtubeCategory` | which account a network uses when there are several (a name, or `all`), and the two answers YouTube asks for (28, science and technology, unless you say; games are 20) |
| `audience`, `voice` | read by whoever drafts the words |

A campaign lists `clips` (scenes of `look`, `lines`, `shots`) and `posts` (`platforms`, `networks`, `afterDays`, `clip`,
`text`, and `texts` for a network that needs its own words). `*Stars*` colour a line.
A shot in the frame `phone-3d` is Monkr's plain 3D phone (`color`: silver, black, graphite or a hex colour); scenes of it that follow each other are one shot, turning on the beat.
Looks: `phone-wide` (3D only, a phone on its side), `laptop`, `laptop-close`, `window`, `phone`, `phone-whole`, `phones`, `laptop-phone`, `tablet`, `tablet-phone`.
