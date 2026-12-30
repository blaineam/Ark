#!/bin/bash
# shots.sh <phone|small|ipad|mac>: run the screen tests on one device and keep the pictures.
d="$1"; s="/tmp/shots-$d"; mkdir -p "$s"; cd "$GITHUB_WORKSPACE/MillerSuite/Demo" || exit 0; xcodegen -q
if [ "$d" = mac ]; then
  app=/tmp/dd/Build/Products/Debug/ShowcaseDemoMac.app/Contents/MacOS/ShowcaseDemoMac
  for a in packs subs; do "$app" -still $([ $a = subs ] && echo -subs) -shot "$s/mac-$a.png" & sleep 9; screencapture -x "$s/mac-$a-screen.png"; wait; done; ls -la "$s"; exit 0
fi
rt="$(xcrun simctl list runtimes -j | python3 -c 'import json,sys;print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r["platform"]=="iOS" and r["isAvailable"]][-1])')"
case "$d" in phone) t="iPhone 17";; small) t="iPhone SE (3rd generation)";; ipad) t="$(xcrun simctl list devicetypes | grep -E 'iPad Pro 11-inch' | head -1 | sed 's/ (com.*//')";; esac
id="$(xcrun simctl create "demo-$d" "$t" "$rt")"; xcrun simctl boot "$id"; xcrun simctl bootstatus "$id" > /dev/null
TEST_RUNNER_DEMO_DEVICE=$d xcodebuild test -scheme ShowcaseDemo -derivedDataPath /tmp/dd -destination "id=$id" -resultBundlePath "/tmp/$d.xcresult" > "/tmp/$d.txt" 2>&1; echo "exit $?" > "$s/report.txt"
grep -E "error:|AUDIT\||Test Case.*(passed|failed)|TEST |BUILD" "/tmp/$d.txt" | sort -u | head -90 | tee -a "$s/report.txt"; tail -c 5000 "/tmp/$d.txt" > "$s/tail.txt"
xcrun xcresulttool export attachments --path "/tmp/$d.xcresult" --output-path "$s"; xcrun simctl delete "$id"; exit 0
