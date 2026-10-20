#!/usr/bin/env bash
#
# capture-vm.sh — VM mode for the macOS capture path of capture-lib.sh.
#
# Opt-in: CAP_VM=1 (capture-lib.sh sources this file only then; without CAP_VM nothing here is loaded).
# macOS capture scripts launch the real app, change the display/wallpaper/Dock/defaults and grab windows,
# all on the user's own Mac. In VM mode every one of those happens in the QA VM's logged-in desktop
# session (ssh + `sudo launchctl asuser`); only the PNGs come back, to the host paths the script already
# uses, so host-side framing (window-on-gradient etc.) keeps working unchanged.
#
# How: cap_vm_enable defines shell functions that shadow the host-touching commands
#   osascript defaults killall pkill pgrep shortcuts caffeinate cliclick open screencapture swift
# and forward them to the guest. A script keeps its own flow; it only needs
#   cap_vm_bin <host binary>   for a direct `"$APP/Contents/MacOS/X" args &` launch (returns a wrapper path)
#   cap_vm_sh  <cmd…>          for anything else that must run in the guest's desktop session
#   cap_vm_enabled             to branch around the few lines that cannot be shadowed (host files, CGEvents)
#
# FAIL CLOSED: VM unreachable / command shape that cannot be forwarded safely (`open` of a host document,
# `screencapture` without a file, osascript script files, unknown swift forms) -> abort, never the host.
#
# Safety: one guest, one user. cap_vm_enable takes the Soren VM lock ($TMPDIR/soren-vm.lock, so it queues
# behind Soren test runs and qa-vm/capture-screenshots.sh) and starts a detached watchdog that owns the lock.
# When the capture script's process ends — normally, on failure, Ctrl-C or kill -9 — the watchdog restores
# the guest (preference domains, Dock/Finder, display mode, wallpaper), kills the apps it launched, removes
# its scratch dir and only then releases the lock.
#
# Env: CAP_VM=1 enable | SOREN_VM_HOST/USER/KEY like Soren | CAP_VM_DOMAINS="com.x.App …" extra pref
# domains to snapshot/restore | CAP_VM_KEEP_GUEST=1 skip the final restore (debugging only).
# Needs the guest provisioned per qa-vm/README.md (Screen Recording granted for screencapture).

CAP_VM_ACTIVE=0
_CVM_DIR_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
_CVM_QA="$(cd "$_CVM_DIR_LIB/../qa-vm" && pwd)"

cap_vm_enabled() { [ "${CAP_VM_ACTIVE:-0}" = 1 ]; }

_cvm_die() { echo "✗ CAP_VM: $1" >&2; kill -TERM "$$" 2>/dev/null; exit "${2:-3}"; }  # $$ = the capture script even inside $(…)

# ---- plumbing ---------------------------------------------------------------------------------
_cvm_ssh()   { ssh "${_CVM_SSH[@]}" "$@"; }          # forwards stdin
_cvm_ssh_n() { ssh -n "${_CVM_SSH[@]}" "$@"; }       # no stdin
_cvm_q() { local a o=""; for a in "$@"; do o+=" $(printf %q "$a")"; done; printf %s "$o"; }

# run argv in the guest's logged-in desktop session
_cvm_user()    { _cvm_ssh_n "sudo launchctl asuser \$(id -u) env DEVELOPER_DIR=$_CVM_DEV$(_cvm_q "$@")"; }
_cvm_user_in() { _cvm_ssh   "sudo launchctl asuser \$(id -u) env DEVELOPER_DIR=$_CVM_DEV$(_cvm_q "$@")"; }

cap_vm_sh() { cap_vm_enabled || _cvm_die "cap_vm_sh called without cap_vm_enable"; _cvm_user "$@"; }

