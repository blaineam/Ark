#!/bin/bash
# say.sh: put the newest build report where the checks page shows it while the job is still running.
d="$(ls -dt /tmp/round-* 2>/dev/null | head -1)"
[ -n "$d" ] || exit 0
t="$( { cat "$d/report.txt"; [ -f "$d/a.txt" ] && grep -E "error:|✘|Test run" "$d/a.txt" | sort -u | head -40; for p in $(ls -dt /tmp/round-* | sed -n 2p); do echo "-- before"; tail -c 5000 "$p/report.txt"; done; } | sed "s#$GITHUB_WORKSPACE/##g;s#MillerSuite/Sources/MillerSuite/##g" | head -c 12000 | sed 's/%/%25/g' | awk '{printf "%s%%0A",$0}')"
echo "::notice title=report::$t"
