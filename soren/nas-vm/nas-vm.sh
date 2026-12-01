#!/bin/sh
# Throwaway desktop VMs on a Linux box (the NAS) that has Docker and /dev/kvm but no libvirt access.
# Run FROM THE MAC: every docker command goes over SSH, so no script or disk image sits in a NAS
# share. VM state lives in the Docker volume "soren-vm", inside Docker's root-only directory (some
# NAS systems' ACLs ignore chmod in ordinary shared folders).
#   nas-vm.sh image            build the QEMU container image on the box
#   nas-vm.sh build <desktop>  provision desktops/<desktop>.yaml, or the Windows guest in
#                              desktops/<desktop>/, into a read-only base disk
#   nas-vm.sh up <desktop>     boot a fresh overlay (one VM at a time) and wait for SSH
#   nas-vm.sh ssh <cmd…>       run a command in the guest (no stdin; use put to send a file)
#   nas-vm.sh put <file> <dest> copy a file into the guest
#   nas-vm.sh session <cmd…>   run a command inside the logged-in desktop session
#   nas-vm.sh shot             PNG of the guest's screen on stdout
#   nas-vm.sh click <x> <y> [right]   click on the guest's screen
#   nas-vm.sh wake             wake a guest that went to sleep (S3)
#   nas-vm.sh status <desktop> exit 0 ready to boot, 75 a VM is up, 3 not built, 69 NAS unreachable
#   nas-vm.sh down             stop the VM and delete its disk
# Windows guests: ssh and session take cmd.exe command lines; put wants a destination like
# C:/Users/qa/app.exe. SOREN_VM_SESSION_TIMEOUT limits a Windows session command (seconds).
# SOREN_VM_DOCKER_HOST (required) says where Docker is, e.g. ssh://user@nas. DOCKER_HOST is used
# if it is unset. SOREN_VM_PROBE_SSH_PORT is the box's SSH port, probed by the build firewall check
# (default 22).
# With SOREN_VM_OWNER set (Soren's nas-desktop suites do), `up` stamps the VM with it, and ssh, put,
# session, shot and down exit 75 rather than touch a VM with another owner.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
DOCKER_HOST="${SOREN_VM_DOCKER_HOST:-${DOCKER_HOST:-}}"; export DOCKER_HOST
SSH_PORT="${SOREN_VM_PROBE_SSH_PORT:-22}"
IMG=soren-vm:local
NAME=soren-vm
VOL=soren-vm
NET=soren-vm-build
IMAGE_URL=https://cloud.debian.org/images/cloud/trixie/latest
IMAGE_FILE=debian-13-generic-amd64.qcow2
VM_UID=1000
VM_GID=10

