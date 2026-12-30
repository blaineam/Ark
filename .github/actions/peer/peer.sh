#!/usr/bin/env bash
# Two jobs of one GitHub run, joined over SSH (action.yml beside this has the why).
#   peer.sh prepare | connect          the action's own steps
#   peer.sh hold <name>                open side: keep the job (and its devices) alive until the other side is done
#   peer.sh done <name>                join side: let the open side finish
#   peer.sh log <name>                 either side: what the link did
#   peer.sh ssh <name> <command…>      join side: run a command on the open side
set -euo pipefail
cmd="${1:?}"; name="${PEER_NAME:-${2:-}}"
dir="$RUNNER_TEMP/peer-$name"; port=2222
say() { echo "[peer $name] $(date -u +%T) $*"; }

# dumbpipe carries TCP over QUIC (iroh): straight between the two machines where their networks allow it, else through n0's public
# relays, encrypted end to end either way. Its ticket is not a key: behind it is the SSH door, which lets in one key.
VERSION=0.40.4
dumbpipe() {
  local asset sum
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) asset=darwin-aarch64 sum=5d445cc123d9d615ae12f0e2a8e98d256cbc0692ff43b44d7418df6abccb6a77 ;;
    Linux-x86_64) asset=linux-x86_64 sum=579cca9f0a52fe5ffff4e5872afa70c5d7c35f9400e271d5fdfc2f2eb0799d46 ;;
    *) say "no dumbpipe for $(uname -sm)"; exit 1 ;;
  esac
  curl -fsSL --retry 5 --retry-all-errors --max-time 300 -o "$dir/dl.tgz" \
    "https://github.com/n0-computer/dumbpipe/releases/download/v$VERSION/dumbpipe-v$VERSION-$asset.tar.gz"
  echo "$sum  $dir/dl.tgz" | shasum -a 256 -c - >/dev/null
  tar -xzf "$dir/dl.tgz" -C "$dir"
}

# The other job's public half, once it is there. $1 = role, $2 = minutes to wait.
fetch() {
  local until=$((SECONDS + $2 * 60)) id
  while ((SECONDS < until)); do
    id="$(gh api "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?name=peer-$name-$1" --jq '.artifacts | sort_by(.created_at) | last | .id // empty' 2>/dev/null || true)"
    if [[ -n "$id" ]] && gh api "repos/$GITHUB_REPOSITORY/actions/artifacts/$id/zip" > "$dir/$1.zip" 2>/dev/null; then
      rm -rf "$dir/$1"; mkdir "$dir/$1"; unzip -qo "$dir/$1.zip" -d "$dir/$1"; return 0
    fi
    sleep 5
  done
  return 1
}

case "$cmd" in
prepare)
  mkdir -p "$dir/public"; chmod 700 "$dir"
  ssh-keygen -q -t ed25519 -N '' -C peer -f "$dir/key"
  dumbpipe
  if [[ "$PEER_ROLE" == open ]]; then
    touch "$dir/authorized"; chmod 600 "$dir/authorized"
    # Runs as this user, on loopback, with this run's key as its only host key and the other job's as the only one let in.
    cat > "$dir/sshd.conf" <<CONF
ListenAddress 127.0.0.1:$port
HostKey $dir/key
AuthorizedKeysFile $dir/authorized
PidFile $dir/sshd.pid
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
StrictModes no
AllowTcpForwarding yes
GatewayPorts no
ClientAliveInterval 15
ClientAliveCountMax 8
CONF
    sudo mkdir -p /run/sshd 2>/dev/null || true
    /usr/sbin/sshd -f "$dir/sshd.conf" -E "$dir/sshd.log"
    nohup "$dir/dumbpipe" listen-tcp --host "127.0.0.1:$port" > "$dir/tunnel.log" 2>&1 &
    for _ in $(seq 1 60); do
      ticket="$(grep -oE '\bendpoint[a-z0-9]{40,}' "$dir/tunnel.log" | head -1 || true)"
      [[ -n "$ticket" ]] && break; sleep 1
    done
    [[ -n "${ticket:-}" ]] || { cat "$dir/tunnel.log"; say "no ticket"; exit 1; }
    echo "$ticket" > "$dir/public/ticket"
  fi
  id -un > "$dir/public/user"; echo "$dir" > "$dir/public/dir"
  cp "$dir/key.pub" "$dir/public/key.pub" ;;
