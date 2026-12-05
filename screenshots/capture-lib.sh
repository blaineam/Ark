#!/usr/bin/env bash
#
# capture-lib.sh — sourceable helpers for capturing App Store screenshots from
# iOS simulators. Factored out so every
# app's capture script can share the boilerplate (device resolution, boot,
# App-Store-clean status bar, build+install, UserDefaults seeding, deep-link
# launch, screenshot, teardown) and only declare its own devices + scenes.
#
# Source this, then use the cap_* functions from your app's capture script
# (e.g. MyApp/Tools/capture_screenshots.sh).

CAPTURE_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Latest available iOS runtime identifier.
cap_pick_runtime() {
	xcrun simctl list runtimes -j | python3 -I -c "
import json, sys
data = json.load(sys.stdin)
rs = [r for r in data['runtimes'] if r['isAvailable'] and 'iOS' in r['name']]
rs.sort(key=lambda r: r['version'], reverse=True)
print(rs[0]['identifier']) if rs else sys.exit('no iOS runtime')
"
}

# cap_resolve_udid "Device Name" [runtime] -> echoes a (creating if needed) UDID.
cap_resolve_udid() {
	local name="$1"; local runtime="${2:-}"
	local udid
	udid=$(xcrun simctl list devices "$name" -j | python3 -I -c "
import json, sys
data = json.load(sys.stdin)
for _, devs in data['devices'].items():
    for d in devs:
        if d['name'] == '$name' and d.get('isAvailable', True):
            print(d['udid']); sys.exit(0)
" || true)
	if [ -z "$udid" ]; then
		[ -z "$runtime" ] && runtime="$(cap_pick_runtime)"
		local dtype
		dtype=$(xcrun simctl list devicetypes -j | python3 -I -c "
import json, sys
data = json.load(sys.stdin)
for dt in data['devicetypes']:
    if dt['name'] == '$name':
        print(dt['identifier']); sys.exit(0)
sys.exit('device type \"$name\" not found')
")
		udid=$(xcrun simctl create "$name" "$dtype" "$runtime")
	fi
	echo "$udid"
}

# Capacity slot from Hank's scheduler, held for the life of the calling script (freed within seconds of
# its exit, however it ends), so capture runs share one admission limit with Soren and agents
# (`hank status`). A limiter only: no Hank binary, CAP_NO_HANK=1 or no slot within CAP_HANK_WAIT seconds
# (default 3600) and the capture just runs.
cap_hank_slot() {
	[ -n "${CAP_HANK_SLOT:-}" ] || [ -n "${CAP_NO_HANK:-}" ] && return 0
	local bin="${HANK_BIN:-$CAPTURE_LIB_DIR/../hank/target/release/hank}"
	[ -x "$bin" ] || return 0
	local f="${TMPDIR:-/tmp}/.cap-hank-slot-$$" n=0
	: >"$f"
	"$bin" lease sim --wait "${CAP_HANK_WAIT:-3600}" -- sh -c "echo HANK_LEASED; while kill -0 $$ 2>/dev/null; do sleep 2; done" >"$f" 2>&1 &
	local pid=$!
	until grep -q HANK_LEASED "$f" 2>/dev/null; do
		if ! kill -0 "$pid" 2>/dev/null; then echo "  (no hank sim slot: $(tr '\n' ' ' <"$f"); capturing without one)" >&2; break; fi
		[ "$n" -gt 0 ] && [ $((n % 30)) -eq 0 ] && echo "  waiting for a hank sim slot ($(tr '\n' ' ' <"$f"))" >&2
		sleep 1; n=$((n + 1))
	done
	rm -f "$f"
	CAP_HANK_SLOT=1
}

cap_boot() {
	cap_hank_slot
	local udid="$1"
	local state
	state=$(xcrun simctl list devices -j | python3 -I -c "
import json, sys
data = json.load(sys.stdin)
for devs in data['devices'].values():
    for d in devs:
        if d['udid'] == '$udid':
            print(d['state']); sys.exit(0)
")
	if [ "$state" != "Booted" ]; then
		xcrun simctl boot "$udid"
		sleep 5
	fi
	# `bootstatus -b` waits until the device has finished booting; without it, a loaded Mac still reports
	# "Unable to lookup in current state: Shutdown" from the next simctl call.
	xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true
}

# ---------------------------------------------------------------------------
# Status bar
#
# These simulators are shared by ~20 apps, so a capture can inherit state from
# whatever ran on the device last. The dangerous one is the "back to <App>"
# breadcrumb: when an app is launched FROM another app (openURL, share sheet, a
# UI-test runner), iOS draws e.g. "◀ OtherApp" in the leading status-bar slot of
# the app being captured. That artifact has shipped into App Store screenshots.
#
# `simctl status_bar override` CANNOT clear it — there is no flag for it (see
# `xcrun simctl help status_bar`). Verified behaviour:
#   • override alone ............................. breadcrumb REMAINS
#   • terminate originating app, target running .. breadcrumb REMAINS
#   • terminate originating app + relaunch target  breadcrumb GONE
# So the originating app must be terminated BEFORE the target is launched.
# ---------------------------------------------------------------------------

# The clock the rig pins. Kept in one place so the capture and the verifier
# that checks the capture can never disagree.
CAP_STATUSBAR_TIME="${CAP_STATUSBAR_TIME:-9:41}"

# cap_running_apps UDID -> echoes bundle ids of running third-party apps.
cap_running_apps() {
	xcrun simctl spawn "$1" launchctl list 2>/dev/null \
		| awk '{print $3}' \
		| grep '^UIKitApplication:' \
		| sed 's/^UIKitApplication://; s/\[.*//' \
		| grep -v '^com\.apple\.' \
		| sort -u
}

# cap_terminate_foreign UDID [keep_bundle_id ...]
# Terminates every third-party app running on the device except the ones named.
# This is what actually removes the breadcrumb source. Cheap (usually a no-op)
# and safe: these are throwaway simulator app processes.
cap_terminate_foreign() {
	local udid="$1"; shift
	local keep=" $* "
	local bid killed=0
	while read -r bid; do
		[ -z "$bid" ] && continue
		case "$keep" in *" $bid "*) continue ;; esac
		xcrun simctl terminate "$udid" "$bid" >/dev/null 2>&1 || true
		killed=$((killed + 1))
		echo "  status-bar hygiene: terminated foreign app $bid" >&2
	done <<< "$(cap_running_apps "$udid")"
	[ "$killed" -gt 0 ] && sleep 1
	return 0
}

# App Store-clean status bar (9:41, full signal/battery).
#
# Also sweeps foreign apps off the device first — every rig already calls this
# right after boot and before install/launch, which is exactly the moment the
# breadcrumb source has to be cleared. Pass the app under capture so it is not
# killed out from under a rig that launched it early.
#
#   cap_clean_statusbar UDID [bundle_id_to_keep ...]
cap_clean_statusbar() {
	local udid="$1"; shift
	cap_terminate_foreign "$udid" "$@"
	cap_set_statusbar "$udid"
}

# Just the override, no process sweep (rarely what you want — see above).
cap_set_statusbar() {
	xcrun simctl status_bar "$1" override \
		--time "$CAP_STATUSBAR_TIME" --dataNetwork wifi --wifiMode active --wifiBars 3 \
		--cellularMode active --cellularBars 4 \
		--batteryState charged --batteryLevel 100 >/dev/null 2>&1 || true
}
cap_clear_statusbar() { xcrun simctl status_bar "$1" clear >/dev/null 2>&1 || true; }

# cap_verify_statusbar PNG  -> 0 clean, 1 contaminated
# OCRs the top strip and rejects anything that isn't the status bar we asked
# for. A rig that silently emits a bad artifact is the real failure mode, so
# this runs on every capture by default.
#
# Escape hatches (per app, via env):
#   CAP_STATUSBAR_GUARD=0            disable entirely
#   CAP_STATUSBAR_ALLOW="Foo,Bar"    extra literal tokens to accept
#   CAP_STATUSBAR_STRIP=0.06         fraction of height scanned
#   CAP_APP_NAME="MyApp"            this app's display name. iPadOS prints the
#                                    foreground app's own name in the status
#                                    bar — set this so only OTHER apps' names
#                                    are treated as leaks. Recommended for any
#                                    rig with an iPad leg.
cap_verify_statusbar() {
	local png="$1"
	[ "${CAP_STATUSBAR_GUARD:-1}" = "0" ] && return 0
	[ -f "$png" ] || return 0
	local guard="$CAPTURE_LIB_DIR/../hank/guest/ios/statusbar-guard.swift"
	[ -f "$guard" ] || return 0
	local args=(--quiet --time "$CAP_STATUSBAR_TIME" --strip "${CAP_STATUSBAR_STRIP:-0.06}")
	[ -n "${CAP_STATUSBAR_ALLOW:-}" ] && args+=(--allow "$CAP_STATUSBAR_ALLOW")
	[ -n "${CAP_APP_NAME:-}" ] && args+=(--app-name "$CAP_APP_NAME")
	cap_guard_bin >/dev/null || { swift "$guard" "$png" "${args[@]}"; return $?; }
	"$(cap_guard_bin)" "$png" "${args[@]}"
}

# Compiled guard, cached in TMPDIR. `swift file.swift` recompiles every call
# (~4.7s); the compiled binary runs in ~0.7s, which matters when a rig verifies
# a dozen frames. Falls back to interpreting if swiftc is unavailable.
cap_guard_bin() {
	local src="$CAPTURE_LIB_DIR/../hank/guest/ios/statusbar-guard.swift"
	# Never a shared temp dir: this binary gets executed.
	local cache="$HOME/Library/Caches/ark"
	local bin="$cache/statusbar-guard"
	mkdir -p -m 700 "$cache" || return 1
	if [ ! -x "$bin" ] || [ "$src" -nt "$bin" ]; then
		command -v swiftc >/dev/null 2>&1 || return 1
		swiftc -O "$src" -o "$bin" >/dev/null 2>&1 || return 1
	fi
	echo "$bin"
}

# cap_build_install UDID PROJECT SCHEME BUNDLE_ID DERIVED_DIR [SDK] [DEST_PLATFORM]
# Defaults target the iOS Simulator. For tvOS pass:
#   cap_build_install ... appletvsimulator "tvOS Simulator"
cap_build_install() {
	local udid="$1" project="$2" scheme="$3" bundle="$4" derived="$5"
	local sdk="${6:-iphonesimulator}" destplat="${7:-iOS Simulator}"
	# sdk "none" omits -sdk: an app with an embedded watch app builds the watch target for the
	# SAME sdk when it is forced, and the two collide ("Multiple commands produce …app").
	local sdkargs=(-sdk "$sdk"); [ "$sdk" = none ] && sdkargs=()
	mkdir -p "$derived"
	if ! xcodebuild -project "$project" -scheme "$scheme" ${sdkargs[@]+"${sdkargs[@]}"} \
		-destination "platform=$destplat,id=$udid" -configuration Debug \
		-derivedDataPath "$derived" CODE_SIGNING_ALLOWED=NO build \
		>"$derived/build.log" 2>&1; then
		echo "  build failed; tail of log:" >&2
		tail -40 "$derived/build.log" >&2
		return 1
	fi
	local app
	# CAP_APP_FILE=MyApp.app picks the app when the build also produces a watch app or extension bundles
	app=$(find "$derived/Build/Products" -maxdepth 2 -path "*iphonesimulator*" -name "${CAP_APP_FILE:-*.app}" | head -1)
	[ -z "$app" ] && { echo "  no .app produced" >&2; return 1; }
	# Another session's `simctl shutdown all` can land during the (long) build: boot again if so
	# (`bootstatus -b` boots a shut-down device and waits), and retry the install once.
	xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true
	xcrun simctl terminate "$udid" "$bundle" >/dev/null 2>&1 || true
	xcrun simctl uninstall "$udid" "$bundle" >/dev/null 2>&1 || true
	xcrun simctl install "$udid" "$app" || { xcrun simctl bootstatus "$udid" -b >/dev/null 2>&1 || true; xcrun simctl install "$udid" "$app"; }
}

# ---------------------------------------------------------------------------
# macOS — no simulator; build the real app, launch it, capture its window.
# Requires Screen Recording permission for the terminal running this.
# ---------------------------------------------------------------------------

# cap_mac_build PROJECT SCHEME DERIVED_DIR -> echoes the built .app path
cap_mac_build() {
	local project="$1" scheme="$2" derived="$3"
	mkdir -p "$derived"
	if ! xcodebuild -project "$project" -scheme "$scheme" -sdk macosx \
		-destination "platform=macOS" -configuration Debug \
		-derivedDataPath "$derived" CODE_SIGNING_ALLOWED=NO build \
		>"$derived/build.log" 2>&1; then
		echo "  mac build failed; tail of log:" >&2
		tail -40 "$derived/build.log" >&2
		return 1
	fi
	find "$derived/Build/Products" -maxdepth 2 -path "*iphonesimulator*" -name "*.app" | head -1
}

# cap_mac_launch APP_PATH [args...]   — open the app fresh
cap_mac_launch() {
	local app="$1"; shift
	open -n "$app" --args "$@" 2>/dev/null || open -n "$app"
}

# cap_mac_screenshot OWNER_NAME_OR_PID OUT_PATH [settle_seconds]
# Resolves the app's largest window and grabs it (no shadow).
cap_mac_screenshot() {
	local owner="$1" out="$2" settle="${3:-2.0}"
	mkdir -p "$(dirname "$out")"
	sleep "$settle"
	local wid
	wid=$(swift "$CAPTURE_LIB_DIR/mac-window-id.swift" "$owner" 2>/dev/null) || {
		echo "  could not find a window for $owner" >&2; return 1; }
	screencapture -o -x -l"$wid" "$out"
	echo "  → $(basename "$out") (window $wid)"
}

# cap_seed UDID BUNDLE_ID key value   /   cap_seed_bool UDID BUNDLE_ID key true|false
cap_seed()      { xcrun simctl spawn "$1" defaults write "$2" "$3" "$4"; }
cap_seed_bool() { xcrun simctl spawn "$1" defaults write "$2" "$3" -bool "$4"; }

# cap_launch UDID BUNDLE_ID [route] [routeFlag]
# Relaunches the app, optionally passing `-<routeFlag> <route>` (deep-link).
#
# Launches breadcrumb-free. A "back to <App>" breadcrumb can be inherited from
# whatever the device did last — including the app itself: a scene that opens a
# system picker (camera, share sheet, document picker) leaves inter-app state
# that the NEXT launch renders as "◀ <ThisApp>". Seen on a scene
# captured immediately after a camera scene.
#
# Rather than enumerate every trigger, this launches and then checks; a
# relaunch is what clears the breadcrumb, so retrying is the fix. If it is
# still dirty after the retries, cap_screenshot fails loudly.
cap_launch() {
	local udid="$1" bundle="$2" route="${3:-}" flag="${4:-}"
	local tries="${CAP_LAUNCH_RETRY:-2}" n=0
	# CAP_EXTRA_LAUNCH_ARGS: extra launch arguments appended verbatim (word-
	# split; tokens must be space-free). The localized-capture loops set it to
	# "$(cap_locale_args <locale>)" so per-rig blocks stay tiny.
	# shellcheck disable=SC2206
	local extra=(${CAP_EXTRA_LAUNCH_ARGS:-})
	while :; do
		xcrun simctl terminate "$udid" "$bundle" >/dev/null 2>&1 || true
		sleep 0.4
		if [ -n "$route" ] && [ -n "$flag" ]; then
			xcrun simctl launch "$udid" "$bundle" "-$flag" "$route" ${extra[@]+"${extra[@]}"} >/dev/null
		else
			xcrun simctl launch "$udid" "$bundle" ${extra[@]+"${extra[@]}"} >/dev/null
		fi
		[ "$n" -ge "$tries" ] && return 0
		[ "${CAP_STATUSBAR_GUARD:-1}" = "0" ] && return 0
		# Cheap probe: is the status bar clean before we invest the settle time?
		sleep 1.2
		local probe="${TMPDIR:-/tmp}/.cap-launch-probe-$$.png"
		xcrun simctl io "$udid" screenshot "$probe" >/dev/null 2>&1 || return 0
		if cap_verify_statusbar "$probe" >/dev/null 2>&1; then
			rm -f "$probe"; return 0
		fi
		rm -f "$probe"
		n=$((n + 1))
		echo "  status-bar hygiene: breadcrumb after launch — relaunching ($n/$tries)" >&2
		sleep 1
	done
}

# ---- localized captures ----------------------------------------------------
# The Big-8 listing locales (ASC codes). Rigs that support
# localized captures loop these when CAP_LOCALES is set ("big8" or a space
# list) and write into <rawKey>/<locale>/ beside the base en-US frames —
# the creative-assets renderer picks those up for each locale's variants.
CAP_BIG8_LOCALES="de-DE fr-FR es-ES it ja ko pt-BR zh-Hans"

# cap_locale_args <asc-locale> — the launch args that render the app in that
# locale: -AppleLanguages (lang) -AppleLocale ll_RR. Tokens contain no
# spaces, so callers can word-split the output straight into simctl launch.
cap_locale_args() {
	local l="$1" lang locale
	case "$l" in
		zh-Hans) lang="zh-Hans"; locale="zh_CN" ;;
		pt-BR)   lang="pt-BR";   locale="pt_BR" ;;
		it)      lang="it";      locale="it_IT" ;;
		ja)      lang="ja";      locale="ja_JP" ;;
		ko)      lang="ko";      locale="ko_KR" ;;
		*)       lang="${l%%-*}"; locale="${l//-/_}" ;;
	esac
	printf -- "-AppleLanguages (%s) -AppleLocale %s" "$lang" "$locale"
}

