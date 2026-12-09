#!/bin/bash
# Boots the AVD cold on loopback ports $EMU_PORT (console) and $EMU_PORT+1 (adb), headless and silent.
set -euo pipefail
PORT="${EMU_PORT:-5584}"
exec emulator -avd "${EMU_AVD:-haven_phone}" -port "$PORT" -no-window -no-audio -no-boot-anim -no-snapshot-load -no-snapshot-save \
  -gpu swiftshader_indirect -accel on -dns-server 1.1.1.1,8.8.8.8 -crash-report-mode never -read-only \
  ${EMU_EXTRA:-}
