# Store pictures made by CI

Nobody takes screenshots by hand and no Mac at home renders them. For each release candidate, CI

1. takes the raw screenshots on a Mac with the app's own capture script, in every listing language, from demo content only,
2. frames them with Monkr on Linux, at the stores' exact sizes,
3. compares them with the pictures on sale and draws one page that shows both, on the repository's `store-pictures` branch.

It uploads nothing to a store and holds no secrets. The release step decides that, after the owner has seen the page.

## Add an app

The app needs what `rocket shots` needs: `.local-screenshots.conf`, its capture script and its `.monkr` designs
([rocket/docs/screenshots.md](../../rocket/docs/screenshots.md)). `add-app.sh <repo folder> <App name> [lines]` writes the workflow:

```yaml
# .github/workflows/store-pictures.yml
name: store pictures
on:
  push: { tags: ['v*-rc.*'] }
  workflow_dispatch: { inputs: { version: { required: true, description: 1.2.3 } } }
permissions: { contents: write, actions: read }   # write: only the job that puts the page on its branch
jobs:
  pictures:
    uses: blaineam/ark/.github/workflows/store-pictures.yml@<commit>
    with:
      app: MyApp
      ark-ref: <the same commit>
      version: ${{ inputs.version }}              # empty on a tag: taken from it
      legs: '["iphone ipad watch"]'               # what the capture script takes as its argument; one Mac job per entry
      reuse: false                                # a second rc of the same version makes a new set
```

- **One Mac job** takes its devices in turn. More entries in `legs` finish sooner and use more of the account's five Macs.
- **`build-artifact`** names an artifact of the same run with the test build (`Build/Products` as `.tgz`). Then nothing is compiled
  again: `bin/xcodebuild` answers the capture script's build request with that build.
- **`iphone+ipad`** in `legs` is one run of a script that takes both by itself, `iphone ipad` one run each.
- **`nested: true`** for a script that finds `_shared` three folders up instead of two.
- **`art: true`** also draws the product page header and search picture. Off by default: the store keeps the approved ones it has until
  their design is in `creative-assets` here.

## What comes out

The artifact `store-pictures-<version>`, kept for 90 days. An rc makes it, and the release of the same version takes it as it is:

```
apple/<locale>/<device>/01.png        iphone-6.9  ipad-13  watch-46mm  mac  tv  iphone-duo
apple/header/<locale>.png  apple/search/<locale>.png
site/<device>/01.png                  transparent, for the website
pictures.json                         version, commit, every file with its App Store slot, and whether it changed
```

`fetch.sh <owner/repo> <version> <folder>` gets the newest one.

## Checks

A run fails on a blank picture, the same picture twice in a set, a language with fewer pictures than the base set (an upload
replaces a language's whole set), a status bar that shows another app, a size no store slot takes, or transparent pixels.

## Limits

- **iPhone Duo:** its simulator can only be unfolded by hand or with a helper that CI machines don't have. Without captures the
  set simply has no `iphone-duo` folder, and the store keeps the Duo pictures it has.
- **Private repositories** pay for Mac minutes on GitHub. The framing half runs on Linux.

## Captions in Apple's fonts

`captions.json` and `captions.<locale>.json` beside the designs put words on each picture (`{ "iphone-6.9": { "read": ["line", "line"] } }`,
the scene being the file name without its number). Fonts such as Avenir Next and Iowan Old Style exist only on Apple's systems, so set
`frame-on-mac: true`: the screenshot job frames too, and Linux only compares and draws the page. With `embedded: true` as well, the Mac
job skips the screenshots and frames the ones the repository keeps, which takes a few minutes.