# cap_locales — expands CAP_LOCALES ("big8" → the Big-8 list; empty → nothing).
cap_locales() {
	case "${CAP_LOCALES:-}" in
		big8) echo "$CAP_BIG8_LOCALES" ;;
		*) echo "${CAP_LOCALES:-}" ;;
	esac
}

# cap_screenshot UDID OUT_PATH [settle_seconds]
# Verifies the status bar before accepting the frame. Returns non-zero on a
# leak so the calling rig (all of which run `set -e`) aborts instead of
# quietly writing an artifact that is headed for an App Store submission.
cap_screenshot() {
	local udid="$1" out="$2" settle="${3:-2.5}"
	mkdir -p "$(dirname "$out")"
	sleep "$settle"
	# CoreSimulator's screenshot service writes the file itself and has no TCC
	# grant for ~/Documents — it fails there with "Operation not permitted" and
	# the rig silently keeps STALE frames. Capture to TMPDIR, mv from this shell.
	local tmp="${TMPDIR:-/tmp}/.cap-shot-$$-$RANDOM.png"
	if ! xcrun simctl io "$udid" screenshot ${CAP_DISPLAY:+--display "$CAP_DISPLAY"} "$tmp" >/dev/null 2>&1; then
		echo "  ✗ $(basename "$out") — simctl screenshot failed" >&2
		return 1
	fi
	mv -f "$tmp" "$out"
	if ! cap_verify_statusbar "$out"; then
		# TRANSIENT states (an activity pill's elapsed counter flashing in the
		# clock slot, a not-yet-propagated override on a fresh scene) self-clear
		# in seconds; REAL leaks (a "back to <App>" breadcrumb) persist. One
		# settled retry separates the two — Blip's fr-FR leg died on a
		# one-frame "0:11" that never reproduced.
		echo "  … $(basename "$out") leak on first frame — retrying once" >&2
		sleep 4
		tmp="${TMPDIR:-/tmp}/.cap-shot-$$-$RANDOM.png"
		if xcrun simctl io "$udid" screenshot ${CAP_DISPLAY:+--display "$CAP_DISPLAY"} "$tmp" >/dev/null 2>&1; then
			mv -f "$tmp" "$out"
		fi
		if ! cap_verify_statusbar "$out"; then
			echo "  ✗ $(basename "$out") REJECTED — status bar leak (see above)" >&2
			echo "    Fix: terminate other apps on this device before launching," >&2
			echo "    e.g. cap_clean_statusbar \"\$UDID\" \"\$BUNDLE_ID\", then relaunch." >&2
			return 1
		fi
		echo "  ✓ transient cleared on retry" >&2
	fi
	echo "  → $(basename "$out")"
}

