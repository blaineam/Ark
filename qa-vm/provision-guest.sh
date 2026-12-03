#!/bin/bash
# Provision the Soren macOS QA guest (UTM). Runs on the HOST Mac and drives the guest over SSH.
# Idempotent: safe to re-run. Read README.md first; steps that need a human in the guest GUI are
# listed there and checked here ("MANUAL" lines).
#
# Usage:
#   provision-guest.sh bootstrap <guest-ip>          # once: install the host's key in the guest (asks for soren's password)
#   provision-guest.sh setup     <guest-ip> [--xcode /Applications/Xcode.app]   # everything else
#   provision-guest.sh check     <guest-ip>          # verify only, change nothing
#
# Env: SOREN_VM_USER (default soren), SOREN_VM_KEY (default ~/.ssh/soren_vm_ed25519)
set -euo pipefail

MODE="${1:-}"; HOST="${2:-}"; shift 2 || true
USER_="${SOREN_VM_USER:-soren}"
KEY="${SOREN_VM_KEY:-$HOME/.ssh/soren_vm_ed25519}"
XCODE_SRC="/Applications/Xcode.app"
while [ $# -gt 0 ]; do case "$1" in --xcode) XCODE_SRC="$2"; shift 2;; *) echo "unknown arg $1" >&2; exit 64;; esac; done
[ -n "$MODE" ] && [ -n "$HOST" ] || { sed -n 2,12p "$0"; exit 64; }

SSH_OPTS=(-i "$KEY" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
g() { ssh "${SSH_OPTS[@]}" "$USER_@$HOST" "$@"; }          # run in the guest
gsudo() { g "sudo -n bash -c $(printf %q "$1")"; }          # run as root in the guest (needs NOPASSWD, step 4)
say() { printf '\n== %s\n' "$*"; }
manual() { printf 'MANUAL (in the guest GUI): %s\n' "$*"; }

if [ "$MODE" = bootstrap ]; then
  say "install host key (you will be asked for $USER_'s password once)"
  [ -f "$KEY" ] || ssh-keygen -t ed25519 -N '' -C 'soren-qa-vm' -f "$KEY"
  ssh-copy-id -i "$KEY.pub" -o StrictHostKeyChecking=accept-new "$USER_@$HOST"
  echo "done. Now: $0 setup $HOST"; exit 0
fi

g true || { echo "cannot SSH to $USER_@$HOST with $KEY. Did you do README steps 1-3 (Remote Login, bootstrap)?" >&2; exit 2; }
echo "guest: $(g 'sw_vers -productVersion; uname -m' | tr '\n' ' ')"

check_only=0; [ "$MODE" = check ] && check_only=1
do_or_say() { if [ $check_only = 1 ]; then echo "  would: $1"; else shift; "$@"; fi; }

say "4. passwordless sudo for $USER_"
if g 'sudo -n true' 2>/dev/null; then echo "  ok"; else
  [ $check_only = 1 ] && echo "  MISSING (run setup; you will be asked for $USER_'s password once)" || {
    echo "  installing /etc/sudoers.d/soren-qa (asks for $USER_'s password once)"
    ssh -t "${SSH_OPTS[@]/BatchMode=yes/BatchMode=no}" "$USER_@$HOST" \
      "echo '$USER_ ALL=(ALL) NOPASSWD: ALL' | sudo tee /etc/sudoers.d/soren-qa >/dev/null && sudo chmod 440 /etc/sudoers.d/soren-qa && sudo visudo -cf /etc/sudoers.d/soren-qa"; }
fi

say "5. Xcode in the guest ($XCODE_SRC → /Applications/Xcode.app, tar pipe: preserves symlinks and signatures)"
if g 'test -x /Applications/Xcode.app/Contents/Developer/usr/bin/xcodebuild'; then
  echo "  present: $(g 'DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcodebuild -version | tr "\n" " "')"
elif [ $check_only = 1 ]; then echo "  MISSING"; else
  [ -d "$XCODE_SRC" ] || { echo "no $XCODE_SRC on the host" >&2; exit 2; }
  echo "  copying (~30 GB, 10-30 min). Reads $XCODE_SRC only; nothing on the host changes."
  # only take ownership when the user cannot already write there (newer macOS refuses the chown, and stock
  # images make /Applications group-writable for admins)
  g 'test -w /Applications' || gsudo 'mkdir -p /Applications && chown '"$USER_"' /Applications'
  tar -C "$(dirname "$XCODE_SRC")" -cf - "$(basename "$XCODE_SRC")" | g 'tar -C /Applications -xf -'
fi

say "6. licence, first-launch components, developer mode, automation mode"
DEV=/Applications/Xcode.app/Contents/Developer
if [ $check_only = 0 ]; then
  gsudo "DEVELOPER_DIR=$DEV xcodebuild -license accept"
  gsudo "DEVELOPER_DIR=$DEV xcodebuild -runFirstLaunch"
  gsudo "DEVELOPER_DIR=$DEV /usr/sbin/DevToolsSecurity -enable"
  gsudo "dseditgroup -o edit -a $USER_ -t user _developer" || true
  # Automation mode (UI tests without a per-run authorisation prompt) CANNOT be enabled over SSH:
  # automationmodetool prompts for a password on the guest's own terminal and hangs a headless call. See MANUAL below.
fi
echo "  DevToolsSecurity: $(g '/usr/sbin/DevToolsSecurity -status 2>&1' | tr '\n' ' ')"
AUTO="$(g 'automationmodetool 2>&1' </dev/null)"
echo "  automation:       $(echo "$AUTO" | tr '\n' ' ')"
# "Automation Mode is disabled" is normal (xcodebuild turns it on per test session). What matters is the second line.
case "$AUTO" in *"DOES NOT REQUIRE"*) ;; *) manual "Terminal: sudo automationmodetool enable-automationmode-without-authentication  (prompts for the password; UI tests will not run until this is done; re-run 'check' to confirm)";; esac
echo "  licence:          $(g "DEVELOPER_DIR=$DEV xcodebuild -checkFirstLaunchStatus >/dev/null 2>&1 && echo first-launch-done || echo FIRST-LAUNCH-PENDING")"

