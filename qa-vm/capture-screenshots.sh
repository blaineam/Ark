#!/bin/bash
# Capture app screenshots INSIDE the QA VM (nothing is launched or captured on this Mac).
#
#   capture-screenshots.sh --app <built .app on this host> --out <host dir> [options]
#
# Flow: (optional host build) -> rsync the .app to the SAME path in the guest -> set the guest display to a
# point size whose @2x pixels are an accepted Mac App Store size -> for each scene: relaunch the app in the
# guest's logged-in desktop session (launchctl asuser), wait, `screencapture` -> restore the display -> pull the
# PNGs back and print their pixel sizes. Needs the guest provisioned per README.md AND Screen Recording granted
# (README "Screen capture in the guest"); without it screencapture fails with "could not create image from display".
#
# Options
#   --app PATH          the .app (host path; synced to the same absolute path in the guest)   [required]
#   --out DIR           host folder for the PNGs                                              [required]
#   --scenes "a b c"    scene names, one capture each                                         (default: "shot")
#   --launch-args STR   args for `open --args`; "{scene}" is replaced per scene               (default: none)
#   --display WxH       guest point size, default 1280x800 (= 2560x1600 px @2x, an accepted App Store size). Set
#                       automatically by vmres.swift (no UTM step) and ALWAYS restored; fails if the guest has no such mode
#   --expect WxH        required pixel size of every PNG (default: 2x the --display size); a mismatch fails the run
#   --settle SEC        seconds after launch before capture (default 8)
#   --mode desktop|window  desktop (default): clean full-frame capture of the whole display after the guest is tidied
#                       (other apps quit, solid wallpaper, Dock auto-hidden, desktop icons hidden). window: one PNG per
#                       app window (screencapture -l <windowID> -o, no shadow); sizes are the windows', not --expect
#   --no-clean          skip the tidy-up (keep wallpaper/Dock/other apps) — desktop mode will then show them
#   --wallpaper HEX     solid desktop colour for the clean frame (default 14233c)
#   --window-size WxH   resize the app's front window before capture (Accessibility; --window-pos X,Y, default 80,80)
#   --window-layers any  window mode: also capture popovers/panels (layer > 0), not just normal windows
#   --env K=V           extra environment for the hook (repeatable), e.g. POPOVER_SCENES=remotes
#   --hook FILE         optional bash file run IN THE GUEST's desktop session before each capture, with $SCENE and
#                       $APP set (e.g. an osascript click that opens a menu-bar popover; needs Accessibility there)
#   --build-cmd STR     command run on the host first (e.g. an xcodebuild that produces --app)
#   --host/--user/--key  default SOREN_VM_HOST / SOREN_VM_USER / SOREN_VM_KEY (host autodiscovered on 192.168.64.x)
#
# For plain full-display captures (no hooks, no window mode) `hank shots` does the same through Hank: see
# hank/README.md "macOS guests".
# Exit: 0 ok, 2 usage, 3 capture/build failed, 75 VM unreachable.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"; SHARED="$(cd "$HERE/.." && pwd)"
APP=""; OUT=""; SCENES="shot"; LAUNCH=""; DISPLAY_WH="1280x800"; SETTLE=8; HOOK=""; BUILD=""; EXPECT=""; MODE=desktop; CLEAN=1; WALL=14233c; WSIZE=""; WPOS="80,80"; LAYERS=normal; HOOKENV=""
USER_="${SOREN_VM_USER:-soren}"; KEY="${SOREN_VM_KEY:-$HOME/.ssh/soren_vm_ed25519}"; HOST="${SOREN_VM_HOST:-}"
while [ $# -gt 0 ]; do case "$1" in
  --app) APP="$2"; shift 2;; --out) OUT="$2"; shift 2;; --scenes) SCENES="$2"; shift 2;;
  --launch-args) LAUNCH="$2"; shift 2;; --display) DISPLAY_WH="$2"; shift 2;; --settle) SETTLE="$2"; shift 2;; --expect) EXPECT="$2"; shift 2;; --mode) MODE="$2"; shift 2;; --no-clean) CLEAN=0; shift;; --wallpaper) WALL="$2"; shift 2;; --window-size) WSIZE="$2"; shift 2;; --window-pos) WPOS="$2"; shift 2;; --window-layers) LAYERS="$2"; shift 2;; --env) HOOKENV="$HOOKENV $(printf %q "$2")"; shift 2;;
  --hook) HOOK="$2"; shift 2;; --build-cmd) BUILD="$2"; shift 2;;
  --host) HOST="$2"; shift 2;; --user) USER_="$2"; shift 2;; --key) KEY="$2"; shift 2;;
  *) echo "unknown arg $1" >&2; exit 2;; esac; done