# ── iPhone Duo (two panels, one lit at a time) ───────────────────────────────
# The Duo simulator has a cover display (1398x2034) and an inner display
# (2007x2853); the fold posture decides which one is live, the other captures
# BLACK. Nothing in simctl/devicectl can fold or unfold it (SpringBoard's display
# tool service is entitlement-gated; the simulator refuses private entitlements),
# so posture is a precondition: cap_duo_require checks it and says exactly which
# way to flip it. Fold/unfold = Xcode's device hub toolbar. Batch captures BY
# posture so many apps need only two manual flips, not one per app.
# Slot: APP_IPHONE_DUO (both panels, either orientation) — see display-types.mjs.

# cap_duo_active <udid> -> "cover" | "inner" | "" (the panel that is lit)
cap_duo_active() {
	xcrun devicectl device info displays --device "$1" 2>/dev/null | python3 -I -c '
import re,sys
t=sys.stdin.read()
for blk in re.split(r"(?m)^\? \d+: ", t)[1:]:
    if "active: true" not in blk and "backlight is on" not in blk: continue   # newer OS builds: the lit panel is the one with its backlight on ("primary" stays on the cover)
    m=re.search(r"nativeSize: \(([\d.]+), ([\d.]+)\)", blk)
    if m: print("cover" if min(float(m.group(1)),float(m.group(2)))<1500 else "inner"); break
'
}

