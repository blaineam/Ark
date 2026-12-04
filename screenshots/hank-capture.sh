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
# Optional: BUILD_SDK=none (an app with an embedded watch app), OUT_DIR (default screenshots), DERIVED_PREFIX, XCODEGEN=1, UNINSTALL_FIRST=1, DEVICE_TYPES (see below).
# Environment as before: CAP_DEVICES="iphone-6.9", CAP_LOCALES=big8|"de-DE fr-FR" (exposed to the file as ${HANK_LOCALES}).
# KEEP_BOOTED=1 leaves the simulators running.

# shellcheck disable=SC1091
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/capture-lib.sh"

hank_capture() {
	local root="${PROJECT_ROOT:-$PWD}"
	local hank="${HANK_BIN:-$CAPTURE_LIB_DIR/../hank/target/release/hank}"
	[ -x "$hank" ] || { echo "hank not built: cargo build --release in _shared/hank (or set HANK_BIN)" >&2; return 2; }
	local out="${HANK_SHOTS_OUT:-${OUT_DIR:-$root/screenshots}}"
	[ "${XCODEGEN:-0}" = "1" ] && { echo "==> Generating Xcode project"; xcodegen generate >/dev/null; }

	local entry name key udid var udids=()
	for entry in "${DEVICES[@]}"; do
		name="${entry%%:*}"; key="${entry##*:}"
		var="DEVICE_$(echo "$key" | tr '[:lower:]' '[:upper:]' | tr -c 'A-Z0-9\n' '_')"
		if [ -n "${CAP_DEVICES:-}" ] && [[ " $CAP_DEVICES " != *" $key "* ]]; then export "$var="; continue; fi
		echo ""; echo "==> $name"
		udid="$(cap_resolve_udid "$name")"
		cap_boot "$udid"
		xcrun simctl bootstatus "$udid" -b >/dev/null
		[ "${UNINSTALL_FIRST:-0}" = "1" ] && xcrun simctl uninstall "$udid" "$BUNDLE_ID" >/dev/null 2>&1 || true
		echo "  Building…"
		cap_build_install "$udid" "$PROJECT" "$SCHEME" "$BUNDLE_ID" "${DERIVED_PREFIX:-$HOME/Library/Developer/Xcode/DerivedData/$(basename "$root" | tr ' ' '-')-hank-shots}-$key" "${BUILD_SDK:-iphonesimulator}"
		if [ "${CAP_SKIP_BASE:-0}" != "1" ]; then rm -rf "${out:?}/$key"; fi
		export "$var=sim:$udid"
		udids+=("$udid")
	done
	[ ${#udids[@]} -gt 0 ] || { echo "no device selected (CAP_DEVICES)" >&2; return 2; }

	export HANK_LOCALES="$(cap_locales)"
	local rc=0
	echo ""; echo "==> hank shots"
	"$hank" shots "$root/$SCENES_FILE" --out "$out" || rc=$?
	if [ "${KEEP_BOOTED:-0}" != "1" ]; then for udid in "${udids[@]}"; do xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true; done; fi
	echo ""; echo "==> Raw captures in $out (manifest.json lists every frame)"
	return $rc
}
