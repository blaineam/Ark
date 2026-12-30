#!/bin/bash
# round.sh <number>: build and test the branch tmp/showcase-round once, leave the report in /tmp/round-<n>.
n="$1"; out="/tmp/round-$n"; mkdir -p "$out"; cd "$GITHUB_WORKSPACE" || exit 0
[ -f /tmp/green ] && exit 0
if [ "$n" -gt 1 ]; then
  for _ in $(seq 1 40); do git fetch -q origin tmp/showcase-round; [ "$(git rev-parse FETCH_HEAD)" != "$(cat /tmp/last)" ] && break; sleep 10; done
fi
git fetch -q origin tmp/showcase-round; now="$(git rev-parse FETCH_HEAD)"; [ -f /tmp/last ] && [ "$now" = "$(cat /tmp/last)" ] && exit 0
echo "$now" > /tmp/last; git checkout -q "$now"; echo "commit $now" > "$out/report.txt"; ok=1
pick() { grep -E "error:|warning: |✘|Test run|BUILD|Unable to find" "$1" | sed "s#$GITHUB_WORKSPACE/##g" | sort -u | head -120; }
cd MillerSuite || exit 0
swift build --build-tests > "$out/a.txt" 2>&1 || ok=0; { echo "== package"; pick "$out/a.txt"; } >> "$out/report.txt"
(cd Demo && xcodegen -q && xcodebuild build-for-testing -scheme ShowcaseDemo -destination "generic/platform=iOS Simulator" -derivedDataPath /tmp/dd > "$out/b.txt" 2>&1) || ok=0; { echo "== iOS demo"; pick "$out/b.txt"; } >> "$out/report.txt"
if [ $ok = 1 ]; then
  swift test > "$out/c.txt" 2>&1 || ok=0; { echo "== tests"; pick "$out/c.txt"; } >> "$out/report.txt"
  (cd Demo && xcodebuild build -scheme ShowcaseDemoMac -derivedDataPath /tmp/dd CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES > "$out/d.txt" 2>&1) || ok=0; { echo "== Mac demo"; pick "$out/d.txt"; } >> "$out/report.txt"
  for p in "tvOS Simulator" "visionOS Simulator" "watchOS Simulator"; do
    xcodebuild build -scheme MillerSuite -destination "generic/platform=$p" CODE_SIGNING_ALLOWED=NO > "$out/e.txt" 2>&1 || ok=0; { echo "== $p"; pick "$out/e.txt"; } >> "$out/report.txt"; done
fi
tail -c 6000 "$out/a.txt" > "$out/a-tail.txt"; tail -c 6000 "$out/b.txt" > "$out/b-tail.txt"; [ -f "$out/c.txt" ] && tail -c 9000 "$out/c.txt" > "$out/c-tail.txt"; rm -f "$out"/[a-e].txt
echo "ok=$ok" >> "$out/report.txt"; [ $ok = 1 ] && touch /tmp/green; cat "$out/report.txt"; exit 0
