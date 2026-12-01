# --hook for capture-screenshots.sh: open the app's menu-bar popover (runs in the guest's desktop session).
# Env from the helper: SCENE APP PID TOOLS. Optional (pass with --env): POPOVER_SCENES="a b" (only these scenes open it;
# default all), STATUS_ITEM_INDEX (default 0), POPOVER_SETTLE seconds (default 2.5).
if [ -n "$POPOVER_SCENES" ] && ! echo " $POPOVER_SCENES " | grep -q " $SCENE "; then exit 0; fi
"$TOOLS/vmprep" statusitem "$PID" "${STATUS_ITEM_INDEX:-0}" || exit 1
sleep "${POPOVER_SETTLE:-2.5}"
