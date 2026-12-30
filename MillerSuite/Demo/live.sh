#!/bin/bash
# live.sh <devices...>: build and test what is on tmp/showcase-round, report, and do it again for each new commit there. Temporary.
devices="$*"; W="$GITHUB_WORKSPACE"; cd "$W" || exit 1; last=""
say() { # name, file
  python3 - "$1" "$2" <<'P' > /tmp/say.json
import json,os,sys
t=open(sys.argv[2],errors="replace").read().replace(os.environ["GITHUB_WORKSPACE"]+"/","")[:65000]
print(json.dumps({"name":sys.argv[1],"head_sha":os.environ["GITHUB_SHA"],"status":"completed","conclusion":"neutral","output":{"title":sys.argv[1],"summary":"report","text":t}}))
P
  gh api "repos/$GITHUB_REPOSITORY/check-runs" --input /tmp/say.json > /dev/null || echo "could not report $1"
}
pick() { grep -E "error:|✘|Test run|BUILD|TEST |Unable to find|AUDIT\||Test Case.*(passed|failed)" "$1" | sort -u | cut -c1-500 | head -130; }
for n in 1 2 3 4 5 6; do
  for _ in $(seq 1 60); do git fetch -q origin tmp/showcase-round; now="$(git rev-parse FETCH_HEAD)"; [ "$now" != "$last" ] && break; sleep 10; done
  [ "$now" = "$last" ] && { echo "nothing new"; break; }
  last="$now"; git checkout -qf "$now"; r=/tmp/report.txt; echo "commit $now" > $r; cd MillerSuite; ok=1
  (cd Demo && xcodegen -q && xcodebuild build-for-testing -scheme ShowcaseDemo -destination "generic/platform=iOS Simulator" -derivedDataPath /tmp/dd > /tmp/b.txt 2>&1) || ok=0; { echo "== iOS demo"; pick /tmp/b.txt; } >> $r
  case "$devices" in *mac*)
    xcodebuild test -scheme MillerSuite -destination "platform=macOS" -derivedDataPath /tmp/dp > /tmp/c.txt 2>&1 || { ok=0; tail -c 2500 /tmp/c.txt >> $r; }; { echo "== tests"; pick /tmp/c.txt; } >> $r
    (cd Demo && xcodebuild build -scheme ShowcaseDemoMac -derivedDataPath /tmp/dd CODE_SIGN_IDENTITY=- CODE_SIGNING_ALLOWED=YES > /tmp/d.txt 2>&1) || ok=0; { echo "== Mac demo"; pick /tmp/d.txt; } >> $r
    for p in "tvOS Simulator" "watchOS Simulator"; do xcodebuild build -scheme MillerSuite -destination "generic/platform=$p" CODE_SIGNING_ALLOWED=NO > /tmp/e.txt 2>&1 || ok=0; { echo "== $p"; pick /tmp/e.txt; } >> $r; done;; esac
  echo "ok=$ok" >> $r; cat $r; say "round-$n-${devices// /-}" $r
  if grep -q "TEST BUILD SUCCEEDED" /tmp/b.txt; then for d in $devices; do
    s="/tmp/shots-$n-$d"; rm -rf "$s"; mkdir -p "$s"; q=/tmp/screens.txt; echo "commit $now $d" > $q
    if [ "$d" = mac ]; then
      app=/tmp/dd/Build/Products/Debug/ShowcaseDemoMac.app; mkdir -p /tmp/log
      for a in packs subs dark; do rm -f "$s/mac-$a.png"
        open -n -o /tmp/log/$a.txt --stderr /tmp/log/$a.txt "$app" --args -still $([ $a != packs ] && echo -subs) $([ $a = dark ] && echo -dark || echo -light) -shot "$s/mac-$a.png"
        for _ in $(seq 1 20); do [ -f "$s/mac-$a.png" ] && break; sleep 1; done; [ -f "$s/mac-$a.png" ] || screencapture -x "$s/mac-$a-screen.png"; pkill -x ShowcaseDemoMac; sleep 1; done; { ls -la "$s"; head -c 1500 /tmp/log/*.txt; } >> $q
    else
      id="$(cat "/tmp/id-$d" 2>/dev/null)"
      if [ -z "$id" ]; then
        rt="$(xcrun simctl list runtimes -j | python3 -c 'import json,sys;print([r["identifier"] for r in json.load(sys.stdin)["runtimes"] if r["platform"]=="iOS" and r["isAvailable"]][-1])')"
        case "$d" in phone) t="iPhone 17";; small) t="iPhone SE (3rd generation)";; ipad) t="$(xcrun simctl list devicetypes | grep -E 'iPad Pro 11-inch' | head -1 | sed 's/ (com.*//')";; esac
        id="$(xcrun simctl create "demo-$d" "$t" "$rt")"; echo "$id" > "/tmp/id-$d"; xcrun simctl boot "$id"; xcrun simctl bootstatus "$id" > /dev/null
      fi
      rm -rf "/tmp/$d.xcresult"; (cd Demo && TEST_RUNNER_DEMO_DEVICE=$d xcodebuild test-without-building -scheme ShowcaseDemo -derivedDataPath /tmp/dd -destination "id=$id" -resultBundlePath "/tmp/$d.xcresult" > /tmp/t.txt 2>&1); echo "exit $?" >> $q
      pick /tmp/t.txt >> $q; tail -c 1500 /tmp/t.txt >> $q
      xcrun xcresulttool export attachments --path "/tmp/$d.xcresult" --output-path "$s" > /dev/null
      python3 - "$s" <<'P'
import json,os,sys,re
s=sys.argv[1]; m=json.load(open(s+"/manifest.json"))
for t in m:
    for a in t.get("attachments",[]):
        n=re.sub(r"_\d+_[0-9A-F-]{36}\.png$",".png",a["suggestedHumanReadableName"]); f=s+"/"+a["exportedFileName"]
        if n.endswith(".png") and os.path.exists(f): os.rename(f,s+"/"+n)
P
    fi
    cat $q; say "screens-$n-$d" $q
    for f in "$s"/*.png; do [ -f "$f" ] || continue; case "$f" in *Screenshot*|*UUID*) continue;; esac
      for k in "1000 50" "900 35" "760 30"; do set -- $k; sips -Z $1 -s format jpeg -s formatOptions $2 "$f" --out /tmp/p.jpg > /dev/null 2>&1; base64 -i /tmp/p.jpg > /tmp/p.txt; [ "$(wc -c < /tmp/p.txt)" -lt 64500 ] && break; done
      say "pic-$n-$(basename "$f" .png)" /tmp/p.txt; done
  done; fi
  cd "$W"
done
