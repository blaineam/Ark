#!/usr/bin/env bash
# add-app.sh <repo folder> <App name> [line under "with:" ...]: writes .github/workflows/store-pictures.yml, which makes the app's
# store pictures for every release candidate, pinned to this checkout's commit. Commits and pushes nothing.
#
#   screenshots/ci/add-app.sh ~/Apps/Kern Kern "legs: '[\"iphone+ipad\"]'" "timeout: 240"
#
# The app needs .local-screenshots.conf, its capture script and its .monkr designs in the repository (README.md here).
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; sha="$(git -C "$HERE" rev-parse HEAD)"
repo="$(cd "$1" && pwd)"; name="$2"; shift 2
dir=.; for l in "$@"; do case "$l" in dir:*) dir="$(sed 's/^dir: *//; s/ *#.*//' <<<"$l")" ;; esac; done
[ -f "$repo/$dir/.local-screenshots.conf" ] || echo "warning: no $dir/.local-screenshots.conf in $repo" >&2
mkdir -p "$repo/.github/workflows"
{
  cat <<Y
# $name's store pictures: made for every release candidate, shown on the store-pictures branch, uploaded nowhere.
# The setup is shared by every app: blaineam/ark, screenshots/ci/README.md.
name: store pictures
on:
  push: { tags: ['v*-rc.*', 'apple-v*-rc.*'] }
  workflow_dispatch: { inputs: { version: { required: true, description: 1.2.3 } } }
permissions: { contents: write, actions: read }   # write: only for the job that puts the page on its branch
jobs:
  pictures:
    uses: blaineam/ark/.github/workflows/store-pictures.yml@$sha
    with:
      app: $name
      ark-ref: $sha
      version: \${{ inputs.version }}
      reuse: false
Y
  for l in "$@"; do echo "      $l"; done
} > "$repo/.github/workflows/store-pictures.yml"
echo "$repo/.github/workflows/store-pictures.yml"
