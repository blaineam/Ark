#!/usr/bin/env bash
#
# duo-screenshots.sh — frame an app's iPhone Duo captures with Monkr's Duo bezels and upload them
# to the App Store Connect iPhone Duo slot (APP_IPHONE_DUO).
#
# The Duo has two panels and ONE screenshot slot that accepts both (1398x2034 cover, 2853x2007 /
# 2007x2853 inner). update-screenshots.sh uploads one raw directory per slot and REPLACES the slot's
# contents, so two directories (cover + inner) would clobber each other. This script frames each
# posture with its own Monkr design, merges them into one set BY PLAN (DUO_PLAN: each screen appears
# ONCE, opened or folded — never both), and uploads that set once.
#
# Capture first: <app>/Tools/capture_duo.sh writes
#     $SCREENSHOTS_DIR/iphone-duo-cover/[<locale>/]NN-scene.png   (1398x2034)
#     $SCREENSHOTS_DIR/iphone-duo-inner/[<locale>/]NN-scene.png   (2853x2007, landscape)
# on the two-simulator Duo rig (capture-lib.sh: cap_duo_*).
#
# Config — MONKR_DIR (a Monkr checkout) in the environment, plus in the app's .local-screenshots.conf
# (zsh/bash syntax):
#     DUO_COVER_MONKR="docs/appstore-screenshots/App-duo-cover.monkr"   # device iphone-duo-outer-closed, canvas 1398x2034
#     DUO_INNER_MONKR="docs/appstore-screenshots/App-duo-inner.monkr"   # device iphone-duo-inner-open, canvas 2853x2007, rotation 90
#     DUO_PLAN=(01:inner 02:inner 03:inner 04:inner 05:cover)           # each screen ONCE: opened (inner) or folded (cover)
# The inner capture is landscape but Monkr's inner bezel art is portrait, so the capture is rotated
# 270 degrees before it goes into the (90-degree-rotated) device and lands upright.
#
# Usage (run from the app directory):
#   duo-screenshots.sh [--no-upload] [--dry-run] [--create-version <v>] [--allow-in-review] [--base-only]
#     --no-upload   frame + merge for review, touch nothing in App Store Connect
#     --dry-run     run the whole ASC flow, write nothing
#     --base-only   skip the localized sets
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TOOLKIT="$HERE/screenshots"
START_DIR="$PWD"

log()  { printf '▸ %s\n' "$*" >&2; }
ok()   { printf '✓ %s\n' "$*" >&2; }
die()  { printf '✗ %s\n' "$*" >&2; exit 1; }

NO_UPLOAD=0; DRY_RUN=0; BASE_ONLY=0; CREATE_VERSION=""; ALLOW_IN_REVIEW=0
while [ $# -gt 0 ]; do
	case "$1" in
		--no-upload) NO_UPLOAD=1 ;;
		--dry-run) DRY_RUN=1 ;;
		--base-only) BASE_ONLY=1 ;;
		--allow-in-review) ALLOW_IN_REVIEW=1 ;;
		--create-version) CREATE_VERSION="${2:?--create-version needs a value}"; shift ;;
		-h|--help) sed -n '2,33p' "$0"; exit 0 ;;
		*) die "unknown option $1" ;;
	esac
	shift
done

