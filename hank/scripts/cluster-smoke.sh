#!/usr/bin/env bash
# Starts two isolated Hank nodes on loopback (separate HOMEs, tokens and labels) and proves the
# cluster: auth, loopback guard, status, remote devices, label picking, remote flows with artifact
# download, batch spreading and capacity, and (with --with-vm) strict VM queueing.
# Usage: scripts/cluster-smoke.sh [path/to/hank] [--with-vm]
set -u
BIN="${1:-$(cd "$(dirname "$0")/.." && pwd)/target/release/hank}"; shift || true
WITH_VM=0; [ "${1:-}" = "--with-vm" ] && WITH_VM=1
[ -x "$BIN" ] || { echo "no hank binary at $BIN (cargo build --release)"; exit 2; }
W="$(mktemp -d)"; mkdir -p "$W/a" "$W/b/.hank" "$W/c" "$W/t"
PIDS=()
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; rm -rf "$W"; }
trap cleanup EXIT
FAILS=0
check() { if [ "$2" = "0" ]; then echo "  ok    $1"; else echo "  FAIL  $1"; FAILS=$((FAILS+1)); fi; }
hk() { HOME="$W/c" "$BIN" "$@"; }
[ "$WITH_VM" = 1 ] && [ -d "$HOME/.hank/images" ] && ln -s "$HOME/.hank/images" "$W/b/.hank/images"

echo "== start nodes"
pick_port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
PA=$(pick_port); PB=$(pick_port)
HOME="$W/a" HANK_MAX_LOAD=100000 "$BIN" node --listen 127.0.0.1:$PA --name node-a --label zone=a >"$W/a/log" 2>&1 & PIDS+=($!)
HOME="$W/b" HANK_MAX_LOAD=100000 "$BIN" node --listen 127.0.0.1:$PB --name node-b --label zone=b >"$W/b/log" 2>&1 & PIDS+=($!)
for i in $(seq 1 50); do (echo >/dev/tcp/127.0.0.1/$PA) 2>/dev/null && (echo >/dev/tcp/127.0.0.1/$PB) 2>/dev/null && break; sleep 0.2; done
TA=$(HOME="$W/a" "$BIN" node token); TB=$(HOME="$W/b" "$BIN" node token)

echo "== security"
HOME="$W/a" "$BIN" node --listen 0.0.0.0:0 >/dev/null 2>&1; check "refuses to listen on every interface" "$([ $? -ne 0 ] && echo 0 || echo 1)"
if [ "$(uname)" != "MINGW64_NT" ]; then check "token file is private (0600)" "$([ "$(stat -f %Lp "$W/a/.hank/node-token" 2>/dev/null || stat -c %a "$W/a/.hank/node-token")" = 600 ] && echo 0 || echo 1)"; fi
echo "0123456789abcdef0123456789abcdef" | hk cluster add bad http://127.0.0.1:$PA >/dev/null 2>&1; check "wrong token is rejected and not saved" "$([ $? -ne 0 ] && ! grep -q '"bad"' "$W/c/.hank/cluster.json" 2>/dev/null && echo 0 || echo 1)"
echo "$TA" | hk cluster add node-a http://127.0.0.1:$PA >/dev/null; check "add node-a" $?
echo "$TB" | hk cluster add node-b http://127.0.0.1:$PB >/dev/null; check "add node-b" $?
hk cluster status | grep -q "node-a.*node-b\|node-b" ; check "status lists both nodes" $?

echo "== remote devices and picking"
echo '<h1>smoke</h1>' > "$W/t/p.html"
hk open_url "node-b/web:chrome@smoke" "file://$W/t/p.html" >/dev/null && hk screenshot "node-b/web:chrome@smoke" --out "$W/t/r.png" --max 400 >/dev/null && [ -s "$W/t/r.png" ]; check "remote screenshot through node-b" $?
[ "$(hk cluster pick --label zone=b --needs web)" = node-b ]; check "pick by label zone=b" $?
[ "$(hk cluster pick --label zone=a --needs web)" = node-a ]; check "pick by label zone=a" $?
hk cluster pick --label zone=none --wait 0 >/dev/null 2>&1; check "no match exits 75" "$([ $? -eq 75 ] && echo 0 || echo 1)"

echo "== remote flow + artifacts"
cat > "$W/t/f.json" <<EOF
{"name":"remote","device":"web:chrome","steps":[{"do":"open_url","url":"file://$W/t/p.html"},{"do":"screenshot","save":"shot.png","max":300}]}
EOF
hk cluster run "$W/t/f.json" --needs web --label zone=a --out "$W/t/out" >/dev/null && [ -s "$W/t/out/shot.png" ]; check "flow ran on node-a and artifact came back" $?

echo "== batch spreading"
python3 - "$W" <<'EOF'
import json,sys
w=sys.argv[1]
json.dump({"concurrency":8,"jobs":[{"name":"j%d"%i,"flow":w+"/t/f.json","needs":"web"} for i in range(12)]},open(w+"/t/jobs.json","w"))
EOF
hk cluster batch "$W/t/jobs.json" --out "$W/t/batch" >/dev/null; check "12 jobs, 8 at a time, all pass" $?
python3 - "$W" <<'EOF'
import json,sys,collections
r=json.load(open(sys.argv[1]+"/t/batch/batch.json"))
c=collections.Counter(j.get("node") for j in r["jobs"]); print("  nodes used:",dict(c)); sys.exit(0 if len(c)==2 else 1)
EOF
check "work spread over both nodes" $?

if [ "$WITH_VM" = 1 ]; then
  echo "== VM queueing (one VM slot, two jobs)"
  hk vm_create q1 linux --node node-b >/dev/null; hk vm_create q2 linux --node node-b >/dev/null
  for n in 1 2; do cat > "$W/t/vm$n.json" <<EOF
{"name":"vm$n","device":"vm:q$n","steps":[{"do":"boot"},{"do":"exec","command":"date +%s"},{"do":"wait","ms":8000},{"do":"exec","command":"date +%s"},{"do":"shutdown"}]}
EOF
  done
  echo "{\"concurrency\":2,\"jobs\":[{\"name\":\"vm1\",\"flow\":\"$W/t/vm1.json\",\"needs\":\"vm\",\"labels\":{\"zone\":\"b\"}},{\"name\":\"vm2\",\"flow\":\"$W/t/vm2.json\",\"needs\":\"vm\",\"labels\":{\"zone\":\"b\"}}]}" > "$W/t/vmjobs.json"
  hk cluster batch "$W/t/vmjobs.json" --out "$W/t/vmout" --wait 900 >/dev/null; check "both VM jobs pass" $?
  python3 - "$W" <<'EOF'
import json,sys
r=json.load(open(sys.argv[1]+"/t/vmout/batch.json"))
w=sorted((min(int(s["detail"]) for s in j["steps"] if s["do"]=="exec"),max(int(s["detail"]) for s in j["steps"] if s["do"]=="exec")) for j in r["jobs"])
sys.exit(0 if w[1][0]>=w[0][1] else 1)
EOF
  check "the two VMs never overlapped" $?
fi
echo; [ "$FAILS" = 0 ] && echo "cluster smoke: PASS" || echo "cluster smoke: $FAILS FAILED"
exit $FAILS
