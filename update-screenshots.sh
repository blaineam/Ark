#!/bin/zsh
# update-screenshots.sh   (shared)
#
# App Store screenshot pipeline for any app in this Apps tree:
#   1. Capture fresh simulator screenshots (the app's own capture script).
#   2. Embed them into the saved .monkr design + render framed, App-Store-ready
#      images headlessly via Monkr (pixel-identical to a manual export).
#   3. Replace the screenshots in App Store Connect.
#
# Review-only by default-friendly: pass --no-upload to stop after rendering so
# you can eyeball the framed images before they touch the live listing.
#
# Usage (from inside the project directory):
#   /path/to/this-toolkit/update-screenshots.sh [flags]
#
# Flags:
#   --no-upload       capture + render only; skip App Store Connect (review mode)
#   --skip-capture    reuse existing raw screenshots; just re-render/upload
#   --dry-run         ASC upload does everything except the binary PUTs/commit
#   --allow-in-review upload even if the pending version is WAITING_FOR_REVIEW
#                     (skipped by default so submitted screenshots stay intact)
#   --rebuild-monkr   force-rebuild the Monkr static site first
#   --device <key>    limit to one device entry from DEVICES
#
# Configure per-project via .local-screenshots.conf next to the .xcodeproj:
#   CAPTURE_CMD="./Tools/capture_screenshots.sh"   # writes raw PNGs per device key
#   SCREENSHOTS_DIR="screenshots"                  # base dir (project-relative)
#   BUNDLE_ID="com.example.App"               # else auto-detected
#   MONKR_DIR="$HOME/src/Monkr"                    # Monkr checkout (required: here or in the environment)
#   LOCALE="en-US"   FORMAT="png"   SCALE="1"      # optional render/upload knobs
#   PLATFORM="MAC_OS"                              # ASC platform (default IOS)
#   # One entry per device: "<rawKey>|<.monkr path>|<ASC display type>"
#   # The display type is a DEFAULT: asc-screenshots.mjs reads each framed
#   # PNG's pixel size and keeps the label only if that slot accepts it,
#   # switches to the slot that does (logged `label X → detected Y (WxH)`),
#   # or refuses before uploading when no slot does (1320×2868 frames under
#   # an APP_IPHONE_65 label are rejected by ASC after upload and wedge the
#   # version in SCREENSHOT_UPLOADS_IN_PROGRESS).
#   # Watch: Monkr devices apple-watch-series-10-46mm / apple-watch-ultra-49mm;
#   # render canvas must be the ASC size — 416x496 (Series 10/11 46mm →
#   # APP_WATCH_SERIES_10) or 410x502 (Ultra/Ultra 2 49mm → APP_WATCH_ULTRA).
#   DEVICES=(
#     "iphone-6.9|docs/appstore-screenshots/App-iphone.monkr|APP_IPHONE_67"
#     "ipad-13|docs/appstore-screenshots/App-ipad.monkr|APP_IPAD_PRO_3GEN_129"
#     "watch-46mm|docs/appstore-screenshots/App-watch.monkr|APP_WATCH_SERIES_10"
#     "watch-ultra-49mm|docs/appstore-screenshots/App-watch-ultra.monkr|APP_WATCH_ULTRA"
#   )

set -euo pipefail

log()  { print -P "%F{cyan}▶%f $*" >&2; }
ok()   { print -P "%F{green}✓%f $*" >&2; }
warn() { print -P "%F{yellow}⚠%f $*" >&2; }
err()  { print -P "%F{red}✗%f $*" >&2; }
die()  { err "$@"; exit 1; }

SCRIPT_DIR="${0:A:h}"
TOOLKIT="$SCRIPT_DIR/screenshots"

# --- flags ---
NO_UPLOAD=0; SKIP_CAPTURE=0; DRY_RUN=0; REBUILD_MONKR=0; ONLY_DEVICE=""; CREATE_VERSION=""; ALLOW_IN_REVIEW=0
while [[ $# -gt 0 ]]; do
    case "$1" in
        --no-upload) NO_UPLOAD=1 ;;
        --skip-capture) SKIP_CAPTURE=1 ;;
        --dry-run) DRY_RUN=1 ;;
        --allow-in-review) ALLOW_IN_REVIEW=1 ;;
        --rebuild-monkr) REBUILD_MONKR=1 ;;
        --device) ONLY_DEVICE="$2"; shift ;;
        --create-version) CREATE_VERSION="$2"; shift ;;
        *) die "unknown flag: $1" ;;
    esac
    shift
done

START_DIR="$PWD"
[[ -f "$START_DIR/.local-screenshots.conf" ]] && { log "loading .local-screenshots.conf"; source "$START_DIR/.local-screenshots.conf"; }

