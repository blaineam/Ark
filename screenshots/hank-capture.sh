#!/usr/bin/env bash
#
# hank-capture.sh — source this from an app's Tools/capture_screenshots_hank.sh and call `hank_capture`.
# It does what the app scripts used to repeat (find or create the simulators, boot, build and install),
# then hands every scene to `hank shots` with the app's scenes file, which boots/prepares the device,
# applies the 9:41 status bar, relaunches the app per scene, rejects a leaking status bar and writes
# screenshots/<device>[/<locale>]/NN-scene.png.
#
# The app sets, before calling hank_capture:
#   BUNDLE_ID, SCHEME, PROJECT           what to build and install
#   DEVICES=("iPhone 17 Pro Max:iphone-6.9" "iPad Pro 13-inch (M5):ipad-13")   "<simulator name>:<output key>"
#   SCENES_FILE=Tools/app.shots.json     the scenes file; targets use "device": "${DEVICE_IPHONE_6_9}" etc.
# A dedicated simulator is "<name>|<device type id or name>:<key>" (created on the newest iOS runtime if missing).
# Optional: ERASE_FIRST=1 (erase each device before the run), FOREIGN_APPS_CHECK=1 (fail if any other app is installed),
# a function hank_build_install "<udid>" "<key>" replacing the default build+install, and a function hank_pre_scenes "<udid>" "<key>" the app may define, called after install (e.g. to seed files).
# Optional: HANK_SHOTS_ARGS=--allow-commands (needed when the scenes file has a `beforeSet` command)
# Optional: BUILD_SDK=none (an app with an embedded watch app), OUT_DIR (default screenshots), DERIVED_PREFIX, XCODEGEN=1, UNINSTALL_FIRST=1, DEVICE_TYPES (see below).
# Environment as before: CAP_DEVICES="iphone-6.9", CAP_LOCALES=big8|"de-DE fr-FR" (exposed to the file as ${HANK_LOCALES}).
# KEEP_BOOTED=1 leaves the simulators running.

# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/capture-lib.sh"

# hank_pick_runtime <iOS|watchOS> -> identifier of the newest available runtime for that platform
hank_pick_runtime() {
	xcrun simctl list runtimes -j | python3 -c "
import json, sys
rs = [r for r in json.load(sys.stdin)['runtimes'] if r['isAvailable'] and r['name'].startswith(sys.argv[1] + ' ')]
rs.sort(key=lambda r: [int(x) for x in r['version'].split('.')])
print(rs[-1]['identifier'])
" "$1"
}

