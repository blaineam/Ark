#!/usr/bin/env bash
# art.sh <app dir> <App name> <out dir>: the product page header and the search result picture in every listing language,
# drawn by creative-assets/render.mjs from the captures just taken. On a Mac, because the approved design uses Apple's fonts.
# Needs MONKR_DIR (a Monkr checkout) for its browser and device frames. Out: <out dir>/<locale>/{header,search}.png
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; APP="$(cd "$1" && pwd)"; NAME="$2"; mkdir -p "$3"; OUT="$(cd "$3" && pwd)"
: "${MONKR_DIR:?a Monkr checkout}"
export ROCKET_CONFIG_DIR; ROCKET_CONFIG_DIR="$(mktemp -d)"
python3 -I -c 'import json,sys; json.dump({"apps":[{"name":sys.argv[1],"dir":sys.argv[2]}]}, open(sys.argv[3],"w"))' "$NAME" "$APP" "$ROCKET_CONFIG_DIR/config.json"
A="$APP/appstore-creative"
mkdir -p "$A"; find "$A" -maxdepth 2 \( -name header.png -o -name search.png -o -name universal.png \) -delete
node "$HERE/../../creative-assets/render.mjs" --app "$NAME" --kinds header,search --no-guides --locale all
for d in "$A" "$A"/*/; do
  l="$(basename "$d")"; [ "$d" = "$A" ] && l=en-US
  [ -f "$d/header.png" ] && [ -f "$d/search.png" ] || continue
  mkdir -p "$OUT/$l"; cp "$d/header.png" "$d/search.png" "$OUT/$l/"
done
ls "$OUT"