# cap_duo_display_uuid <udid> <cover|inner> -> simctl io display port UUID
cap_duo_display_uuid() {
	local want_w=2007; [ "$2" = cover ] && want_w=1398
	xcrun simctl io "$1" enumerate 2>/dev/null | python3 -I -c '
import re,sys
want=int(sys.argv[1]); t=sys.stdin.read()
for blk in re.split(r"(?m)^Port:", t):
    if "Display class: 0" in blk:
        w=re.search(r"Default width: (\d+)", blk)
        if w and int(w.group(1))==want:
            print(re.search(r"UUID: ([0-9A-F-]+)", blk).group(1)); break
' "$want_w"
}

# cap_duo_require <udid> <cover|inner> [wait-seconds] — gate on posture; export
# CAP_DISPLAY so cap_screenshot grabs the right panel. Fails with instructions.
cap_duo_require() {
	local udid="$1" want="$2" wait="${3:-0}" t=0 now
	while :; do
		now="$(cap_duo_active "$udid")"
		[ "$now" = "$want" ] && break
		[ "$t" -ge "$wait" ] && {
			echo "  ✗ iPhone Duo is showing its ${now:-unknown} panel; this leg needs the $want panel." >&2
			echo "    Flip it in Xcode's device hub toolbar (fold/unfold), then re-run." >&2
			return 1; }
		sleep 2; t=$((t+2))
	done
	CAP_DISPLAY="$(cap_duo_display_uuid "$udid" "$want")"; export CAP_DISPLAY
	[ -n "$CAP_DISPLAY" ] || { echo "  ✗ no display port found for the Duo $want panel" >&2; return 1; }
	echo "  Duo posture OK: $want ($CAP_DISPLAY)"
}

