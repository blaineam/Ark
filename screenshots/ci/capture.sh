#!/usr/bin/env bash
#
# capture.sh <app dir> <leg...>: take an app's raw store screenshots on a CI Mac with the app's own capture script.
#
# The script and its scenes stay the app's (CAPTURE_CMD in .local-screenshots.conf, a leg is its argument: iphone, ipad, watch,
# mac, tv; iphone+watch for a script that takes both in one go). This prepares the machine around it: one fresh simulator per device on the newest system, started and calm before
# the first picture, and Pillow for the scripts that inspect their frames. It then refuses a set with holes, blanks or repeats.
#
#   CAP_LOCALES      listing languages besides the base one (default big8)
#   KEEP_BASE=true   take only the other languages and leave the base captures in the repository as they are: for text that is
#                    licensed to the owner and never reaches CI
#   SHOTS_PREBUILT   folder holding Build/Products of a finished simulator build (else the app's script compiles)
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
APP="$(cd "$1" && pwd)"; shift
cd "$APP"
export CAP_LOCALES="${CAP_LOCALES-big8}" SHOT_LOCALES="${SHOT_LOCALES:-}" SHOTS_LOG="${SHOTS_LOG:-${TMPDIR:-/tmp}/xcodebuild.log}"
if [ "${KEEP_BASE:-false}" = true ] && [ -z "$SHOT_LOCALES" ]; then
  SHOT_LOCALES="$CAP_LOCALES"; [ "$SHOT_LOCALES" = big8 ] && SHOT_LOCALES="de-DE fr-FR es-ES it ja ko pt-BR zh-Hans"
fi
[ -n "$SHOT_LOCALES" ] || unset SHOT_LOCALES

# shellcheck disable=SC1091
conf() { bash -c 'source ./.local-screenshots.conf >/dev/null; eval "printf \"%s\\n\" \"$1\""' _ "$1"; }
SHOTS="$(conf '${SCREENSHOTS_DIR:-screenshots}')"; CMD="$(conf '$CAPTURE_CMD')"
KEYS=(); while IFS= read -r k; do KEYS+=("$k"); done < <(conf '$(for d in "${DEVICES[@]}"; do echo "${d%%|*}"; done)')

python3 -m venv "${TMPDIR:-/tmp}/shots-venv"
export PATH="$HERE/bin:${TMPDIR:-/tmp}/shots-venv/bin:$PATH"
python3 -m pip install -q --disable-pip-version-check pillow
for t in xcodegen:xcodegen timeout:coreutils; do command -v "${t%:*}" >/dev/null || HOMEBREW_NO_AUTO_UPDATE=1 brew install -q "${t#*:}"; done

# One simulator per device, on the newest runtime that can host it. The machine's stock ones may sit on an older system.
fresh() { # <platform> <name> <device type>
  xcrun simctl list devices -j | python3 -I -c 'import json,sys
for ds in json.load(sys.stdin)["devices"].values():
    for d in ds:
        if d["name"] == sys.argv[1]: print(d["udid"])' "$2" | while read -r u; do xcrun simctl delete "$u"; done
  xcrun simctl list runtimes available -j | python3 -I -c 'import json,sys
r = [x for x in json.load(sys.stdin)["runtimes"] if x["platform"] == sys.argv[1] and x["isAvailable"]]
for x in sorted(r, key=lambda x: [int(n) for n in x["version"].split(".")], reverse=True): print(x["identifier"])' "$1" |
  while read -r rt; do
    if id="$(xcrun simctl create "$2" "$3" "$rt" 2>/dev/null)"; then echo "$2 on $rt" >&2; echo "$id"; break; fi
  done | grep . || { echo "::error::no $1 system here can run $2"; exit 1; }
}
calm() { # wait until the first boot's background work is over: three cores and a busy simulator give half-drawn screens
  local n=0 load
  while [ "$n" -lt 60 ]; do
    load="$(sysctl -n vm.loadavg | awk '{print int($2)}')"
    [ "$load" -lt 8 ] && break
    sleep 15; n=$((n + 1))
  done
  echo "load ${load:-?} after $((n * 15)) s"
}
sims=()
# shellcheck disable=SC2048
for leg in ${*//+/ }; do
  t=com.apple.CoreSimulator.SimDeviceType
  case "$leg" in
    iphone*) sims+=("$(fresh iOS 'iPhone 17 Pro Max' $t.iPhone-17-Pro-Max)") ;;
    ipad*)   sims+=("$(fresh iOS 'iPad Pro 13-inch (M5)' $t.iPad-Pro-13-inch-M5-12GB)") ;;
    watch*)  sims+=("$(fresh watchOS 'Apple Watch Series 11 (46mm)' $t.Apple-Watch-Series-11-46mm)") ;;
    tv*)     sims+=("$(fresh tvOS 'Apple TV 4K (3rd generation)' $t.Apple-TV-4K-3rd-generation-4K)") ;;
  esac
done

for k in "${KEYS[@]}"; do
  # shellcheck disable=SC2046
  [ -d "$SHOTS/$k" ] && find "$SHOTS/$k" $([ "${KEEP_BASE:-false}" = true ] && echo -mindepth 2) -name '*.png' -delete
done
i=0
for leg in "$@"; do
  echo "::group::$leg"
  mine=()
  for part in ${leg//+/ }; do
    case "$part" in iphone*|ipad*|watch*|tv*) ;; *) continue ;; esac
    u="${sims[$i]}"; i=$((i + 1)); mine+=("$u")
    xcrun simctl boot "$u" 2>/dev/null || true
    xcrun simctl bootstatus "$u" -b >/dev/null 2>&1 || true
    calm
  done
  rc=0; bash -c "$CMD \"\$1\"" _ "$leg" || rc=$?
  for u in ${mine[@]+"${mine[@]}"}; do xcrun simctl shutdown "$u" 2>/dev/null || true; done
  echo "::endgroup::"
  [ "$rc" = 0 ] || { echo "::error::$leg: the capture script stopped with $rc"; tail -40 "$SHOTS_LOG" 2>/dev/null; exit "$rc"; }
  found=0
  for k in "${KEYS[@]}"; do for part in ${leg//+/ }; do case "$k" in *"$part"*)
    n="$(find "$SHOTS/$k" -maxdepth 1 -name '*.png' 2>/dev/null | wc -l | tr -d ' ')"; found=$((found + n)); echo "$k: $n pictures in the base language"
    for d in "$SHOTS/$k"/*/; do
      l="$(basename "$d")"; [ "$l" = framed ] && continue
      m="$(find "$d" -maxdepth 1 -name '*.png' 2>/dev/null | wc -l | tr -d ' ')"
      # Uploading a language replaces its whole set, so a partial one would remove pictures from that listing.
      { [ "$m" = 0 ] || [ "$m" = "$n" ]; } || { echo "::error::$k $l has $m of $n pictures"; exit 1; }
    done ;;
  esac; done; done
  [ "$found" -gt 0 ] || { echo "::error::$leg: no pictures"; tail -40 "$SHOTS_LOG" 2>/dev/null; exit 1; }
done
python3 -I "$HERE/pictures.py" check "$SHOTS"