# absolute host path (no symlink resolution of the leaf)
_cvm_abs() { local p="$1" d b; case "$p" in /*) ;; *) p="$PWD/$p";; esac
  d="$(cd "$(dirname "$p")" 2>/dev/null && pwd)" || { printf %s "$p"; return; }; b="$(basename "$p")"
  if [ "$d" = / ]; then printf '/%s' "$b"; else printf '%s/%s' "$d" "$b"; fi; }
# host path -> guest path: /tmp paths are the same in the guest; others are mapped under ~/qa/capvm/apps
_cvm_gpath() { local p; p="$(_cvm_abs "$1")"
  case "$p" in /tmp/*|/private/tmp/*) printf %s "$p";;
    *) printf '%s/apps/%s/%s' "$_CVM_GQA" "$(printf %s "$(dirname "$p")" | shasum | cut -c1-8)" "$(basename "$p")";; esac; }

# sync a host file/dir to its guest path (once per content stamp), echo the guest path
_cvm_push() {
  local h g stamp; h="$(_cvm_abs "$1")"; g="$(_cvm_gpath "$h")"
  stamp="$(stat -f '%m:%z' "$h" 2>/dev/null)-$(find "$h" -type f 2>/dev/null | wc -l | tr -d ' ')-$(find "$h" -type f -exec stat -f %m {} + 2>/dev/null | sort -n | tail -1)"
  if ! grep -qxF "$h|$stamp" "$_CVM_STATE/pushed" 2>/dev/null; then
    _cvm_ssh_n "mkdir -p $(printf %q "$(dirname "$g")")" || _cvm_die "guest mkdir failed"
    if [ -d "$h" ]; then
      rsync -a --delete -e "ssh ${_CVM_SSH_RSYNC[*]}" "$h/" "$_CVM_TARGET:$(printf %q "$g")/" >/dev/null || _cvm_die "rsync of $h to the guest failed"
    else
      rsync -a -e "ssh ${_CVM_SSH_RSYNC[*]}" "$h" "$_CVM_TARGET:$(printf %q "$g")" >/dev/null || _cvm_die "rsync of $h to the guest failed"
    fi
    echo "$h|$stamp" >> "$_CVM_STATE/pushed"
    case "$h" in *.app) echo "$g" >> "$_CVM_STATE/apps";; esac
  fi
  printf %s "$g"
}

# an absolute argument that exists on the host (file/dir) is synced and rewritten to its guest path
_cvm_map_args() { # -> _CVM_MAPPED array
  _CVM_MAPPED=(); local a
  for a in "$@"; do
    if [ "${a#/}" != "$a" ] && [ "$a" != / ] && [ -e "$a" ]; then _CVM_MAPPED+=("$(_cvm_push "$a")"); else _CVM_MAPPED+=("$a"); fi
  done
}

# ---- shadowed commands ------------------------------------------------------------------------
_cvm_define_shims() {
  osascript() {
    local a prev="" has_e=0 stray=0
    for a in "$@"; do
      if [ "$prev" = -e ]; then :; elif [ "$a" = -e ]; then has_e=1; elif [ "${a#-}" = "$a" ]; then stray=1; fi
      prev="$a"
    done
    [ "$stray" = 0 ] || _cvm_die "osascript with a script file/extra args is not forwarded (fail closed): $*"
    if [ "$has_e" = 1 ]; then _cvm_user /usr/bin/osascript "$@"; else _cvm_user_in /usr/bin/osascript "$@"; fi
  }
  # plain ssh, NOT asuser: writes made under `launchctl asuser` do not reach the Dock/WindowManager (widgets stay)
  defaults()   { _cvm_ssh_n "/usr/bin/defaults$(_cvm_q "$@")"; }
  killall()    { _cvm_user /usr/bin/killall "$@"; }
  pkill()      { _cvm_user /usr/bin/pkill "$@"; }
  pgrep()      { _cvm_user /usr/bin/pgrep "$@"; }
  shortcuts()  { _cvm_user /usr/bin/shortcuts "$@"; }
  caffeinate() { _cvm_user /usr/bin/caffeinate "$@"; }
  cliclick()   { _cvm_user cliclick "$@"; }
  screencapture() {
    local out="" a args=() last="${!#}" n i=0 gout
    case "$last" in *.png|*.jpg|*.jpeg|*.pdf|*.tif|*.tiff|*.gif) out="$last";; esac
    [ -n "$out" ] || _cvm_die "screencapture without an output file is not forwarded (fail closed): $*"
    n=$(( $# - 1 )); gout="$_CVM_GRUN/cap-$RANDOM$RANDOM.${out##*.}"
    for a in "$@"; do i=$((i+1)); [ "$i" -le "$n" ] && args+=("$a"); done
    cap_vm_dismiss_prompts
    ( _cvm_user "$_CVM_GQA/tools/vmprep" ax-click "^Allow$" 6 >/dev/null 2>&1 ) & local dpid=$!   # a consent raised BY this capture
    _cvm_user /usr/sbin/screencapture ${args[@]+"${args[@]}"} "$gout"; local rc=$?
    wait "$dpid"; cap_vm_dismiss_prompts
    [ "$rc" = 0 ] || return $rc
    mkdir -p "$(dirname "$out")"
    scp -q "${_CVM_SCP[@]}" "$_CVM_TARGET:$gout" "$out" 2>/dev/null || { rm -f "$out"; return 1; }
    _cvm_ssh_n "rm -f $(printf %q "$gout")" >/dev/null 2>&1
    return 0
  }
  open() {
    local a seen_args=0 out=()
    while [ $# -gt 0 ]; do a="$1"; shift
      if [ "$a" = --args ]; then seen_args=1; out+=("$a"); continue; fi
      if [ "$seen_args" = 1 ]; then _cvm_map_args "$a"; out+=("${_CVM_MAPPED[0]}"); continue; fi
      case "$a" in
        -*) out+=("$a");;
        *) if [ -e "$a" ]; then
             case "$a" in
               *.app|*.app/) out+=("$(_cvm_push "${a%/}")");;
               *) _cvm_die "open of a host document is not forwarded (fail closed): $a";;
             esac
           else out+=("$a"); fi;;
      esac
    done
    _cvm_user /usr/bin/open ${out[@]+"${out[@]}"}
  }
  swift() {
    local first="${1:-}" g
    case "$first" in
      -) shift; _cvm_user_in /usr/bin/swift - "$@";;
      *.swift)
        case "$(basename "$first")" in
          window-on-gradient.swift) command swift "$@";;   # pure compositing of host PNGs
          *) shift; g="$(_cvm_push "$first")"; _cvm_map_args "$@"; _cvm_user /usr/bin/swift "$g" ${_CVM_MAPPED[@]+"${_CVM_MAPPED[@]}"};;
        esac;;
      *) _cvm_die "swift invocation not forwarded (fail closed): $*";;
    esac
  }
}

# ---- cap_vm_bin: wrapper that runs a host-path binary inside the guest ------------------------
# CAP_VM_ENV="HAVEN_DEMO HAVEN_TAB …" names environment variables forwarded to the guest process (they are read from the
# caller's environment when the wrapper runs; `open` and plain ssh would drop them).
# for `"$APP/Contents/MacOS/X" args >/dev/null 2>&1 &`: use  EXEC="$(cap_vm_bin "$EXEC")". Without VM mode returns the path unchanged.
cap_vm_bin() {
  cap_vm_enabled || { printf %s "$1"; return; }
  local host app g w
  host="$(_cvm_abs "$1")"; app="${host%%.app/*}.app"
  case "$host" in *.app/*) ;; *) _cvm_die "cap_vm_bin: $host is not inside a .app";; esac
  g="$(_cvm_push "$app")"
  w="$_CVM_STATE/bin-$(printf %s "$host" | shasum | cut -c1-8).sh"
  cat > "$w" <<WRAP
#!/usr/bin/env bash
source "$_CVM_DIR_LIB/capture-vm.sh"
source "$_CVM_STATE/env.sh"
_cvm_map_args "\$@"
_ev=""; for _n in ${CAP_VM_ENV:-}; do [ -n "\${!_n+x}" ] && _ev+=" \$(printf %q "\$_n=\${!_n}")"; done
exec ssh "\${_CVM_SSH[@]}" "sudo launchctl asuser \\\$(id -u) env DEVELOPER_DIR=\$_CVM_DEV\$_ev $(printf %q "$g/${host#"$app"/}")\$(_cvm_q "\${_CVM_MAPPED[@]}")"
WRAP
  chmod +x "$w"; printf %s "$w"
}

# Press away system prompts in the guest before a capture: privacy requests are DENIED ("Don't Allow"),
# the periodic Screen Recording consent is allowed ("Allow"). Never a data-access grant.
cap_vm_dismiss_prompts() {
  cap_vm_enabled || return 0
  _cvm_user "$_CVM_GQA/tools/vmprep" ax-click "^Don.t Allow$" 2 >/dev/null 2>&1
  _cvm_user "$_CVM_GQA/tools/vmprep" ax-click "^Allow$" 3 >/dev/null 2>&1
  return 0
}

# cap_vm_adhoc_copy SRC.app DEST.app — a copy of a provisioned/signed build that the guest will run. The guest has no
# provisioning profile, so AMFI kills a build signed with restricted entitlements ("No matching profile found"). The copy
# drops the profile and the profile-bound entitlements (application-identifier, com.apple.developer.*, keychain/app groups)
# and is ad-hoc signed; sandbox/network/user-selected-file entitlements stay. Host-side file work on a copy in /tmp only.
cap_vm_adhoc_copy() {
  local src="$1" dest="$2" ent
  rm -rf "$dest"; ditto --norsrc --noextattr --noacl "$src" "$dest" || _cvm_die "ditto of $src failed"
  rm -f "$dest/Contents/embedded.provisionprofile"
  ent="$(mktemp /tmp/capvm-ent.XXXXXX)"
  codesign -d --entitlements - --xml "$src" 2>/dev/null | python3 -I -c '
import sys, plistlib
raw = sys.stdin.buffer.read()
try: d = plistlib.loads(raw[raw.index(b"<?xml"):])
except Exception: d = {}
drop = ("com.apple.developer.", "com.apple.application-identifier", "keychain-access-groups", "com.apple.security.application-groups", "com.apple.security.get-task-allow")
print(plistlib.dumps({k: v for k, v in d.items() if not k.startswith(drop) and k not in drop}).decode())' > "$ent"
  codesign --force --deep --sign - --entitlements "$ent" "$dest" >/dev/null 2>&1 || { rm -f "$ent"; _cvm_die "ad-hoc signing of $dest failed"; }
  rm -f "$ent"; printf %s "$dest"
}

# cap_vm_tool NAME SRC.swift WRAPPER — compile a Swift helper IN the guest and write WRAPPER, a host script that runs it
# there (so a script that calls "$WORK/bin/NAME args" keeps working). If the last argument ends in .png the helper writes
# it in the guest and the file is pulled back to that host path. For helpers that query/drive the guest's desktop
# session (window lists, ScreenCaptureKit, consent-dialog probes); pure host-file helpers should stay on the host.
cap_vm_tool() {
  cap_vm_enabled || _cvm_die "cap_vm_tool called without cap_vm_enable"
  local name="$1" src="$2" wrapper="$3" gdir="$_CVM_GQA/tools/cap"
  _cvm_ssh_n "mkdir -p $gdir" || _cvm_die "guest mkdir failed"
  scp -q "${_CVM_SCP[@]}" "$src" "$_CVM_TARGET:$gdir/$name.swift" || _cvm_die "scp of $src failed"
  _cvm_ssh_n "cd $gdir && DEVELOPER_DIR=$_CVM_DEV xcrun swiftc -O $name.swift -o $name" >/dev/null 2>&1 || _cvm_die "could not compile helper $name in the guest"
  mkdir -p "$(dirname "$wrapper")"
  cat > "$wrapper" <<WRAP
#!/usr/bin/env bash
source "$_CVM_DIR_LIB/capture-vm.sh"
source "$_CVM_STATE/env.sh"
args=("\$@"); out=""
if [ \$# -gt 0 ]; then last="\${args[\$#-1]}"; case "\$last" in *.png) out="\$last"; args[\$#-1]="$_CVM_GRUN/tool-\$\$.png";; esac; fi
_cvm_user "$gdir/$name" \${args[@]+"\${args[@]}"}; rc=\$?
if [ -n "\$out" ] && [ \$rc = 0 ]; then scp -q "\${_CVM_SCP[@]}" "\$_CVM_TARGET:$_CVM_GRUN/tool-\$\$.png" "\$out" || rc=1; _cvm_ssh_n "rm -f $_CVM_GRUN/tool-\$\$.png" >/dev/null 2>&1; fi
exit \$rc
WRAP
  chmod +x "$wrapper"
}

# Clean desktop for a full-frame capture: Dock auto-hidden, no desktop icons, no desktop widgets. Same
# defaults as qa-vm/capture-screenshots.sh's tidy step (all restored by the watchdog's domain import).
# Call again after any display-mode change (a resolution switch brings the Dock and widgets back).
cap_vm_tidy_desktop() {
  cap_vm_enabled || _cvm_die "cap_vm_tidy_desktop called without cap_vm_enable"
  _cvm_ssh_n 'defaults write com.apple.dock autohide -bool true; defaults write com.apple.dock autohide-delay -float 0; defaults write com.apple.dock autohide-time-modifier -float 0; defaults write com.apple.finder CreateDesktop -bool false; defaults write com.apple.WindowManager StandardHideWidgets -bool true; defaults write com.apple.WindowManager EnableStandardClickToShowDesktop -bool false; killall Dock Finder WindowManager' >/dev/null 2>&1
  sleep 4
}

# pointer move in the guest (the pointer is not imaged by `screencapture -x`; wakes auto-hiding controls)
cap_vm_mouse_move() { # x y — top-left points
  _cvm_user_in /usr/bin/swift - "$1" "$2" <<'SW' >/dev/null 2>&1
import CoreGraphics; import Foundation
let x = Double(CommandLine.arguments[1]) ?? 0, y = Double(CommandLine.arguments[2]) ?? 0
for (dx, dy) in [(0.0,0.0),(8.0,8.0),(0.0,0.0),(4.0,-4.0),(0.0,0.0)] {
  CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: CGPoint(x: x+dx, y: y+dy), mouseButton: .left)?.post(tap: .cghidEventTap)
  Thread.sleep(forTimeInterval: 0.05)
}
SW
}

# ---- enable ----------------------------------------------------------------------------------
_CVM_DOMAINS_BASE="com.apple.dock com.apple.finder com.apple.WindowManager com.apple.menuextra.clock com.apple.systemuiserver com.apple.controlcenter NSGlobalDomain"

cap_vm_enable() {
  [ "${CAP_VM_ACTIVE:-0}" = 1 ] && return 0
  local user key host ip
  user="${SOREN_VM_USER:-soren}"; key="${SOREN_VM_KEY:-$HOME/.ssh/soren_vm_ed25519}"; host="${SOREN_VM_HOST:-}"
  [ -f "$key" ] || _cvm_die "no VM key at $key (see qa-vm/README.md)" 75
  local base=(-i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=6 -o StrictHostKeyChecking=accept-new)
  _cvm_probe() { ssh "${base[@]}" -o ConnectTimeout=4 "$user@$1" true 2>/dev/null; }
  if [ -z "$host" ] && [ -f "$HOME/.soren/vm-host" ]; then ip="$(tr -d ' \n' < "$HOME/.soren/vm-host")"; _cvm_probe "$ip" && host="$ip"; fi
  if [ -z "$host" ]; then
    for ip in $(sed -n 's/.*ip_address=\(192\.168\.64\..*\)/\1/p' /var/db/dhcpd_leases 2>/dev/null | sort -r); do
      _cvm_probe "$ip" && { host="$ip"; break; }
    done
  fi
  { [ -n "$host" ] && _cvm_probe "$host"; } || _cvm_die "QA VM unreachable — refusing to fall back to the host (set SOREN_VM_HOST; see qa-vm/README.md)" 75

  _CVM_TARGET="$user@$host"
  _CVM_STATE="$(mktemp -d /tmp/capvm.XXXXXX)"; : > "$_CVM_STATE/pushed"; : > "$_CVM_STATE/apps"
  local cp="$_CVM_STATE/ctl"
  _CVM_SSH=("${base[@]}" -o ControlMaster=auto -o "ControlPath=$cp" -o ControlPersist=300 "$_CVM_TARGET")
  _CVM_SSH_RSYNC=("${base[@]}" -o ControlMaster=auto -o "ControlPath=$cp" -o ControlPersist=300)
  _CVM_SCP=("${base[@]}" -o ControlMaster=auto -o "ControlPath=$cp")
  _CVM_DEV=/Applications/Xcode.app/Contents/Developer
  _CVM_GQA="/Users/$user/qa/capvm"
  _CVM_GRUN="$_CVM_GQA/run-$$"
  _CVM_PARENT=$$

  # lock: queue behind Soren runs / qa-vm/capture-screenshots.sh; the watchdog becomes the owner
  local LOCK="${TMPDIR:-/tmp}/soren-vm.lock" owner
  until mkdir "$LOCK" 2>/dev/null; do
    owner="$(python3 -I -c 'import json,sys;print(int(json.load(open(sys.argv[1]))["pid"]))' "$LOCK/owner.json" 2>/dev/null)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then rm -rf "$LOCK"; continue; fi
    echo "QA VM busy (pid ${owner:-?}) — waiting" >&2; sleep 10
  done
  _CVM_LOCK="$LOCK"
  echo "{\"pid\":$$,\"at\":$(($(date +%s)*1000)),\"label\":\"capture-vm\"}" > "$LOCK/owner.json"

  # guest tools + snapshot, BEFORE any change
  _cvm_ssh_n "mkdir -p $_CVM_GQA/tools $_CVM_GRUN/snap" || { rm -rf "$LOCK"; _cvm_die "guest not writable" 75; }
  scp -q "${_CVM_SCP[@]}" "$_CVM_QA/vmres.swift" "$_CVM_QA/vmprep.swift" "$_CVM_TARGET:$_CVM_GQA/tools/" || { rm -rf "$LOCK"; _cvm_die "scp to guest failed" 75; }
  _cvm_ssh_n "cd $_CVM_GQA/tools && { [ vmres -nt vmres.swift ] || DEVELOPER_DIR=$_CVM_DEV xcrun swiftc -O vmres.swift -o vmres; } && { [ vmprep -nt vmprep.swift ] || DEVELOPER_DIR=$_CVM_DEV xcrun swiftc -O vmprep.swift -o vmprep; }" >/dev/null 2>&1 \
    || { rm -rf "$LOCK"; _cvm_die "could not compile the guest helpers"; }
  local d
  for d in $_CVM_DOMAINS_BASE ${CAP_VM_DOMAINS:-}; do
    _cvm_ssh_n "defaults export $d $_CVM_GRUN/snap/$d.plist" >/dev/null 2>&1
  done
  _CVM_ORIG_MODE="$(_cvm_user "$_CVM_GQA/tools/vmres" get 2>/dev/null | sed -n 's/^\([0-9]*\)x\([0-9]*\) pts.*/\1 \2/p')"
  _CVM_ORIG_WALL="$(_cvm_user "$_CVM_GQA/tools/vmprep" wallpaper get 2>/dev/null | head -1)"
  _cvm_ssh_n "echo $(printf %q "$_CVM_ORIG_WALL") > $_CVM_GRUN/snap/wallpaper; echo '$_CVM_ORIG_MODE' > $_CVM_GRUN/snap/mode"

  { echo "_CVM_TARGET=$(printf %q "$_CVM_TARGET")"; echo "_CVM_DEV=$_CVM_DEV"; echo "_CVM_GQA=$(printf %q "$_CVM_GQA")"
    echo "_CVM_GRUN=$(printf %q "$_CVM_GRUN")"; echo "_CVM_STATE=$(printf %q "$_CVM_STATE")"
    declare -p _CVM_SSH _CVM_SSH_RSYNC _CVM_SCP; } > "$_CVM_STATE/env.sh"

  scp -q "${_CVM_SCP[@]}" "${CAPTURE_LIB_DIR:-$(dirname "${BASH_SOURCE[0]}")}/vm-dismiss-loop.sh" "$_CVM_TARGET:$_CVM_GQA/tools/" \
    && _cvm_user /bin/sh -c "nohup $_CVM_GQA/tools/vm-dismiss-loop.sh >/dev/null 2>&1 &" >/dev/null 2>&1   # presses consent/permission prompts
  _cvm_watchdog &
  echo "{\"pid\":$!,\"at\":$(($(date +%s)*1000)),\"label\":\"capture-vm (script pid $$)\"}" > "$LOCK/owner.json"
  _cvm_define_shims
  CAP_VM_ACTIVE=1
  echo "== CAP_VM: macOS capture runs in the QA VM ($_CVM_TARGET); host apps, display and defaults are not touched"
}

