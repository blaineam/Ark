# Release tags

One rule, the same in every app: **the tag decides who gets a version.**

| Tag | Who gets it | Where |
|---|---|---|
| `v1.2.3` | everyone | the stores, the website, package managers, GitHub's "Latest" |
| `v1.2.3-rc.1` | testers only | TestFlight, Google Play test tracks, a GitHub pre-release |
| `v1.2.3-beta.1` | testers only | the same |
| no tag (a branch, a pull request) | nobody | builds and dry runs |
| anything else, like `v1.2.3-rc1` | refused | the run stops before it builds |

Making the tag is the go-ahead. Nothing after it asks again. A repository with several products gives each its own
prefix (`android-v1.2.3`).

## In a workflow

```yaml
jobs:
  channel:
    runs-on: ubuntu-latest
    outputs:
      release: ${{ steps.c.outputs.release }}        # a release tag of either kind
      production: ${{ steps.c.outputs.production }}  # only a plain tag: gate everything public on this
    steps:
      - id: c
        uses: blaineam/ark/release@<commit>
        with:
          prefix: v          # or "v,android-v"
          version: 1.2.3     # optional: refuse a tag for another version than the project's
```

Other outputs: `channel` (`production`, `testers`, `none`), `testers`, `prerelease`, `latest`, `tag`, `version`
(`1.2.3-rc.1`) and `core` (`1.2.3`).

Two traps the rehearsal has caught:

- **Google Play has one store page for all tracks.** Text and pictures sent with a test build show to everyone, so send
  them with a plain tag only.
- **A pre-release still becomes "Latest"** unless it is marked: pass both `--prerelease` and `--latest=false`.

## Every stage first

A tag releases nothing until `lint`, `build`, `unit`, `qa`, `e2e` and `cross-device` passed in full on that exact commit.
Give the channel action's job `actions: write` and leave its `stages` input on. `.release.json` says which workflow holds
each stage:

```json
"stages": {
  "lint": [{ "workflow": "ci.yml", "jobs": "lint*", "always": true }],
  "qa": [{ "workflow": "qa.yml", "jobs": "qa*" }],
  "cross-device": "Runs on one device at a time."
}
```

A test workflow that can test only what changed takes the input `scope` (`changed` or `full`) and titles its run
`Full run …` when everything ran. Anything else doesn't count, and a missing full run is started at the tag. `always` marks
a workflow that has no partial mode. A sentence in place of a list is printed with every release.

## Versions

Semantic versioning, read from the changelog: under the unreleased heading a fix makes a patch, something new a minor, a
breaking change a major version. The number is never below the one in the project's files.

- `version.mjs next`: which version comes next. `get`, `set 1.4.0`, `notes 1.4.0` and `build` do what they say.
- `release/cut`: the button. It picks the number, writes it, tags it and starts the pipelines at the tag. `kind` is `rc` or
  `release`, `version` overrides the number.
- `release/stamp`: writes the tag's number into the files of a build, without a commit.
- `release/next`: after a plain release main moves on, and the changelog's unreleased part gets its number. The push uses the
  run's own token, so it starts no other run and no release.
- `release/notes`: GitHub's release notes from the changelog. A plain release nobody described stops.

`"together": ["v", "android-v"]` gives several products of one repository the same number.

## Store text and pictures

`release/text` reads the store text named in `.release.json`. Apple's text may name no other platform, and Google Play's
may mention nothing paid when the app is free there (`"playIsFree": true`).

`store-pictures/` holds finished pictures. `store-pictures.mjs approved` is true only when the folder is exactly what was
looked at and approved. Otherwise the stores keep what they have, and an rc never sends any.

## On the Mac

`rocket ship <App>` reads the version tag on the commit that is checked out: an rc goes to TestFlight (and with `--aab` to
Play's closed test), a plain tag to App Review (with `--aab` Play production, with `--zip` the Microsoft Store).
`--dry-run` says where it would go. `rocket submit` by hand follows the same rule: App Review, Play production and the
Microsoft Store need the plain tag, while `--attach-only` and the test tracks don't.

It never touches a version's own release setting or its price. A version marked for a manual release still waits for
someone to release it, and a change from paid to free stays a step of its own.

When an Apple app shares its repository with other products, name its prefix in `.release.json`, in the app's folder or
at the top of the repository: `{ "tagPrefix": "apple-v" }`.

## The rehearsal

`release/rehearse` plays a release against an app's real workflows: an rc tag, a plain tag, mistyped tags, and the same
workflows started by hand. Conditions, matrices and shell steps really run. `gh`, `git push`, `curl`, store scripts and the
like are stand-ins that only take notes, the network is off and every secret is made up. It fails when

- a tester tag reaches a public place,
- a plain tag misses one, or
- anything is sent to a place `.github/release-channels.yml` doesn't name, so a store added later can't slip by.

```sh
python3 release/rehearse/rehearse.py ../MyApp            # needs PyYAML
python3 release/rehearse/rehearse.py ../MyApp --tags v -v   # one prefix, with every call it noted
```

In CI: `uses: blaineam/ark/release/rehearse@<commit>` after a checkout. It takes under a minute on Linux.

What it can't see: a step on Windows is read, not run, so it counts every line that would send something. Building steps are
skipped and counted as passed. A program that is downloaded and then sends something itself is not followed.

`.github/release-channels.yml`:

```yaml
repository: me/MyApp
version: { file: VERSION, match: '^([\d.]+)' }   # or a fixed '99.0.0'
tags:
  - prefix: v
    destinations:                                 # the first match wins
      - { name: GitHub pre-release, who: testers, match: '^gh release create .*--prerelease --latest=false' }
      - { name: GitHub release, who: everyone, match: '^gh release create ' }
```

Optional: `variables` (repository variables to try), `files` (files a job expects from an earlier one), `build_steps`
(steps that only build), `outputs` (what a skipped step would have answered), `ignore` (calls that only read), `skip`
(called workflows that only build), `set_version` (a command, for a repository that keeps `-rc.N` in its version file).