# A tool container: unprivileged, no network unless the caller adds one.
tool() { docker run --rm -i --network none --cap-drop ALL --user "$VM_UID:$VM_GID" -v "$VOL:/vm" --entrypoint sh "$IMG" -ec "$1"; }
online() { docker run --rm -i --cap-drop ALL --security-opt no-new-privileges --user "$VM_UID:$VM_GID" -v "$VOL:/vm" --entrypoint sh "$IMG" -ec "$1"; }
on_host_net() { docker run --rm --network host --cap-drop ALL --entrypoint sh "$IMG" -ec "$1"; }
kvm_gid() { docker run --rm --network none --cap-drop ALL --device /dev/kvm --entrypoint stat "$IMG" -c %g /dev/kvm; }
# Passes stdin through. Callers with nothing to send must add </dev/null: from a caller whose stdin
# never closes (an agent's shell), the command otherwise never returns.
guest() {
  docker exec -i "$NAME" ssh -i /vm/key/id -p 2222 -o BatchMode=yes -o ConnectTimeout=5 \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR qa@127.0.0.1 "$@"
}
# The running VM's id, provided it is ours to touch: any VM when SOREN_VM_OWNER is unset, otherwise
# only the one stamped with it. Prints nothing when no VM is up.
vm_id() {
  found=$(docker container ls -a --no-trunc --filter "name=^/$NAME\$" --format '{{.ID}} {{.Label "soren.owner"}}') || return 69
  [ -n "$found" ] || return 0
  if [ -n "${SOREN_VM_OWNER:-}" ] && [ "${found#* }" != "$SOREN_VM_OWNER" ]; then
    echo "the VM that is up belongs to someone else" >&2; return 75
  fi
  echo "${found%% *}"
}
mine() { [ -z "${SOREN_VM_OWNER:-}" ] || [ -n "$(vm_id)" ] || { echo "our VM is gone" >&2; exit 75; }; }
vm_os() { docker container inspect "$NAME" -f '{{index .Config.Labels "soren.os"}}'; }
os_of() {
  if [ -d "$HERE/desktops/$1" ]; then echo windows
  elif [ -f "$HERE/desktops/$1.yaml" ]; then echo linux
  else echo "no such desktop: $1" >&2; return 1; fi
}
# Fetch each "file sha256 url" line of a list into a volume directory, skipping files that match.
fetch() {
  grep -v '^#' "$2" | online "mkdir -p '$1'; cd '$1'
    while read -r file sum url; do
      echo \"\$sum  \$file\" | sha256sum -c --status 2>/dev/null || curl -fsSL --retry 5 -o \"\$file\" \"\$url\" </dev/null
      echo \"\$sum  \$file\" | sha256sum -c
    done"
}
# Run the firewalled build container: $1 = provision script, $2 = its argument.
build_vm() {
  lan=$(on_host_net 'ip -4 route show default | awk "{print \$3; exit}"')
  self=$(on_host_net "ip -4 route get $lan" | sed -n 's/.* src \([0-9.]*\).*/\1/p')
  kvm=$(kvm_gid)
  docker network inspect "$NET" >/dev/null 2>&1 || docker network create "$NET" >/dev/null
  gw=$(docker network inspect "$NET" -f '{{(index .IPAM.Config 0).Gateway}}')
  rc=0
  # Root only long enough to set the firewall in this container's own network namespace.
  docker run --rm --name "$NAME-build" --network "$NET" --dns 1.1.1.1 \
    --cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --security-opt no-new-privileges \
    --device /dev/kvm --cpus 4 --memory 8g -v "$VOL:/vm" \
    --entrypoint /opt/nas-vm/build.sh "$IMG" "$VM_UID" "$VM_GID" "$kvm" "$1" "$2" \
    "$lan" 80 "$lan" 53 "$self" "$SSH_PORT" "$gw" "$SSH_PORT" || rc=$?
  docker network rm "$NET" >/dev/null
  return $rc
}
mount_sub() { echo "type=volume,src=$VOL,dst=/vm/$1,volume-subpath=$1${2:+,$2}"; }

case ${1:-} in
  image|build|up|ssh|session|put|shot|click|wake|down)
    [ -n "$DOCKER_HOST" ] || { echo "set SOREN_VM_DOCKER_HOST to the Docker host, e.g. ssh://user@nas" >&2; exit 2; } ;;
