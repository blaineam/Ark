#!/usr/bin/env bash
# Proves the remote-command lane against two isolated loopback nodes: one with --allow-exec, one
# without. Usage: scripts/exec-smoke.sh [path/to/hank]
set -u
BIN="${1:-$(cd "$(dirname "$0")/.." && pwd)/target/release/hank}"
[ -x "$BIN" ] || { echo "no hank binary at $BIN"; exit 2; }
W="$(mktemp -d)"; mkdir -p "$W/x" "$W/n" "$W/c" "$W/proj/sub"; PIDS=(); FAILS=0
cleanup() { for p in "${PIDS[@]:-}"; do kill "$p" 2>/dev/null; done; rm -rf "$W"; }
trap cleanup EXIT
check() { if [ "$2" = "0" ]; then echo "  ok    $1"; else echo "  FAIL  $1"; FAILS=$((FAILS+1)); fi; }
hk() { HOME="$W/c" "$BIN" "$@"; }
port() { python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }
PX=$(port); PN=$(port)
SECRET_NODE_ENV=leak-me HOME="$W/x" HANK_MAX_LOAD=100000 "$BIN" node --listen 127.0.0.1:$PX --name execnode --allow-exec >"$W/x/log" 2>&1 & PIDS+=($!)
HOME="$W/n" HANK_MAX_LOAD=100000 "$BIN" node --listen 127.0.0.1:$PN --name noexec >"$W/n/log" 2>&1 & PIDS+=($!)
for i in $(seq 1 50); do (echo >/dev/tcp/127.0.0.1/$PX) 2>/dev/null && (echo >/dev/tcp/127.0.0.1/$PN) 2>/dev/null && break; sleep 0.2; done
HOME="$W/x" "$BIN" node token | hk cluster add execnode http://127.0.0.1:$PX >/dev/null
HOME="$W/n" "$BIN" node token | hk cluster add noexec http://127.0.0.1:$PN >/dev/null
echo hello > "$W/proj/a.txt"; echo sub > "$W/proj/sub/b.txt"; ln -s /etc/passwd "$W/proj/link" 2>/dev/null
ex() { hk cluster exec --project smoke --root "$W/proj" --label name=execnode --out "$W/out" "$@"; }

echo "== the opt-in gate"
hk cluster exec --project smoke --root "$W/proj" --label name=noexec --wait 0 -- true >/dev/null 2>&1; check "a node without --allow-exec is never picked for exec" "$([ $? -eq 75 ] && echo 0 || echo 1)"
TOK=$(cat "$W/n/.hank/node-token"); CODE=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOK" -d '{}' http://127.0.0.1:$PN/v1/exec); check "exec endpoint answers 403 when disabled" "$([ "$CODE" = 403 ] && echo 0 || echo 1)"
CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer wrong" -H "Content-Length: 400000000" http://127.0.0.1:$PX/v1/sync/put?project=x); check "bad token is refused before any body is read (401)" "$([ "$CODE" = 401 ] && echo 0 || echo 1)"

echo "== run, cache, change, delete"
OUT=$(ex -- sh -c 'cat a.txt sub/b.txt; test ! -e link && echo nolink' 2>"$W/err"); check "runs remotely with project files" "$([ "$OUT" = "$(printf 'hello\nsub\nnolink')" ] && echo 0 || echo 1)"
grep -q "synced 2 file" "$W/err"; check "first run synced the 2 files (symlink skipped)" $?
ex -- true >/dev/null 2>"$W/err"; grep -q "synced 0 file" "$W/err"; check "second run synced nothing (cache)" $?
echo changed > "$W/proj/a.txt"; ex -- cat a.txt >"$W/o" 2>"$W/err"; grep -q "synced 1 file" "$W/err" && [ "$(cat "$W/o")" = changed ]; check "a changed file is re-sent and seen" $?
rm "$W/proj/sub/b.txt"; ex -- sh -c 'test ! -e sub/b.txt' >/dev/null 2>&1; check "a deleted file disappears from the workspace" $?

echo "== results"
ex -- sh -c 'exit 7' >/dev/null 2>&1; check "exit code is propagated (7)" "$([ $? -eq 7 ] && echo 0 || echo 1)"
ex --collect build/out -- sh -c 'mkdir -p build/out/deep && echo xml > build/out/deep/report.xml && echo log > build/out/run.log' >/dev/null 2>&1
[ "$(cat "$W/out/build/out/deep/report.xml" 2>/dev/null)" = xml ] && [ -f "$W/out/build/out/run.log" ]; check "collected files come back at their relative paths" $?
ex --env FOO=bar -- sh -c 'echo "$FOO:${SECRET_NODE_ENV:-none}:${HANK_REMOTE}"' 2>/dev/null | grep -qx "bar:none:1"; check "job env is scrubbed (node secret hidden, job env passed)" $?
ex --cwd ../x -- true >/dev/null 2>&1; check "cwd outside the workspace is refused" "$([ $? -ne 0 ] && echo 0 || echo 1)"
ex --collect ../../etc -- true >/dev/null 2>&1; [ ! -e "$W/out/etc" ] && [ ! -e "$W/out/passwd" ]; check "collect cannot reach outside the workspace" $?
S=$(date +%s); ex --timeout 2 -- sleep 3097 >/dev/null 2>&1; RC=$?; E=$(( $(date +%s) - S )); check "timeout kills the job (exit 124, ${E}s)" "$([ $RC -eq 124 ] && [ $E -lt 12 ] && echo 0 || echo 1)"
pgrep -f "sleep 3097" >/dev/null; check "the timed-out process tree is gone" "$([ $? -ne 0 ] && echo 0 || echo 1)"
BIG=$(ex -- sh -c 'head -c 20000000 /dev/zero | tr "\0" a' 2>/dev/null | wc -c); check "runaway output is capped (got $BIG bytes)" "$([ "$BIG" -le 9000000 ] && [ "$BIG" -gt 1000 ] && echo 0 || echo 1)"
hk cluster exec --project smoke --root "$W/proj" --label name=execnode --tool definitely-not-installed --wait 0 -- true >/dev/null 2>&1; check "tool requirement filters nodes (exit 75)" "$([ $? -eq 75 ] && echo 0 || echo 1)"
hk cluster exec --project smoke --root "$W/proj" --label name=execnode --tool git --out "$W/out" -- true >/dev/null 2>&1; check "a present tool matches" $?

echo "== one job per workspace at a time (queueing)"
( ex -- sh -c 'date +%s; sleep 4; date +%s' >"$W/j1" 2>/dev/null ) & P1=$!
sleep 1
( ex -- sh -c 'date +%s; sleep 1; date +%s' >"$W/j2" 2>/dev/null ) & P2=$!
wait $P1 $P2
python3 - "$W/j1" "$W/j2" <<'EOF'
import sys
a=[int(x) for x in open(sys.argv[1]).read().split()]; b=[int(x) for x in open(sys.argv[2]).read().split()]
sys.exit(0 if len(a)==2 and len(b)==2 and b[0]>=a[1] else 1)
EOF
check "the second job waited for the first (no overlap)" $?

echo; [ "$FAILS" = 0 ] && echo "exec smoke: PASS" || echo "exec smoke: $FAILS FAILED"
exit $FAILS
