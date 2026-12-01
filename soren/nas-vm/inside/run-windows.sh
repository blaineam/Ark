#!/bin/sh
# Windows test VM: fresh overlay plus fresh copies of the firmware variables and TPM state, on a
# container with no network. restrict=on also stops the guest from opening connections.
set -eu
rm -rf /vm/run/overlay.qcow2 /vm/run/state
mkdir -p /vm/run/state
tar -C /vm/run/state -xf "${BASE%.qcow2}.state.tar"
qemu-img create -q -f qcow2 -F qcow2 -b "$BASE" /vm/run/overlay.qcow2
exec /opt/nas-vm/qemu-windows.sh /vm/run/state /vm/run/overlay.qcow2 \
  -netdev user,id=n0,ipv6=off,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22 -device e1000e,netdev=n0 \
  -serial file:/vm/run/console.log