CONF="$START_DIR/.local-screenshots.conf"
[ -f "$CONF" ] || die "no .local-screenshots.conf in $START_DIR (run from the app directory)"
# shellcheck disable=SC1090
source "$CONF"
[ -n "${MONKR_DIR:-}" ] || die "MONKR_DIR not set: point it at a Monkr checkout (environment or .local-screenshots.conf)"
MONKR_CLI="$MONKR_DIR/bin/monkr.mjs"
: "${BUNDLE_ID:?BUNDLE_ID missing in .local-screenshots.conf}"
: "${SCREENSHOTS_DIR:=screenshots}"
: "${DUO_COVER_MONKR:?DUO_COVER_MONKR missing in .local-screenshots.conf}"
: "${DUO_INNER_MONKR:?DUO_INNER_MONKR missing in .local-screenshots.conf}"
abs() { case "$1" in /*) echo "$1" ;; *) echo "$START_DIR/$1" ;; esac; }
SHOTS="$(abs "$SCREENSHOTS_DIR")"; COVER_MONKR="$(abs "$DUO_COVER_MONKR")"; INNER_MONKR="$(abs "$DUO_INNER_MONKR")"
RAW_COVER="$SHOTS/iphone-duo-cover"; RAW_INNER="$SHOTS/iphone-duo-inner"
OUT_ROOT="$SHOTS/iphone-duo-framed"

[ -f "$MONKR_CLI" ] || die "Monkr CLI not found at $MONKR_CLI (set MONKR_DIR)"
[ -f "$MONKR_DIR/build/headless.html" ] || ( cd "$MONKR_DIR" && npm run build ) >&2
[ -f "$COVER_MONKR" ] && [ -f "$INNER_MONKR" ] || die "missing Duo Monkr design(s): $COVER_MONKR / $INNER_MONKR"
[ -d "$RAW_COVER" ] && [ -d "$RAW_INNER" ] || die "no Duo captures at $RAW_COVER / $RAW_INNER — run Tools/capture_duo.sh first"

# frame_unit <label> <cover raw dir> <inner raw dir> -> merged dir
frame_unit() {
	local label="$1" cdir="$2" idir="$3" work="$OUT_ROOT/${1}"
	rm -rf "$work"; mkdir -p "$work/cover" "$work/inner-rot" "$work/inner" "$work/merged"
	ls "$cdir"/*.png >/dev/null 2>&1 || { log "$label: no cover captures, skipping"; return 1; }
	ls "$idir"/*.png >/dev/null 2>&1 || { log "$label: no inner captures, skipping"; return 1; }
	local f
	for f in "$idir"/*.png; do sips -r 270 "$f" --out "$work/inner-rot/$(basename "$f")" >/dev/null; done
	log "framing $label — cover"
	node "$MONKR_CLI" render "$COVER_MONKR" --out "$work/cover" --screenshots "$cdir" >&2
	log "framing $label — inner"
	node "$MONKR_CLI" render "$INNER_MONKR" --out "$work/inner" --screenshots "$work/inner-rot" >&2
	# merge by plan: each screen appears ONCE, opened (inner) or folded (cover) — never both. DUO_PLAN
	# lists "<NN>:<inner|cover>" per scene (NN = the scene file's number prefix), in listing order;
	# without one every scene is shown opened.
	local plan=("${DUO_PLAN[@]+"${DUO_PLAN[@]}"}") entry nn posture src ext n=0
	if [ "${#plan[@]}" -eq 0 ]; then
		for f in "$work"/inner/*.png "$work"/inner/*.jpg; do [ -f "$f" ] || continue; plan+=("$(basename "$f" | cut -d- -f1):inner"); done
	fi
	for entry in "${plan[@]}"; do
		nn="${entry%%:*}"; posture="${entry##*:}"
		src="$(ls "$work/$posture/$nn"-*.png "$work/$posture/$nn"-*.jpg 2>/dev/null | head -1 || true)"
		[ -n "$src" ] || { log "$label: plan entry $entry matches no $posture frame — skipped"; continue; }
		n=$((n + 1)); name="$(basename "$src")"; ext="${name##*.}"; name="${name%.*}"
		cp "$src" "$work/merged/$(printf '%02d' $n)-${posture}-${name#*-}.$ext"
	done
	local total; total="$(ls "$work/merged" | wc -l | tr -d ' ')"
	[ "$total" -le 10 ] || die "$label: $total images — App Store Connect allows at most 10 per set"
	echo "$work/merged"
}

units=("base|$RAW_COVER|$RAW_INNER")
if [ "$BASE_ONLY" != "1" ]; then
	for ldir in "$RAW_COVER"/*/; do
		[ -d "$ldir" ] || continue
		loc="$(basename "$ldir")"
		# STRICT locale match — ASC rejects invented locales (see update-screenshots.sh)
		[[ "$loc" =~ ^[a-z]{2}(-[A-Z]{2})?$ || "$loc" == "zh-Hans" || "$loc" == "pt-BR" ]] || continue
		[ -d "$RAW_INNER/$loc" ] || continue
		units+=("$loc|$RAW_COVER/$loc|$RAW_INNER/$loc")
	done
fi

MERGED=()
for u in "${units[@]}"; do
	IFS='|' read -r label cdir idir <<<"$u"
	if m="$(frame_unit "$label" "$cdir" "$idir")"; then MERGED+=("$label|$m"); ok "framed [$label] → $m"; fi
done
[ "${#MERGED[@]}" -gt 0 ] || die "nothing framed"

if [ "$NO_UPLOAD" = "1" ]; then
	ok "review mode — Duo set(s) framed, nothing uploaded:"
	for m in "${MERGED[@]}"; do printf '    %s\n' "${m#*|}" >&2; done
	exit 0
fi

# auth: same sources as update-screenshots.sh, falling back to rocket's stored issuer id
if [ -z "${ASC_API_KEY_PATH:-}" ]; then
	for DIR in "$HOME/.appstoreconnect/private_keys" "$HOME/private_keys"; do
		CAND="$(ls "$DIR"/AuthKey_*.p8 2>/dev/null | head -1 || true)"
		[ -n "$CAND" ] && ASC_API_KEY_PATH="$CAND" && break
	done
fi
[ -n "${ASC_API_KEY_PATH:-}" ] || die "no ASC API key (.p8) found"
if [ -z "${ASC_API_ISSUER_ID:-}" ] && [ -f "$HOME/.rocket/config.json" ]; then
	ASC_API_ISSUER_ID="$(python3 -I -c "import json,sys;print(json.load(open(sys.argv[1])).get('ascIssuerId',''))" "$HOME/.rocket/config.json")"
fi
[ -n "${ASC_API_ISSUER_ID:-}" ] || die "ASC_API_ISSUER_ID not set and not in ~/.rocket/config.json"
FN="$(basename "$ASC_API_KEY_PATH")"; ASC_API_KEY_ID="${ASC_API_KEY_ID:-${FN#AuthKey_}}"; ASC_API_KEY_ID="${ASC_API_KEY_ID%.p8}"
export ASC_API_KEY_ID ASC_API_ISSUER_ID

# base first (no --locale = every locale), then each localized set overwrites its own locale
for m in "${MERGED[@]}"; do
	label="${m%%|*}"; dir="${m#*|}"
	args=(--bundle-id "$BUNDLE_ID" --display-type APP_IPHONE_DUO --platform IOS --p8 "$ASC_API_KEY_PATH" --images "$dir")
	[ "$label" != "base" ] && args+=(--locale "$label")
	[ -n "$CREATE_VERSION" ] && args+=(--create-version "$CREATE_VERSION")
	[ "$DRY_RUN" = "1" ] && args+=(--dry-run)
	[ "$ALLOW_IN_REVIEW" = "1" ] && args+=(--allow-in-review)
	log "ASC replace: Duo [$label]"
	node "$TOOLKIT/asc-screenshots.mjs" "${args[@]}" >&2
done
[ "$DRY_RUN" = "1" ] && ok "done (dry-run — no live changes)" || ok "done"
