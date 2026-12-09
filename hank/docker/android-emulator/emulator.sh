#!/usr/bin/env bash
# Start or stop the headless Android emulator container on a Docker host that has /dev/kvm.
#   DOCKER_HOST=ssh://nas ./emulator.sh build        build the image on that host (native x86_64)
#   DOCKER_HOST=ssh://nas ./emulator.sh start        cold-boot and wait until Android has booted
#   DOCKER_HOST=ssh://nas ./emulator.sh stop
# The emulator listens on the Docker host's LOOPBACK only: console $EMU_PORT, adb $EMU_PORT+1 (the container
# uses host networking, so pick ports nothing else uses; 5580 was taken on the NAS). Reach adb from elsewhere
# with an SSH tunnel (ssh -L 127.0.0.1:P:127.0.0.1:P host), never by publishing the port.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
NAME="${EMU_CONTAINER:-android-emulator}"
PORT="${EMU_PORT:-5584}"
case "${1:-}" in
  build) docker build -t android-emulator:local "$here" ;;
  start)
    docker rm -f "$NAME" >/dev/null 2>&1 || true
    kvm_gid="$(docker run --rm --device /dev/kvm alpine stat -c %g /dev/kvm)"
    docker run -d --name "$NAME" --network host --device /dev/kvm --group-add "$kvm_gid" \
      --cpus "${EMU_CPUS:-4}" --memory "${EMU_MEM:-4g}" -e EMU_PORT="$PORT" -e EMU_EXTRA="-no-metrics ${EMU_EXTRA:-}" \
      android-emulator:local >/dev/null
    for _ in $(seq 1 120); do
      [ "$(docker exec "$NAME" adb -s "emulator-$PORT" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = 1 ] && { echo "emulator-$PORT booted"; exit 0; }
      sleep 3
    done
    docker logs --tail 20 "$NAME" >&2; echo "emulator did not boot" >&2; exit 1 ;;
  stop) docker rm -f "$NAME" >/dev/null 2>&1 || true ;;
  *) echo "usage: emulator.sh build|start|stop" >&2; exit 2 ;;
esac