# Detached: owns the lock; restores the guest once the capture script's process is gone.
_cvm_watchdog() {
  trap '' INT HUP
  exec </dev/null >"$_CVM_STATE/watchdog.log" 2>&1
  while kill -0 "$_CVM_PARENT" 2>/dev/null; do sleep 1; done
  [ "${CAP_VM_KEEP_GUEST:-0}" = 1 ] || _cvm_restore_guest
  _cvm_ssh_n "rm -rf $(printf %q "$_CVM_GRUN")" >/dev/null 2>&1
  ssh -O exit "${_CVM_SSH[@]}" >/dev/null 2>&1
  rm -rf "$_CVM_LOCK" "$_CVM_STATE"
}

_cvm_restore_guest() {
  local a d f mode wall
  while read -r a; do [ -n "$a" ] && _cvm_ssh_n "pkill -f $(printf %q "$a/Contents/MacOS"); true" >/dev/null 2>&1; done < "$_CVM_STATE/apps"
  for f in $(_cvm_ssh_n "ls $(printf %q "$_CVM_GRUN")/snap/*.plist 2>/dev/null"); do
    d="$(basename "$f" .plist)"; _cvm_ssh_n "defaults import $d $f" >/dev/null 2>&1
  done
  _cvm_ssh_n "pkill -f vm-dismiss-loop; killall cfprefsd Dock Finder WindowManager ControlCenter SystemUIServer 2>/dev/null; pkill -x caffeinate; true" >/dev/null 2>&1
  mode="$(_cvm_ssh_n "cat $(printf %q "$_CVM_GRUN")/snap/mode 2>/dev/null")"
  [ -n "$mode" ] && _cvm_user "$_CVM_GQA/tools/vmres" set $mode >/dev/null 2>&1
  wall="$(_cvm_ssh_n "cat $(printf %q "$_CVM_GRUN")/snap/wallpaper 2>/dev/null")"
  [ -n "$wall" ] && _cvm_user "$_CVM_GQA/tools/vmprep" wallpaper set "$wall" >/dev/null 2>&1
  return 0
}
