#!/usr/bin/env bash
#
# scan-screenshots.sh — audit already-captured PNGs for status-bar leaks.
#
# The capture rig now verifies every frame as it is taken (see
# cap_verify_statusbar in capture-lib.sh), but screenshots captured before that
# landed were never checked. This walks a directory tree and reports any image
# carrying another app's "back to <App>" breadcrumb — or anything else that
# does not belong in the status bar.
#
# Usage:
#   ./scan-screenshots.sh <dir> [<dir> ...]        # defaults to $PWD
#   CAP_STATUSBAR_ALLOW="Foo,Bar" ./scan-screenshots.sh <dir>
#
# Exit: 0 all clean · 1 at least one contaminated image.

set -uo pipefail

LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GUARD="$LIB_DIR/../hank/guest/ios/statusbar-guard.swift"
[ -f "$GUARD" ] || { echo "statusbar-guard.swift not found (hank/guest/ios)" >&2; exit 2; }

TIME="${CAP_STATUSBAR_TIME:-9:41}"
STRIP="${CAP_STATUSBAR_STRIP:-0.06}"

# Compile once — `swift file.swift` recompiles per invocation (~4.7s vs ~0.7s),
# which dominates a tree-wide scan.
# Never a shared temp dir: this binary gets executed.
mkdir -p -m 700 "$HOME/Library/Caches/ark" || exit 2
BIN="$HOME/Library/Caches/ark/statusbar-guard"
if command -v swiftc >/dev/null 2>&1; then
    if [ ! -x "$BIN" ] || [ "$GUARD" -nt "$BIN" ]; then
        echo "• compiling status-bar guard…" >&2
        swiftc -O "$GUARD" -o "$BIN" || { echo "compile failed" >&2; exit 2; }
    fi
    RUN=("$BIN")
else
    RUN=(swift "$GUARD")
fi

roots=("$@")
[ ${#roots[@]} -eq 0 ] && roots=("$PWD")

total=0; bad=0
for root in "${roots[@]}"; do
    while IFS= read -r png; do
        # Skip build output and dependency trees — only real artifacts matter.
        case "$png" in
            */node_modules/*|*/.build/*|*/build/*|*/DerivedData/*|*/.git/*|*/.claude/worktrees/*) continue ;;
        esac
        total=$((total + 1))
        args=(--quiet --time "$TIME" --strip "$STRIP")
        [ -n "${CAP_STATUSBAR_ALLOW:-}" ] && args+=(--allow "$CAP_STATUSBAR_ALLOW")
        [ -n "${CAP_APP_NAME:-}" ] && args+=(--app-name "$CAP_APP_NAME")
        if ! "${RUN[@]}" "$png" "${args[@]}" 2>&1; then
            echo "    ↳ $png" >&2
            bad=$((bad + 1))
        fi
    done < <(find "$root" -type f -name '*.png' 2>/dev/null)
done

echo ""
if [ "$bad" -eq 0 ]; then
    echo "✓ scanned $total image(s) — all clean"
    exit 0
fi
echo "✗ scanned $total image(s) — $bad contaminated" >&2
exit 1