say "7. auto-login, no lock screen / screensaver / sleep (a GUI session must exist for UI tests)"
if [ $check_only = 0 ]; then
  gsudo "sysadminctl -autologin set -userName $USER_ -password - " </dev/null 2>/dev/null \
    || manual "System Settings → Users & Groups → Automatically log in as: $USER_  (sysadminctl needs the password; do it by hand)"
  g 'defaults -currentHost write com.apple.screensaver idleTime 0; defaults write com.apple.screensaver askForPassword -int 0; defaults write com.apple.screensaver askForPasswordDelay -int 0'
  gsudo 'pmset -a sleep 0 displaysleep 0 disksleep 0 autorestart 1'
fi
echo "  autologin: $(gsudo 'defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser 2>&1')"
manual "System Settings → Lock Screen: 'Start Screen Saver when inactive' = Never, 'Require password' = Never; Privacy & Security → Developer Tools: allow Terminal/ssh if asked"

say "8. no iCloud account in the guest (the point of the VM)"
if g 'defaults read MobileMeAccounts Accounts 2>/dev/null | grep -q AccountID'; then
  echo "  WARNING: an Apple ID is signed in. Sign out (System Settings) — iCloud KVS/keychain must stay empty."
else echo "  ok — none"; fi

say "9. work dir"
g 'mkdir -p ~/qa' && echo "  ~/qa ready"

say "result"
g "DEVELOPER_DIR=$DEV xcodebuild -version && sudo -n true && echo 'guest OK'"
echo "Now shut the guest down cleanly and CLONE it as the golden image (README step 10)."