# --- discover project + bundle id ---
discover_xcodeproj() {
    [[ -n "${PROJECT_PATH:-}" && -d "$PROJECT_PATH" ]] && { echo "$PROJECT_PATH"; return; }
    local f
    f=$(ls -d "$START_DIR"/*.xcodeproj 2>/dev/null | head -1 || true); [[ -n "$f" ]] && { echo "$f"; return; }
    f=$(ls -d "$START_DIR"/*/*.xcodeproj 2>/dev/null | head -1 || true); echo "$f"
}
XCODEPROJ=$(discover_xcodeproj)
[[ -z "$XCODEPROJ" ]] && die "no .xcodeproj found in $START_DIR (set PROJECT_PATH in .local-screenshots.conf)"
ok "project: $XCODEPROJ"

if [[ -z "${BUNDLE_ID:-}" ]]; then
    BUNDLE_ID=$(xcodebuild -project "$XCODEPROJ" -showBuildSettings 2>/dev/null \
        | awk -F' = ' '/^[[:space:]]+PRODUCT_BUNDLE_IDENTIFIER = / {print $2; exit}' | xargs)
fi
[[ -z "$BUNDLE_ID" ]] && die "could not detect PRODUCT_BUNDLE_IDENTIFIER — set BUNDLE_ID in .local-screenshots.conf"
ok "bundle:  $BUNDLE_ID"