# hank_resolve_own "<name>" "<device type id or name>" -> UDID of a dedicated simulator, created if missing.
hank_resolve_own() {
	local name="$1" dtype="$2" udid tid
	udid=$(xcrun simctl list devices -j | python3 -c "
import json, sys
for devs in json.load(sys.stdin)['devices'].values():
    for d in devs:
        if d['name'] == sys.argv[1] and d.get('isAvailable', True):
            print(d['udid']); sys.exit(0)
" "$name")
	if [ -z "$udid" ]; then
		tid=$(xcrun simctl list devicetypes -j | python3 -c "
import json, sys
for t in json.load(sys.stdin)['devicetypes']:
    if sys.argv[1] in (t['identifier'], t['name']):
        print(t['identifier']); sys.exit(0)
sys.exit('no device type ' + sys.argv[1])
" "$dtype") || return 1
		local platform=iOS; [[ "$tid" == *Watch* ]] && platform=watchOS
		udid=$(xcrun simctl create "$name" "$tid" "$(hank_pick_runtime "$platform")")
	fi
	echo "$udid"
}

# hank_only_app_installed "<udid>" -> fails unless $BUNDLE_ID is the only non-Apple app on the device
# (a foreign app's permission alert has poisoned a whole listing before).
hank_only_app_installed() {
	local foreign
	foreign=$(xcrun simctl listapps "$1" 2>/dev/null | plutil -convert json -o - - | python3 -c "
import json, sys
apps = json.load(sys.stdin)
print(' '.join(b for b in apps if not b.startswith('com.apple.') and b != sys.argv[1]))
" "$BUNDLE_ID")
	if [ -n "$foreign" ]; then echo "  ✗ foreign apps installed on the capture sim: $foreign" >&2; return 1; fi
}

hank_capture() {
	local root="${PROJECT_ROOT:-$PWD}"
	local hank="${HANK_BIN:-$CAPTURE_LIB_DIR/../hank/target/release/hank}"
	[ -x "$hank" ] || { echo "hank not built: cargo build --release in _shared/hank (or set HANK_BIN)" >&2; return 2; }
	local out="${HANK_SHOTS_OUT:-${OUT_DIR:-$root/screenshots}}"
	[ "${XCODEGEN:-0}" = "1" ] && { echo "==> Generating Xcode project"; xcodegen generate >/dev/null; }

	local entry spec dtype name key udid var udids=()
	for entry in "${DEVICES[@]}"; do
		spec="${entry%:*}"; key="${entry##*:}"; name="${spec%%|*}"; dtype=""
		[[ "$spec" == *"|"* ]] && dtype="${spec#*|}"
		var="DEVICE_$(echo "$key" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')"
		if [ -n "${CAP_DEVICES:-}" ] && [[ " $CAP_DEVICES " != *" $key "* ]]; then export "$var="; continue; fi
		echo ""; echo "==> $name"
		if [ -n "$dtype" ]; then udid="$(hank_resolve_own "$name" "$dtype")"; else udid="$(cap_resolve_udid "$name")"; fi
		if [ "${ERASE_FIRST:-0}" = "1" ]; then xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true; xcrun simctl erase "$udid"; fi
		cap_boot "$udid"
		xcrun simctl bootstatus "$udid" -b >/dev/null
		[ "${UNINSTALL_FIRST:-0}" = "1" ] && xcrun simctl uninstall "$udid" "$BUNDLE_ID" >/dev/null 2>&1 || true
		echo "  Building…"
		if declare -F hank_build_install >/dev/null; then hank_build_install "$udid" "$key"; else cap_build_install "$udid" "$PROJECT" "$SCHEME" "$BUNDLE_ID" "${DERIVED_PREFIX:-$HOME/Library/Developer/Xcode/DerivedData/$(basename "$root" | tr ' ' '-')-hank-shots}-$key" "${BUILD_SDK:-iphonesimulator}"; fi
		[ "${FOREIGN_APPS_CHECK:-0}" = "1" ] && { hank_only_app_installed "$udid" || return 1; }
		declare -F hank_pre_scenes >/dev/null && hank_pre_scenes "$udid" "$key"
		if [ "${CAP_SKIP_BASE:-0}" != "1" ]; then rm -rf "${out:?}/$key"; fi
		export "$var=sim:$udid"
		udids+=("$udid")
	done
	[ ${#udids[@]} -gt 0 ] || { echo "no device selected (CAP_DEVICES)" >&2; return 2; }

	export HANK_LOCALES="${HANK_LOCALES:-$(cap_locales)}"
	local rc=0
	echo ""; echo "==> hank shots"
	"$hank" shots "$root/$SCENES_FILE" --out "$out" ${HANK_SHOTS_ARGS:-} || rc=$?
	if [ "${KEEP_BOOTED:-0}" != "1" ]; then for udid in "${udids[@]}"; do xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true; done; fi
	echo ""; echo "==> Raw captures in $out (manifest.json lists every frame)"
	return $rc
}

# hank_capture_duo — the iPhone Duo legs. With TWO booted Duo simulators, one folded and one unfolded, nothing moves. With ONE, Hank
# puts it in each target's posture in turn (target "posture", set by duo_plan.py) through HANK_POSTURE_CMD, a command that gets
# HANK_UDID and HANK_POSE=closed|open and moves the hinge (simctl cannot; without it Hank waits for you to fold/unfold in Xcode's
# device hub). Never erases or reboots a Duo (a reboot drops the unfolded posture). An app may define hank_pre_scenes "<udid>" "<key>"
# (seed files) and DUO_PLAN. The scenes file takes "device": "${DEVICE_DUO_COVER}" / "${DEVICE_DUO_INNER}" with "boot": false; Hank
# photographs whichever panel is lit. Needs BUNDLE_ID, PROJECT, SCHEME, SCENES_FILE (and optionally OUT_DIR, DERIVED_PREFIX).
hank_capture_duo() {
	local root="${PROJECT_ROOT:-$PWD}"
	local hank="${HANK_BIN:-$CAPTURE_LIB_DIR/../hank/target/release/hank}"
	[ -x "$hank" ] || { echo "hank not built: cargo build --release in _shared/hank (or set HANK_BIN)" >&2; return 2; }
	local out="${HANK_SHOTS_OUT:-${OUT_DIR:-$root/screenshots}}"
	[ "${XCODEGEN:-0}" = "1" ] && { echo "==> Generating Xcode project"; xcodegen generate >/dev/null 2>&1 || true; }
	local derived="${DERIVED_PREFIX:-$HOME/Library/Developer/Xcode/DerivedData/$(basename "$root" | tr ' ' '-')-hank-duo}"
	cap_duo_sims
	if [ -n "$DUO_COVER_UDID" ] && [ -n "$DUO_INNER_UDID" ]; then
		# two Duo simulators, one folded and one unfolded: no hinge move is needed
		cap_duo_prepare "$PROJECT" "$SCHEME" "$BUNDLE_ID" "$derived" "${BUILD_SDK:-iphonesimulator}" || return 1
	else
		# one Duo simulator serves both panels in turn; Hank moves the hinge between the two targets through HANK_POSTURE_CMD
		local one="${DUO_COVER_UDID:-$DUO_INNER_UDID}"
		if [ -z "$one" ]; then
			one="$(xcrun simctl list devices -j | python3 -I -c '
import json,sys
for rt,ds in json.load(sys.stdin)["devices"].items():
    for d in ds:
        if "Duo" in d.get("name","") and d.get("isAvailable",True): print(d["udid"]); raise SystemExit')"
			[ -n "$one" ] || { echo "  ✗ no iPhone Duo simulator exists" >&2; return 1; }
			cap_boot "$one"; xcrun simctl bootstatus "$one" -b >/dev/null
		fi
		[ -n "${HANK_POSTURE_CMD:-}" ] || echo "  note: one Duo simulator and no HANK_POSTURE_CMD — the second panel needs the device folded/unfolded by hand" >&2
		DUO_BUNDLE_ID="$BUNDLE_ID"; export DUO_BUNDLE_ID
		xcrun simctl ui "$one" appearance light >/dev/null 2>&1 || true
		echo "  Building…"
		cap_build_install "$one" "$PROJECT" "$SCHEME" "$BUNDLE_ID" "$derived" "${BUILD_SDK:-iphonesimulator}" || return 1
		DUO_COVER_UDID="$one"; DUO_INNER_UDID="$one"
	fi
	if declare -F hank_pre_scenes >/dev/null; then hank_pre_scenes "$DUO_COVER_UDID" iphone-duo-cover; [ "$DUO_INNER_UDID" = "$DUO_COVER_UDID" ] || hank_pre_scenes "$DUO_INNER_UDID" iphone-duo-inner; fi
	[ "${CAP_SKIP_BASE:-0}" = "1" ] || rm -rf "${out:?}/iphone-duo-cover" "${out:?}/iphone-duo-inner"
	export DEVICE_DUO_COVER="sim:$DUO_COVER_UDID" DEVICE_DUO_INNER="sim:$DUO_INNER_UDID"
	export HANK_LOCALES="${HANK_LOCALES:-$(cap_locales)}"
	local rc=0 scenes="$root/$SCENES_FILE"
	# DUO_PLAN=(01:inner 02:cover ...): each scene is shot once, on its own panel (the scenes file lists them in plan order)
	scenes="$(mktemp "${TMPDIR:-/tmp}/hank-duo.XXXXXX")"
	python3 "$CAPTURE_LIB_DIR/duo_plan.py" "$root/$SCENES_FILE" "$scenes" ${DUO_PLAN[@]+"${DUO_PLAN[@]}"} || return 1
	echo ""; echo "==> hank shots (Duo cover + inner)"
	"$hank" shots "$scenes" --out "$out" ${HANK_SHOTS_ARGS:-} || rc=$?
	rm -f "$scenes"
	echo ""; echo "==> Raw captures in $out (manifest.json lists every frame)"
	return $rc
}