# cap_duo_sims — find the booted Duo simulators and sort them by posture. Sets
# DUO_COVER_UDID / DUO_INNER_UDID (empty when no sim shows that panel). Two Duo
# sims, one left folded (cover) and one unfolded (inner), let a rig capture BOTH
# panels with no flipping: pick the sim per leg with cap_duo_sim_for.
cap_duo_sims() {
	DUO_COVER_UDID=""; DUO_INNER_UDID=""
	local u p
	for u in $(xcrun simctl list devices booted -j 2>/dev/null | python3 -I -c '
import json,sys
for rt,ds in json.load(sys.stdin)["devices"].items():
    for d in ds:
        if d.get("state")=="Booted" and "Duo" in d.get("name",""): print(d["udid"])'); do
		p="$(cap_duo_active "$u")"
		case "$p" in
			cover) [ -z "$DUO_COVER_UDID" ] && DUO_COVER_UDID="$u" ;;
			inner) [ -z "$DUO_INNER_UDID" ] && DUO_INNER_UDID="$u" ;;
		esac
	done
	export DUO_COVER_UDID DUO_INNER_UDID
}

# cap_duo_sim_for <cover|inner> -> udid of the booted sim in that posture (fails with a
# message naming which sim to fold/unfold when it doesn't exist yet).
cap_duo_sim_for() {
	cap_duo_sims
	local u; [ "$1" = cover ] && u="$DUO_COVER_UDID" || u="$DUO_INNER_UDID"
	if [ -z "$u" ]; then
		echo "  ✗ no booted iPhone Duo is showing its $1 panel — boot two Duo sims and leave one folded, one unfolded." >&2
		return 1
	fi
	echo "$u"
}