SCREENSHOTS_DIR="${SCREENSHOTS_DIR:-screenshots}"
[[ "$SCREENSHOTS_DIR" = /* ]] || SCREENSHOTS_DIR="$START_DIR/$SCREENSHOTS_DIR"
[[ -n "${MONKR_DIR:-}" ]] || die "MONKR_DIR not set: point it at a Monkr checkout (environment or .local-screenshots.conf)"
LOCALE="${LOCALE:-}"; FORMAT="${FORMAT:-png}"; SCALE="${SCALE:-1}"; PLATFORM="${PLATFORM:-IOS}"

typeset -a DEVICES_ARR
DEVICES_ARR=("${DEVICES[@]:-}")
[[ ${#DEVICES_ARR[@]} -eq 0 ]] && die "no DEVICES configured in .local-screenshots.conf"

# --- ensure Monkr CLI deps (Playwright lives with the renderer, in Monkr) ---
MONKR_CLI="$MONKR_DIR/bin/monkr.mjs"
[[ -f "$MONKR_CLI" ]] || die "Monkr CLI not found at $MONKR_CLI (need a Monkr checkout with the render CLI; set MONKR_DIR)"
if [[ ! -d "$MONKR_DIR/node_modules/playwright" ]]; then
    log "installing Monkr CLI deps (playwright + chromium)"
    ( cd "$MONKR_DIR" && npm install && npx playwright install chromium ) >&2
fi

# --- ensure Monkr build (the CLI also auto-builds, but do it up front for clear logs / --rebuild-monkr) ---
if [[ "$REBUILD_MONKR" = "1" || ! -f "$MONKR_DIR/build/headless.html" ]]; then
    log "building Monkr static site ($MONKR_DIR)"
    ( cd "$MONKR_DIR" && npm run build ) >&2
fi
[[ -f "$MONKR_DIR/build/headless.html" ]] || die "Monkr build/headless.html missing after build"

# --- 1. capture ---
if [[ "$SKIP_CAPTURE" != "1" ]]; then
    [[ -n "${CAPTURE_CMD:-}" ]] || die "CAPTURE_CMD not set in .local-screenshots.conf (and --skip-capture not passed)"
    log "capturing screenshots: $CAPTURE_CMD"
    ( cd "$START_DIR" && eval "$CAPTURE_CMD" ) >&2
    ok "capture complete"
else
    warn "skipping capture (--skip-capture)"
fi

# --- 2. render framed images per device ---
typeset -a FRAMED_DIRS DEVICE_KEYS DISPLAY_TYPES FRAME_LOCALES
for entry in "${DEVICES_ARR[@]}"; do
    key="${entry%%|*}"; rest="${entry#*|}"; monkr="${rest%%|*}"; dtype="${rest#*|}"
    [[ -n "$ONLY_DEVICE" && "$key" != "$ONLY_DEVICE" ]] && continue
    raw="$SCREENSHOTS_DIR/$key"; framed="$raw/framed"
    [[ "$monkr" = /* ]] || monkr="$START_DIR/$monkr"
    [[ -d "$raw" ]] || die "no raw screenshots at $raw (run capture first)"
    log "rendering $key → $framed"
    node "$MONKR_CLI" render "$monkr" --out "$framed" --save \
        --format "$FORMAT" --scale "$SCALE" --screenshots "$raw" >&2
    FRAMED_DIRS+=("$framed"); DEVICE_KEYS+=("$key"); DISPLAY_TYPES+=("$dtype"); FRAME_LOCALES+=("")

    # Localized raw sets (<raw>/<locale>/ from CAP_LOCALES rig runs) frame with
    # the SAME design — keep captions locale-neutral —
    # and upload to that locale's screenshot sets. No --save: the .monkr keeps
    # its base (en-US) embedded shots.
    for locdir in "$raw"/*(N/); do
        loc="$(basename "$locdir")"
        [[ "$loc" == "framed" ]] && continue
        # STRICT locale match — ASC rejects invented "locales" (a stray
        # light-backup/ dir once uploaded as one): ll, ll-RR, or the two
        # script-suffixed forms we ship.
        [[ "$loc" =~ ^[a-z]{2}(-[A-Z]{2})?$ || "$loc" == "zh-Hans" || "$loc" == "pt-BR" || "$loc" == "en-US" ]] || continue
        ls "$locdir"/*.png >/dev/null 2>&1 || continue
        log "rendering $key [$loc] → $locdir/framed"
        node "$MONKR_CLI" render "$monkr" --out "$locdir/framed" \
            --format "$FORMAT" --scale "$SCALE" --screenshots "$locdir" >&2
        FRAMED_DIRS+=("$locdir/framed"); DEVICE_KEYS+=("$key [$loc]")
        DISPLAY_TYPES+=("$dtype"); FRAME_LOCALES+=("$loc")
    done
done

# --- 3. review gate / upload ---
if [[ "$NO_UPLOAD" = "1" ]]; then
    ok "review mode — framed App-Store-ready images:"
    for d in "${FRAMED_DIRS[@]}"; do print -P "    %F{green}$d%f" >&2; done
    warn "no upload performed (--no-upload). Re-run without it to push to App Store Connect."
    exit 0
fi

# auth (mirror local-ci-archive.sh)
if [[ -z "${ASC_API_KEY_PATH:-}" ]]; then
    for DIR in "$HOME/.appstoreconnect/private_keys" "$HOME/private_keys"; do
        CAND=$(ls "$DIR"/AuthKey_*.p8 2>/dev/null | head -1 || true)
        [[ -n "$CAND" ]] && ASC_API_KEY_PATH="$CAND" && break
    done
fi
[[ -z "${ASC_API_KEY_PATH:-}" ]] && die "no ASC API key (.p8) found; use --no-upload or drop a key at ~/.appstoreconnect/private_keys/"
if [[ -z "${ASC_API_KEY_ID:-}" ]]; then
    FN="$(basename "$ASC_API_KEY_PATH")"; ASC_API_KEY_ID="${FN#AuthKey_}"; ASC_API_KEY_ID="${ASC_API_KEY_ID%.p8}"
fi
[[ -z "${ASC_API_ISSUER_ID:-}" ]] && die "ASC_API_ISSUER_ID env var required for upload"
export ASC_API_KEY_ID ASC_API_ISSUER_ID
[[ "$DRY_RUN" = "1" ]] && DRY_LABEL=" [dry-run]" || DRY_LABEL=""
ok "uploading to App Store Connect (issuer ${ASC_API_ISSUER_ID:0:8}…)$DRY_LABEL"

for i in {1..${#FRAMED_DIRS[@]}}; do
    framed="${FRAMED_DIRS[$i]}"; dtype="${DISPLAY_TYPES[$i]}"; key="${DEVICE_KEYS[$i]}"
    log "ASC replace: $key ($dtype)"
    # Platform follows the DISPLAY TYPE: tvOS/macOS screenshot sets live on
    # their own platform's version (posting APP_APPLE_TV/APP_DESKTOP against
    # the IOS version 409s "Display Type Not Allowed"). Watch sets ride IOS.
    local plat="$PLATFORM"
    case "$dtype" in
      APP_APPLE_TV) plat="TV_OS" ;;
      APP_DESKTOP)  plat="MAC_OS" ;;
    esac
    args=(--bundle-id "$BUNDLE_ID" --display-type "$dtype" --platform "$plat" --p8 "$ASC_API_KEY_PATH" --images "$framed")
    floc="${FRAME_LOCALES[$i]}"
    if [[ -n "$floc" ]]; then
        args+=(--locale "$floc")
    elif [[ -n "$LOCALE" ]]; then
        args+=(--locale "$LOCALE")
    fi
    [[ -n "$CREATE_VERSION" ]] && args+=(--create-version "$CREATE_VERSION")
    [[ "$DRY_RUN" = "1" ]] && args+=(--dry-run)
    [[ "$ALLOW_IN_REVIEW" = "1" ]] && args+=(--allow-in-review)
    node "$TOOLKIT/asc-screenshots.mjs" "${args[@]}" >&2
done

[[ "$DRY_RUN" = "1" ]] && ok "done (dry-run — no live changes)" || ok "done"