[ -n "$APP" ] && [ -n "$OUT" ] || { sed -n 2,26p "$0"; exit 2; }
W="${DISPLAY_WH%x*}"; H="${DISPLAY_WH#*x}"
[ -n "$EXPECT" ] || EXPECT="$((W*2))x$((H*2))"
SSH_OPTS=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
probe() { ssh "${SSH_OPTS[@]}" -o ConnectTimeout=4 "$USER_@$1" true 2>/dev/null; }

# 1. find the guest (explicit, else the Tart guest from ~/.soren/vm.json, else DHCP leases on the UTM bridge, probed with the key)
if [ -z "$HOST" ] && command -v tart >/dev/null; then
  TN="$(python3 -I -c 'import json,os;print(json.load(open(os.path.expanduser("~/.soren/vm.json"))).get("tartName",""))' 2>/dev/null)"
  [ -n "$TN" ] && { ip="$(tart ip "$TN" 2>/dev/null)"; [ -z "${SOREN_VM_USER:-}" ] && USER_=admin; [ -n "$ip" ] && probe "$ip" && HOST="$ip"; }
fi
if [ -z "$HOST" ]; then
  for ip in $(sed -n 's/.*ip_address=\(192\.168\.64\..*\)/\1/p' /var/db/dhcpd_leases 2>/dev/null | sort -r); do
    probe "$ip" && { HOST="$ip"; break; }
  done
fi
{ [ -n "$HOST" ] && probe "$HOST"; } || { echo "QA VM unreachable (set SOREN_VM_HOST; see qa-vm/README.md)" >&2; exit 75; }
G=("${SSH_OPTS[@]}" "$USER_@$HOST")
g() { ssh "${G[@]}" "$@"; }
echo "guest: $USER_@$HOST"

# 2. build (host)
if [ -n "$BUILD" ]; then echo "== host build"; bash -c "$BUILD" || { echo "host build failed" >&2; exit 3; }; fi
[ -d "$APP" ] || { echo "no app at $APP" >&2; exit 2; }

# One guest: take the same lock soren's VM mode uses, so a capture never overlaps a test run.
LOCK="${TMPDIR:-/tmp}/soren-vm.lock"
until mkdir "$LOCK" 2>/dev/null; do
  OWNER=$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["pid"])' "$LOCK/owner.json" 2>/dev/null)
  if [ -n "$OWNER" ] && ! kill -0 "$OWNER" 2>/dev/null; then rm -rf "$LOCK"; continue; fi
  echo "QA VM busy (pid ${OWNER:-?}) — waiting"; sleep 10
done
echo "{\"pid\":$$,\"at\":$(($(date +%s)*1000)),\"label\":\"capture-screenshots\"}" > "$LOCK/owner.json"

RUN="/Users/$USER_/qa/shots-$$"
DEV=/Applications/Xcode.app/Contents/Developer
ORIG=""
asuser() { g "sudo launchctl asuser \$(id -u) env DEVELOPER_DIR=$DEV $*"; }
PREFS=()   # "domain key" pairs tidied, with their original values in PREF_OLD_<n>
# Original value of a pref in the guest ("__none__" if unset), type-tagged, so cleanup can put it back exactly.
defsave() { local v t; v="$(g "defaults read $1 $2 2>/dev/null")"; t="$(g "defaults read-type $1 $2 2>/dev/null" | awk '{print $NF}')"
  PREFS+=("$1 $2 ${t:-none} ${v:-__none__}"); }
defrestore() { local d="$1" k="$2" t="$3" v="$4"
  if [ "$v" = "__none__" ]; then g "defaults delete $d $k" >/dev/null 2>&1
  else case "$t" in boolean) [ "$v" = 1 ] && v=true || v=false; g "defaults write $d $k -bool $v" ;; float) g "defaults write $d $k -float $v" ;; integer) g "defaults write $d $k -int $v" ;; *) g "defaults write $d $k '$v'" ;; esac >/dev/null 2>&1; fi; }