# cap_duo_prepare <project> <scheme> <bundle> <derived-dir>
# Resolve the cover + inner sims (cap_duo_sims), pin light appearance + the 9:41
# status bar on both, build once, install the same .app on both. NEVER boots,
# reboots or shuts a Duo sim down: a reboot drops the unfolded posture.
# Sets DUO_COVER_UDID / DUO_INNER_UDID.
cap_duo_prepare() {
	local project="$1" scheme="$2" bundle="$3" derived="$4" sdk="${5:-iphonesimulator}"
	DUO_BUNDLE_ID="$bundle"; export DUO_BUNDLE_ID
	cap_duo_sim_for cover >/dev/null || return 1
	cap_duo_sim_for inner >/dev/null || return 1
	echo "  Duo cover=$DUO_COVER_UDID inner=$DUO_INNER_UDID"
	local u
	for u in "$DUO_COVER_UDID" "$DUO_INNER_UDID"; do
		xcrun simctl ui "$u" appearance light >/dev/null 2>&1 || true
		cap_clean_statusbar "$u" "$bundle"
	done
	echo "  Building…"
	cap_build_install "$DUO_COVER_UDID" "$project" "$scheme" "$bundle" "$derived" "$sdk" || return 1
	local app; app=$(find "$derived/Build/Products" -maxdepth 2 -path "*iphonesimulator*" -name "*.app" | head -1)
	xcrun simctl terminate "$DUO_INNER_UDID" "$bundle" >/dev/null 2>&1 || true
	xcrun simctl uninstall "$DUO_INNER_UDID" "$bundle" >/dev/null 2>&1 || true
	xcrun simctl install "$DUO_INNER_UDID" "$app"
}

