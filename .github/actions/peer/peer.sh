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

VERSION=2026.10.4
cloudflared() {
  command -v "$dir/cloudflared" >/dev/null && return
  local asset sum url
  case "$(uname -s)-$(uname -m)" in
    Darwin-arm64) asset=cloudflared-darwin-arm64.tgz sum=68b6bc4080ac1330234db2a9002d07f98b000537a1bd531a687b660d4160fa7f ;;
    Linux-x86_64) asset=cloudflared-linux-amd64 sum=ae5e8add7884b0531d66bbca4570d1de491ff6da51e4ebe7eb160cdf241d9e42 ;;
    *) say "no cloudflared for $(uname -sm)"; exit 1 ;;
  esac
  url="https://github.com/cloudflare/cloudflared/releases/download/$VERSION/$asset"
  curl -fsSL --retry 5 --retry-all-errors --max-time 300 -o "$dir/dl" "$url"
  echo "$sum  $dir/dl" | shasum -a 256 -c - >/dev/null
  case "$asset" in *.tgz) tar -xzf "$dir/dl" -C "$dir" cloudflared ;; *) mv "$dir/dl" "$dir/cloudflared" ;; esac
  chmod +x "$dir/cloudflared"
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
  cloudflared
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
    nohup "$dir/cloudflared" tunnel --no-autoupdate --url "ssh://127.0.0.1:$port" > "$dir/tunnel.log" 2>&1 &
    for _ in $(seq 1 60); do
      host="$(grep -oE '[a-z0-9-]+\.trycloudflare\.com' "$dir/tunnel.log" | head -1 || true)"
      [[ -n "$host" ]] && break; sleep 1
    done
    [[ -n "${host:-}" ]] || { cat "$dir/tunnel.log"; say "no tunnel"; exit 1; }
    echo "::add-mask::$host"
    echo "$host" > "$dir/public/host"
  fi
  id -un > "$dir/public/user"; echo "$dir" > "$dir/public/dir"
  cp "$dir/key.pub" "$dir/public/key.pub" ;;
log)
  # What the link did, without the address.
  for f in tunnel.log sshd.log connect.log link.log; do [[ -f "$dir/$f" ]] && { echo "== $f"; tail -n 25 "$dir/$f" | sed -E 's/[a-z0-9-]+\.trycloudflare\.com/<host>/g'; }; done; true ;;
connect)
  if [[ "$PEER_ROLE" == open ]]; then
    # In the background: this job goes on preparing its devices while the other one is still waiting for a machine.
    ( if fetch join 340; then printf 'restrict,pty,port-forwarding %s\n' "$(cat "$dir/join/key.pub")" > "$dir/authorized"; fi ) > "$dir/connect.log" 2>&1 &
    say "door open, waiting for the other job in the background"
  else
    fetch open "$PEER_WAIT" || { say "the other job never opened its door"; exit 1; }
    say "the other job's door is there"
    host="$(cat "$dir/open/host")"; echo "::add-mask::$host"
    [[ "$host" =~ ^[a-z0-9-]+\.trycloudflare\.com$ ]]
    echo "peer $(cut -d' ' -f1,2 "$dir/open/key.pub")" > "$dir/known"
    { echo "Host peer"; echo "  HostKeyAlias peer"; echo "  UserKnownHostsFile $dir/known"; echo "  StrictHostKeyChecking yes"
      echo "  User $(cat "$dir/open/user")"; echo "  IdentityFile $dir/key"; echo "  IdentitiesOnly yes"; echo "  BatchMode yes"
      echo "  ServerAliveInterval 10"; echo "  ServerAliveCountMax 6"; echo "  ConnectTimeout 30"; echo "  LogLevel ERROR"
      echo "  ProxyCommand $dir/cloudflared access ssh --hostname $host"; } > "$dir/ssh.conf"
    # The name is a minute old. A resolver asked too early remembers "no such host" for long, so ask one that wasn't, and pin it.
    for _ in $(seq 1 60); do
      ip="$(curl -fsS --max-time 10 -H 'accept: application/dns-json' "https://1.1.1.1/dns-query?name=$host&type=A" 2>/dev/null | jq -r '[.Answer[]? | select(.type == 1) | .data][0] // empty' || true)"
      [[ -n "$ip" ]] && break; sleep 3
    done
    [[ "${ip:-}" =~ ^[0-9.]+$ ]] || { say "the door's name never appeared"; exit 1; }
    say "its name resolves"
    echo "$ip $host" | sudo tee -a /etc/hosts >/dev/null
    for i in $(seq 1 24); do ssh -F "$dir/ssh.conf" peer true 2>"$dir/ssh.err" && break; [[ $i == 24 ]] && { cat "$dir/ssh.err"; exit 1; }; sleep 5; done
    args=(); for p in $PEER_PORTS; do args+=(-L "127.0.0.1:${p%%:*}:127.0.0.1:${p##*:}"); done
    for p in $PEER_BACK; do args+=(-R "127.0.0.1:${p##*:}:127.0.0.1:${p%%:*}"); done
    if ((${#args[@]})); then
      # One connection carries every port. A dropped one is made again, and counted: a test that saw it can say so.
      nohup bash -c 'while :; do echo "up $(date +%s)" >> "$0/link.log"; ssh -F "$0/ssh.conf" -N -o ExitOnForwardFailure=yes "$@" peer 2>>"$0/link.log"; echo "down $(date +%s)" >> "$0/link.log"; sleep 1; done' "$dir" "${args[@]}" >/dev/null 2>&1 &
      sleep 3
    fi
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