SAVED=""   # state captured before tidying, restored in cleanup
cleanup() {
  if [ -n "$SAVED" ]; then
    for kv in "${PREFS[@]}"; do defrestore $kv; done
    g "killall Dock Finder WindowManager" >/dev/null 2>&1
    [ -n "$WALL_WAS" ] && asuser /Users/$USER_/qa/tools/vmprep wallpaper set "'$WALL_WAS'" >/dev/null 2>&1
  fi
  [ -n "$ORIG" ] && asuser /Users/$USER_/qa/tools/vmres set ${ORIG% *} ${ORIG#* } >/dev/null 2>&1
  g "pkill -f '$APP/Contents/MacOS'; true" >/dev/null 2>&1
  rm -rf "$LOCK"
}
trap cleanup EXIT INT TERM

echo "== sync $APP"
g "mkdir -p '$(dirname "$APP")' $RUN /Users/$USER_/qa/tools" || exit 75
scp -q "${SSH_OPTS[@]}" "$SHARED/hank/guest/macos/vmres.swift" "$SHARED/hank/guest/macos/vmprep.swift" "$USER_@$HOST:qa/tools/" || exit 75
g "cd ~/qa/tools && { [ vmres -nt vmres.swift ] || DEVELOPER_DIR=$DEV xcrun swiftc -O vmres.swift -o vmres; } && { [ vmprep -nt vmprep.swift ] || DEVELOPER_DIR=$DEV xcrun swiftc -O vmprep.swift -o vmprep; }" >/dev/null 2>&1 || { echo "could not compile vmres in the guest" >&2; exit 3; }
RAPP="$(printf '%q' "$APP")"   # the remote side re-parses the path (spaces)
rsync -a --delete -e "ssh ${SSH_OPTS[*]}" "$APP/" "$USER_@$HOST:$RAPP/" || { echo "rsync failed" >&2; exit 3; }

# 3. display + capture, inside the guest's desktop session
ORIG="$(asuser /Users/$USER_/qa/tools/vmres get 2>/dev/null | sed -n 's/^\([0-9]*\)x\([0-9]*\) pts.*/\1 \2/p')"
echo "== guest display: ${ORIG:-?} -> ${W}x${H} points"
asuser /Users/$USER_/qa/tools/vmres set "$W" "$H" || { echo "the guest has no ${W}x${H} @2x display mode (vmres list)" >&2; exit 3; }
sleep 3
[ -n "$HOOK" ] && scp -q "${SSH_OPTS[@]}" "$HOOK" "$USER_@$HOST:$RUN/hook.sh"

TOOLS=/Users/$USER_/qa/tools
if [ "$CLEAN" = 1 ]; then
  echo "== tidy guest desktop"
  defsave com.apple.dock autohide; defsave com.apple.dock autohide-delay; defsave com.apple.dock autohide-time-modifier
  defsave com.apple.finder CreateDesktop; defsave com.apple.WindowManager StandardHideWidgets
  defsave com.apple.WindowManager EnableStandardClickToShowDesktop
  WALL_WAS="$(asuser $TOOLS/vmprep wallpaper get 2>/dev/null)"
  WALLPNG="$(mktemp "${TMPDIR:-/tmp}/soren-wall.XXXXXX")" || exit 3
  python3 -I -c "
import zlib,struct,sys
c=sys.argv[1]; r,g_,b=[int(c[i:i+2],16) for i in (0,2,4)]
w=h=64; raw=b''.join(b'\\x00'+bytes([r,g_,b])*w for _ in range(h))
def ch(t,d): x=struct.pack('>I',len(d))+t+d; return x+struct.pack('>I',zlib.crc32(t+d)&0xffffffff)
open(sys.argv[2],'wb').write(b'\\x89PNG\\r\\n\\x1a\\n'+ch(b'IHDR',struct.pack('>IIBBBBB',w,h,8,2,0,0,0))+ch(b'IDAT',zlib.compress(raw))+ch(b'IEND',b''))" "$WALL" "$WALLPNG"
  scp -q "${SSH_OPTS[@]}" "$WALLPNG" "$USER_@$HOST:qa/tools/wall.png"
  rm -f "$WALLPNG"
  SAVED=1
  g "defaults write com.apple.dock autohide -bool true; defaults write com.apple.dock autohide-delay -float 0; defaults write com.apple.dock autohide-time-modifier -float 0; defaults write com.apple.finder CreateDesktop -bool false; defaults write com.apple.WindowManager StandardHideWidgets -bool true; defaults write com.apple.WindowManager EnableStandardClickToShowDesktop -bool false; killall Dock Finder WindowManager"
  asuser $TOOLS/vmprep wallpaper set $TOOLS/wall.png
  sleep 4
fi
FAIL=0; i=0
for SCENE in $SCENES; do
  i=$((i+1)); printf -v N "%02d" "$i"
  ARGS="${LAUNCH//\{scene\}/$SCENE}"
  echo "== scene $SCENE"
  g "pkill -f '$APP/Contents/MacOS'; true"; sleep 1
  asuser caffeinate -u -t 2 >/dev/null 2>&1
  asuser open -n "'$APP'" ${ARGS:+--args $ARGS}
  sleep "$SETTLE"
  PID="$(g "pgrep -n -f '$APP/Contents/MacOS'")"
  [ -n "$PID" ] || { echo "   ✗ the app did not start in the guest"; FAIL=1; continue; }
  [ "$CLEAN" = 1 ] && asuser $TOOLS/vmprep quit-others "$PID" | sed 's/^/   /'
  [ -n "$WSIZE" ] && asuser $TOOLS/vmprep place "$PID" "${WSIZE%x*}" "${WSIZE#*x}" "${WPOS%,*}" "${WPOS#*,}" | sed 's/^/   /'
  asuser $TOOLS/vmprep activate "$PID" >/dev/null 2>&1; sleep 1   # active (colour) title bar, not the greyed inactive look
  [ -n "$HOOK" ] && g "sudo launchctl asuser \$(id -u) env SCENE='$SCENE' APP='$APP' PID='$PID' TOOLS='$TOOLS' $HOOKENV bash $RUN/hook.sh" 2>&1 | sed 's/^/   hook: /'
  sleep 1
  # macOS may raise a Screen Recording consent dialog (UserNotificationCenter, "Allow"); press it before and after capture.
  dismiss() { asuser $TOOLS/vmprep ax-click '^Allow' "${1:-3}" >/dev/null 2>&1; }
  dismiss 2
  if [ "$MODE" = window ]; then
    k=0
    for WID in $(asuser $TOOLS/vmprep windows "$PID" $([ "$LAYERS" = any ] && echo any) | awk '{print $1}'); do
      k=$((k+1))
      asuser screencapture -x -o -l "$WID" -t png "$RUN/$N-$SCENE-w$k.png" 2>&1 | sed 's/^/   /'
    done
    dismiss 1
    [ "$k" -gt 0 ] || { echo "   ✗ no on-screen windows for the app (menu-bar popovers need a --hook that opens them)"; FAIL=1; }
  else
    for try in 1 2 3; do
      ( dismiss 6 ) &   # catches a dialog raised BY this capture (it can sit in the frame until pressed)
      asuser screencapture -x -t png "$RUN/$N-$SCENE.png" 2>&1 | sed 's/^/   /'
      wait; sleep 1
      if asuser $TOOLS/vmprep windows-all | grep -q UserNotificationCenter; then dismiss 3; echo "   (consent dialog was up, re-capturing)"; else break; fi
    done
    g "test -s $RUN/$N-$SCENE.png" || { echo "   ✗ capture failed (Screen Recording not granted in the guest? see README)"; FAIL=1; }
  fi
done

# 4. pull back, tidy the guest (keep the last few run dirs)
mkdir -p "$OUT"
rsync -a -e "ssh ${SSH_OPTS[*]}" --include='*.png' --exclude='*' "$USER_@$HOST:$RUN/" "$OUT/" 2>/dev/null
g "rm -rf $RUN; cd ~/qa && ls -1dt shots-* 2>/dev/null | tail -n +4 | xargs -I{} rm -rf {}; true" >/dev/null 2>&1
for f in "$OUT"/*.png; do
  [ -f "$f" ] || continue
  DIM="$(sips -g pixelWidth -g pixelHeight "$f" | awk '/pixelWidth/{w=$2} /pixelHeight/{h=$2} END{print w"x"h}')"
  if [ "$MODE" = window ]; then echo "$(basename "$f"): $DIM px"
  elif [ "$DIM" = "$EXPECT" ]; then echo "$(basename "$f"): $DIM px ✓"; else echo "$(basename "$f"): $DIM px ✗ (expected $EXPECT)"; FAIL=1; fi
done
[ $FAIL = 0 ] || exit 3