# cap_duo_udid <cover|inner> -> that posture's sim udid (after cap_duo_prepare)
cap_duo_udid() { [ "$1" = cover ] && echo "$DUO_COVER_UDID" || echo "$DUO_INNER_UDID"; }

# cap_duo_shot <cover|inner> <out.png> [settle] — screenshot that panel. Re-checks
# posture first so a flipped sim fails loudly instead of saving a black frame.
cap_duo_shot() {
	local posture="$1" out="$2" settle="${3:-2.5}" u
	u="$(cap_duo_udid "$posture")"
	[ "$(cap_duo_active "$u")" = "$posture" ] || {
		echo "  ✗ Duo sim $u is no longer showing its $posture panel (rebooted/flipped?)" >&2; return 1; }
	# A failed or crashed launch leaves SpringBoard's home screen, which screenshots "successfully". Refuse unless the app's process is running.
	# (capture the list first: `… | grep -q` under the rigs' `set -o pipefail` reports failure on SIGPIPE
	# when grep exits at the first match, falsely flagging a running app as not running)
	if [ -n "${DUO_BUNDLE_ID:-}" ]; then
		local running_list; running_list="$(xcrun simctl spawn "$u" launchctl list 2>/dev/null || true)"
		if ! grep -q "UIKitApplication:${DUO_BUNDLE_ID}" <<<"$running_list"; then
			echo "  ✗ $(basename "$out") — ${DUO_BUNDLE_ID} is not running on the $posture sim (failed or crashed launch); not saving the home screen" >&2
			return 1
		fi
	fi
	CAP_DISPLAY="$(cap_duo_display_uuid "$u" "$posture")"; export CAP_DISPLAY
	cap_screenshot "$u" "$out" "$settle"
	local rc=$?; unset CAP_DISPLAY; return $rc
}

