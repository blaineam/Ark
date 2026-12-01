#!/usr/bin/env zsh
# Upload the re-themed framed renders to App Store Connect.
# Reads each app's .local-screenshots.conf (BUNDLE_ID + DEVICES = label|monkr|DISPLAY_TYPE),
# finds the matching rendered/<monkr-basename> dir, and uploads to the app's
# EDITABLE version. Safe by default: no --create-version, so READY_FOR_SALE-only
# apps are reported and skipped rather than getting a new draft, and versions
# WAITING_FOR_REVIEW are skipped unless --allow-in-review is passed.
#   upload-themed.sh [--dry-run] [--create-version <v>] [--allow-in-review] [AppDir ...]
set -uo pipefail
# Apps root: env override, else the folder holding this toolkit's checkout.
ROOT="${APPS_ROOT:-"$(cd "$(dirname "$0")/../.." && pwd)"}"
UPLOADER="${0:A:h}/asc-screenshots.mjs"
DRY=""; CREATE=""; ALLOW=""; ONLY=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY="--dry-run";;
    --allow-in-review) ALLOW="--allow-in-review";;
    --create-version) CREATE="--create-version $2"; shift;;
    *) ONLY+=("$1");;
  esac; shift
done

confs=("$ROOT"/*/.local-screenshots.conf(N) "$ROOT"/*/*/.local-screenshots.conf(N))
for conf in $confs; do
  [[ -f "$conf" ]] || continue
  appdir="$(dirname "$conf")"
  appname="$(basename "$appdir")"
  if (( ${#ONLY} )); then [[ " ${ONLY[*]} " == *" $appname "* ]] || continue; fi
  # Parsed, never sourced: this loop visits every repo under the apps root.
  BUNDLE_ID="$(sed -nE "s/^BUNDLE_ID=[\"']?([A-Za-z0-9.-]+)[\"']?[[:space:]]*(#.*)?$/\1/p" "$conf" | head -1)"
  DEVICES=(${(f)"$(awk '/^DEVICES=\(/{f=1;next} f && /^[[:space:]]*\)/{f=0} f' "$conf" \
    | sed -nE "s/^[[:space:]]*[\"']([^\"'\$\`]+)[\"'].*/\1/p")"})
  [[ -n "${BUNDLE_ID:-}" ]] || { echo "· $appname: no BUNDLE_ID"; continue; }
  for entry in ${DEVICES[@]:-}; do
    monkr="${entry#*|}"; dtype="${monkr##*|}"; monkr="${monkr%%|*}"
    base="$(basename "$monkr" .monkr)"
    rdir="$appdir/$(dirname "$monkr")/rendered/$base"
    [[ -d "$rdir" ]] || continue
    imgs=("$rdir"/*.png(N) "$rdir"/*.jpg(N))
    (( ${#imgs} )) || { echo "· $appname/$base: 0 renders — skip"; continue; }
    case "$dtype" in
      APP_DESKTOP) plat=MAC_OS;;
      APP_APPLE_TV) plat=TV_OS;;
      *) plat=IOS;;
    esac
    echo "▶ $appname → $dtype ($plat, ${#imgs} imgs) [$BUNDLE_ID]"
    node "$UPLOADER" --bundle-id "$BUNDLE_ID" --display-type "$dtype" --platform "$plat" \
      --images "$rdir" ${=DRY} ${=CREATE} ${=ALLOW} 2>&1 | sed 's/^/   /'
  done
done
