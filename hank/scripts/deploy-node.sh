#!/usr/bin/env bash
# Build and (re)start the Hank exec node container on a Docker host. Idempotent: run it again to update.
#   DOCKER_HOST      (required) the Docker host, e.g. ssh://nas; the image is built ON it (native arch)
#   HANK_PUBLISH_ADDR (required) that host's Tailscale/WireGuard address (100.64.0.0/10); never 0.0.0.0 or a LAN address
#   HANK_NODE_NAME   node name (default hank-node)
set -euo pipefail
: "${DOCKER_HOST:?set DOCKER_HOST, e.g. ssh://nas}"
: "${HANK_PUBLISH_ADDR:?set HANK_PUBLISH_ADDR to the tailnet address of the Docker host}"
export DOCKER_HOST
NODE_NAME="${HANK_NODE_NAME:-hank-node}"
NODE_BIND="$HANK_PUBLISH_ADDR"
case "$NODE_BIND" in
  100.6[4-9].*|100.[7-9][0-9].*|100.1[01][0-9].*|100.12[0-7].*) ;;
  *) echo "refusing to publish on '$NODE_BIND': it must be a tailnet address in 100.64.0.0/10" >&2; exit 2;;
esac
HERE="$(cd "$(dirname "$0")/.." && pwd)"

echo "== docker host $DOCKER_HOST (other containers are left alone)"
docker ps --format '  {{.Names}}\t{{.Status}}'
echo "== load: $(docker run --rm --pid=host --network=none debian:trixie-slim cat /proc/loadavg 2>/dev/null || echo unknown)"
LOAD="$(docker run --rm --pid=host --network=none debian:trixie-slim cut -d' ' -f1 /proc/loadavg 2>/dev/null || echo 0)"
LOADINT="${LOAD%%.*}"; if [ "${LOADINT:-0}" -gt 8 ] 2>/dev/null; then echo "load is high ($LOAD): building at low CPU priority"; fi

echo "== build image (on the host, low priority, 4 CPUs max)"
# The legacy builder takes CPU limits (BuildKit does not); a staged context keeps the upload small.
CTX="$(mktemp -d)"; trap 'rm -rf "$CTX"' EXIT
cp -R "$HERE/Cargo.toml" "$HERE/Cargo.lock" "$HERE/src" "$CTX/"; cp "$HERE/docker/Dockerfile.node" "$CTX/Dockerfile"
DOCKER_BUILDKIT=0 docker build --cpu-shares 128 --cpu-quota 400000 -t hank-node:latest "$CTX"

echo "== (re)start container"
docker rm -f hank-node >/dev/null 2>&1 || true
docker volume create hank-node-data >/dev/null
docker run -d --name hank-node --restart unless-stopped \
  --cpus 6 --memory 12g --memory-swap 12g --pids-limit 2048 \
  --cap-drop ALL --security-opt no-new-privileges \
  -v hank-node-data:/home/hank/.hank \
  -p "$NODE_BIND:7878:7878" \
  hank-node:latest node --listen 0.0.0.0:7878 --any-interface --allow-exec --name "$NODE_NAME" >/dev/null

# a fresh named volume is root-owned only if the image dir was not seeded; verify the node came up
sleep 2
docker ps --filter name=hank-node --format '== {{.Names}}: {{.Status}} {{.Ports}}'
docker logs hank-node 2>&1 | tail -3
echo "Enrol from your machine (with DOCKER_HOST set as above) (the token never touches the terminal):"
echo "  docker exec hank-node hank node token | hank cluster add $NODE_NAME http://$NODE_BIND:7878"