cap_teardown() {
	cap_clear_statusbar "$1"
	xcrun simctl terminate "$1" "$2" >/dev/null 2>&1 || true
}

# cap_grab_best <udid> <out.png> [settle] [window] [interval]
# For captures where the UI takes a variable, unknown time to become "ready"
# (e.g. an iMessage app expanding inside the real Messages app): sample frames
# across the whole window via `simctl io screenshot` (works headless, unlike
# XCUIScreen) and keep the LARGEST frame. Frame size is a reliable proxy for the
# fully-rendered/expanded state — it skips early/collapsed/black/loading frames,
# which is exactly the "it didn't finish getting ready before the grab" failure.
# Returns 0 if a non-trivial frame was kept, 1 otherwise.
cap_grab_best() {
	local udid="$1" out="$2" settle="${3:-12}" window="${4:-30}" interval="${5:-2}"
	mkdir -p "$(dirname "$out")"
	local tmp; tmp="$(mktemp -d)"
	[ "$settle" -gt 0 ] && sleep "$settle"
	local elapsed=0 n=0
	while [ "$elapsed" -lt "$window" ]; do
		xcrun simctl io "$udid" screenshot "$tmp/$n.png" >/dev/null 2>&1 || true
		n=$((n + 1)); sleep "$interval"; elapsed=$((elapsed + interval))
	done
	local best; best="$(ls -S "$tmp"/*.png 2>/dev/null | head -1)"
	if [ -n "$best" ] && [ "$(stat -f%z "$best" 2>/dev/null || echo 0)" -gt 40000 ]; then
		cp "$best" "$out"; rm -rf "$tmp"
		if ! cap_verify_statusbar "$out"; then
			echo "  ✗ $(basename "$out") REJECTED — status bar leak (see above)" >&2
			return 1
		fi
		return 0
	fi
	rm -rf "$tmp"; return 1
}

# VM mode (opt-in): CAP_VM=1 loads capture-vm.sh (functions only; nothing runs until a script calls
# cap_vm_enable in its macOS leg). Without CAP_VM nothing here is loaded and behaviour is unchanged.
if [ "${CAP_VM:-0}" = 1 ]; then
	# shellcheck disable=SC1091
	source "$CAPTURE_LIB_DIR/capture-vm.sh"
fi