log)
  # What the link did.
  for f in tunnel.log sshd.log connect.log link.log; do [[ -f "$dir/$f" ]] && { echo "== $f"; tail -n 25 "$dir/$f" | grep -v '^$'; }; done; true ;;
connect)
  if [[ "$PEER_ROLE" == open ]]; then
    # In the background: this job goes on preparing its devices while the other one is still waiting for a machine.
    ( if fetch join 340; then printf 'restrict,pty,port-forwarding %s\n' "$(cat "$dir/join/key.pub")" > "$dir/authorized"; fi ) > "$dir/connect.log" 2>&1 &
    say "door open, waiting for the other job in the background"
  else
    fetch open "$PEER_WAIT" || { say "the other job never opened its door"; exit 1; }
    say "the other job's door is there"
    ticket="$(cat "$dir/open/ticket")"; [[ "$ticket" =~ ^endpoint[a-z0-9]+$ ]]
    echo "peer $(cut -d' ' -f1,2 "$dir/open/key.pub")" > "$dir/known"
    { echo "Host peer"; echo "  HostName 127.0.0.1"; echo "  Port $port"; echo "  HostKeyAlias peer"; echo "  UserKnownHostsFile $dir/known"
      echo "  StrictHostKeyChecking yes"; echo "  User $(cat "$dir/open/user")"; echo "  IdentityFile $dir/key"; echo "  IdentitiesOnly yes"
      echo "  BatchMode yes"; echo "  ServerAliveInterval 10"; echo "  ServerAliveCountMax 6"; echo "  ConnectTimeout 20"; echo "  LogLevel ERROR"
      echo "  ControlPath $dir/ctl"; } > "$dir/ssh.conf"
    nohup bash -c 'while :; do "$0/dumbpipe" connect-tcp --addr "127.0.0.1:$1" "$2" >> "$0/tunnel.log" 2>&1; sleep 1; done' "$dir" "$port" "$ticket" >/dev/null 2>&1 &
    for i in $(seq 1 60); do ssh -F "$dir/ssh.conf" peer true 2>"$dir/ssh.err" && break; [[ $i == 60 ]] && { cat "$dir/ssh.err" "$dir/tunnel.log"; exit 1; }; sleep 3; done
    args=(); for p in $PEER_PORTS; do args+=(-L "127.0.0.1:${p%%:*}:127.0.0.1:${p##*:}"); done
    for p in $PEER_BACK; do args+=(-R "127.0.0.1:${p##*:}:127.0.0.1:${p%%:*}"); done
    # One connection carries every port. A dropped one is made again, and noted: a test that sees it can say so.
    nohup bash -c 'while :; do rm -f "$0/ctl"; echo "up $(date -u +%T)" >> "$0/link.log"; ssh -F "$0/ssh.conf" -M -N -o ExitOnForwardFailure=yes "$@" peer 2>>"$0/link.log"; echo "down $(date -u +%T)" >> "$0/link.log"; sleep 1; done' "$dir" ${args[@]+"${args[@]}"} >/dev/null 2>&1 &
    for _ in $(seq 1 30); do [[ -S "$dir/ctl" ]] && break; sleep 1; done
    say "joined"
  fi ;;
hold)
  # Ends when the other side says so, or when it joined and has been gone for ten minutes.
  joined=0 gone=0
  while [[ ! -f "$dir/done" ]]; do
    if pgrep -f "sshd.*: runner|sshd-session" >/dev/null 2>&1; then joined=1 gone=0; else gone=$((gone + 1)); fi
    ((joined && gone > 60)) && { say "the other job left without a word"; exit 1; }
    sleep 10
  done
  say "the other job is done" ;;
done) ssh -F "$dir/ssh.conf" peer "touch '$(cat "$dir/open/dir")/done'" ;;
ssh) shift 2; ssh -F "$dir/ssh.conf" peer "$@" ;;
*) echo "peer.sh: unknown command $cmd" >&2; exit 2 ;;
esac
