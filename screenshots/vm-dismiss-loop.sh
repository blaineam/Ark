#!/bin/sh
# Runs in the QA guest's logged-in desktop session for the duration of a capture: presses the consent / permission
# buttons that macOS raises over a capture (screen-recording consent "Allow", photo/other-app data "Don't Allow").
# Started by capture-vm.sh (cap_vm_enable), killed by its restore step. vmprep ax-click polls every GUI/UI-agent
# process for a button whose title matches and presses it.
T="$(cd "$(dirname "$0")" && pwd)"
while :; do
  "$T/vmprep" ax-click '^Allow$' 1 >/dev/null 2>&1
  "$T/vmprep" ax-click "^Don.t Allow\$" 1 >/dev/null 2>&1
  sleep 1
done