esac
case ${1:-} in
  image)
    COPYFILE_DISABLE=1 docker build -t "$IMG" --build-arg "VM_UID=$VM_UID" --build-arg "VM_GID=$VM_GID" "$HERE" ;;
  build)
    desktop=${2:?desktop name}; os=$(os_of "$desktop")
    if docker container inspect "$NAME" >/dev/null 2>&1; then echo "a VM is up (nas-vm.sh down)" >&2; exit 75; fi
    tool 'mkdir -p /vm/key /vm/images /vm/build /vm/base /vm/run
          [ -f /vm/key/id ] || ssh-keygen -q -t ed25519 -N "" -C soren-vm -f /vm/key/id'
    key=$(tool 'cat /vm/key/id.pub')
    if [ "$os" = linux ]; then
      # The cloud image, checked against Debian's published SHA-512 (fetched from cloud.debian.org).
      online "cd /vm/images
        curl -fsSL --retry 3 -o SHA512SUMS $IMAGE_URL/SHA512SUMS
        grep ' $IMAGE_FILE\$' SHA512SUMS > wanted
        sha512sum -c --status wanted 2>/dev/null || curl -fsSL --retry 3 -o $IMAGE_FILE $IMAGE_URL/$IMAGE_FILE
        sha512sum -c wanted"
      sed "s|@SSH_KEY@|$key|" "$HERE/desktops/$desktop.yaml" | tool "rm -rf /vm/build/*; cat > /vm/build/user-data
        printf 'instance-id: $desktop-$(date +%s)\nlocal-hostname: soren\n' > /vm/build/meta-data
        cp /vm/images/$IMAGE_FILE /vm/build/base.partial.qcow2
        qemu-img resize -q /vm/build/base.partial.qcow2 20G"
      build_vm provision.sh -
    else
      spec="$HERE/desktops/$desktop"
      iso=$(grep -v '^#' "$spec/media.txt" | awk '{print $1; exit}')
      fetch /vm/images/windows "$spec/media.txt"
      fetch /vm/images/windows "$spec/downloads.txt"
      # The qa password exists only in the VM's volume and inside the isolated guest.
      tool '[ -s /vm/key/win-password ] || (umask 077; echo "Qa1-$(od -An -N18 -tx1 /dev/urandom | tr -d " \n")" > /vm/key/win-password)
            rm -rf /vm/build/*; mkdir -p /vm/build/seed; cp /vm/key/win-password /vm/build/seed/password'
      tool "cat > /vm/build/autounattend.xml; sed -i \"s|@PASSWORD@|\$(cat /vm/key/win-password)|g\" /vm/build/autounattend.xml" < "$spec/autounattend.xml"
      tool 'cat > /vm/build/seed/setup.ps1' < "$spec/setup.ps1"
      tool 'cat > /vm/build/seed/session.ps1' < "$spec/session.ps1"
      echo "$key" | tool 'cat > /vm/build/seed/authorized_keys'
      for f in $(grep -v '^#' "$spec/downloads.txt" | awk '{print $1}'); do tool "cp /vm/images/windows/$f /vm/build/seed/$f"; done
      tool 'mkdir /vm/build/seed/viogpu
        for f in viogpudo.inf viogpudo.cat viogpudo.sys vgpusrv.exe viogpuap.exe viogpures.exe; do
          isoinfo -R -i /vm/images/windows/virtio-win.iso -x /viogpudo/w11/amd64/$f > /vm/build/seed/viogpu/$f
          [ -s /vm/build/seed/viogpu/$f ] || { echo "missing from virtio-win.iso: $f" >&2; exit 1; }
        done'
      build_vm provision-windows.sh "$iso"
      tool "tar -C /vm/build/state -cf /vm/base/$desktop.state.tar.new vars.fd tpm"
    fi
    tool "cd /vm/base
      qemu-img convert -O qcow2 -c /vm/build/base.partial.qcow2 $desktop.qcow2.new
      mv -f $desktop.qcow2.new $desktop.qcow2; chmod 400 $desktop.qcow2
      [ ! -f $desktop.state.tar.new ] || { mv -f $desktop.state.tar.new $desktop.state.tar; chmod 400 $desktop.state.tar; }
      cp /vm/build/console.log $desktop.console.log; rm -rf /vm/build/*; ls -lh $desktop.qcow2" ;;
  up)
    desktop=${2:?desktop name}; os=$(os_of "$desktop")
    if [ "$os" = windows ]; then entry=run-windows.sh; else entry=run.sh; fi
    tool "test -f /vm/base/$desktop.qcow2"
    if docker container inspect "$NAME" >/dev/null 2>&1; then echo "a VM is already up (nas-vm.sh down)" >&2; exit 75; fi
    kvm=$(kvm_gid)
    # The container name is the one-VM lock: a second `docker run` with it fails.
    docker run -d --name "$NAME" --label "soren.os=$os" --label "soren.owner=${SOREN_VM_OWNER:-}" --network none --cap-drop ALL --security-opt no-new-privileges \
      --user "$VM_UID:$VM_GID" --group-add "$kvm" --device /dev/kvm --cpus 4 --memory 8g \
      --mount "$(mount_sub base readonly)" --mount "$(mount_sub key readonly)" --mount "$(mount_sub run)" \
      -e "BASE=/vm/base/$desktop.qcow2" --entrypoint "/opt/nas-vm/$entry" "$IMG" >/dev/null || {
        # Lost a race for the name: say "busy" so a waiting caller tries again.
        other=$(docker container inspect "$NAME" -f '{{index .Config.Labels "soren.owner"}}' 2>/dev/null) &&
          [ "$other" != "${SOREN_VM_OWNER:-}" ] && exit 75
        exit 1; }
    i=0
    until guest 'exit 0' </dev/null 2>/dev/null; do   # a command both shells have
      i=$((i+1)); [ $i -lt 100 ] || { echo "no SSH from the guest" >&2; docker logs "$NAME" >&2; exit 1; }
      sleep 3
    done
    # SSH answers long before the desktop does: wait for the shell, then for the splash to leave.
    if [ "$os" = windows ]; then
      guest 'powershell -NoProfile -Command "foreach ($i in 1..90) { if (Get-Process explorer -ErrorAction SilentlyContinue) { Start-Sleep 10; exit 0 }; Start-Sleep 2 }; exit 1"' </dev/null
    else
      guest 'for i in $(seq 1 90); do pgrep -x plasmashell >/dev/null && ! pgrep -x ksplashqml >/dev/null && sleep 5 && exit 0; sleep 2; done; exit 1' </dev/null
    fi || { echo "the desktop never finished loading" >&2; exit 1; }
    # Windows' hidden "unattended sleep timeout" (2 minutes) would put a guest woken by the host
    # back to sleep. Applied here too so bases built before setup.ps1 set it get it.
    [ "$os" != windows ] || guest 'powercfg /SETACVALUEINDEX SCHEME_CURRENT SUB_SLEEP 7bc4a2f9-d8fc-4469-b07b-33eb785aaca0 0 && powercfg /SETACTIVE SCHEME_CURRENT' </dev/null
    echo "up: $desktop" ;;
  status)
    desktop=${2:?desktop name}; os_of "$desktop" >/dev/null
    docker version >/dev/null 2>&1 || { echo "cannot reach Docker at $DOCKER_HOST" >&2; exit 69; }
    docker image inspect "$IMG" >/dev/null 2>&1 || { echo "no $IMG image (nas-vm.sh image)" >&2; exit 3; }
    up=$(docker container ls -a --filter "name=^/$NAME\$" --filter "name=^/$NAME-build\$" --format '{{.Names}}')
    tool "test -f /vm/base/$desktop.qcow2" || { echo "not built: $desktop" >&2; exit 3; }
    [ -z "$up" ] || { echo "busy: $up"; exit 75; }
    echo ready ;;
  ssh) shift; mine; guest "$@" </dev/null ;;
  session)
    # Run inside the logged-in desktop session (plain SSH has no display): systemd's user manager
    # holds the session's WAYLAND_DISPLAY and friends. Output and exit code come back.
    shift; mine
    if [ "$(vm_os)" = windows ]; then
      job="soren-$(date +%s)-$$"
      guest "mkdir C:\\soren\\jobs\\$job" </dev/null
      printf '@%s\r\n' "$*" | guest "findstr \"^\" > C:\\soren\\jobs\\$job\\command.cmd"
      guest "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\soren\\session.ps1 -Job $job -TimeoutSeconds ${SOREN_VM_SESSION_TIMEOUT:-3600}" </dev/null
    else
      guest "XDG_RUNTIME_DIR=/run/user/\$(id -u) systemd-run --user --quiet --wait --pipe --collect -- $*" </dev/null
    fi ;;
  put)
    mine
    if [ "$(vm_os)" = windows ]; then
      # No `cat` on Windows, and its shells mangle binary stdin: stage in the container, then sftp.
      docker exec -i "$NAME" sh -c 'cat > /tmp/put' < "$2"
      docker exec "$NAME" scp -q -i /vm/key/id -P 2222 -o BatchMode=yes -o StrictHostKeyChecking=no \
        -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR /tmp/put "qa@127.0.0.1:$3"
      docker exec "$NAME" rm -f /tmp/put
    else guest "cat > '$3'" < "$2"; fi ;;
  wake) docker exec "$NAME" sh -c 'echo system_wakeup | socat - UNIX-CONNECT:/tmp/monitor.sock >/dev/null' ;;
  click)
    # A real pointer click at screen pixel x y [left|right], through QEMU's USB tablet (1280x800).
    x=$(( ${2:?x} * 32767 / 1280 )); y=$(( ${3:?y} * 32767 / 800 )); button=${4:-left}
    ev() { printf '{"execute":"input-send-event","arguments":{"events":[%s]}}\n' "$1"; sleep 0.3; }
    replies=$({ printf '{"execute":"qmp_capabilities"}\n'; sleep 0.3
      ev "{\"type\":\"abs\",\"data\":{\"axis\":\"x\",\"value\":$x}},{\"type\":\"abs\",\"data\":{\"axis\":\"y\",\"value\":$y}}"
      ev "{\"type\":\"btn\",\"data\":{\"down\":true,\"button\":\"$button\"}}"
      ev "{\"type\":\"btn\",\"data\":{\"down\":false,\"button\":\"$button\"}}"
    } | docker exec -i "$NAME" socat - UNIX-CONNECT:/tmp/qmp.sock)
    case $replies in *'"error"'*) echo "$replies" >&2; exit 1 ;; esac ;;
  shot)
    mine
    docker exec "$NAME" sh -c 'rm -f /tmp/shot.ppm; echo "screendump /tmp/shot.ppm" | socat - UNIX-CONNECT:/tmp/monitor.sock >/dev/null; sleep 2; pnmtopng /tmp/shot.ppm 2>/dev/null' ;;
  down)
    if [ -n "${SOREN_VM_OWNER:-}" ]; then
      # Remove by id, so a VM someone else boots in the meantime can't be the one deleted.
      id=$(vm_id)
      [ -n "$id" ] || { echo down; exit 0; }
      docker rm -f "$id" >/dev/null
    else
      docker rm -f "$NAME" >/dev/null 2>&1 || true
    fi
    tool 'rm -rf /vm/run/overlay.qcow2 /vm/run/console.log /vm/run/state'
    echo down ;;
  *) sed -n '2,/^set -eu/{/^set -eu/!p;}' "$0"; exit 2 ;;
esac
