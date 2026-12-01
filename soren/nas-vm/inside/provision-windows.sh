#!/bin/sh
# Installs Windows onto an empty disk from the evaluation ISO plus a seed CD, unattended.
# The guest reports over serial and powers itself off. $1 = ISO file name.
set -eu
cd /vm/build
genisoimage -quiet -output seed.iso -volid SOREN -joliet -joliet-long -rock -graft-points \
  autounattend.xml=autounattend.xml soren=seed
rm -rf state && mkdir -p state/tpm && cp /usr/share/OVMF/OVMF_VARS_4M.ms.fd state/vars.fd
qemu-img create -q -f qcow2 base.partial.qcow2 64G
: > console.log
# The CD asks "press any key to boot" once, a few seconds in. The disk is empty, so it boots
# first only on later reboots, where the unanswered prompt falls through to the disk.
( for _ in $(seq 1 25); do sleep 1; echo 'sendkey ret' | socat - UNIX-CONNECT:/tmp/monitor.sock >/dev/null 2>&1 || true; done ) &
timeout 7200 /opt/nas-vm/qemu-windows.sh /vm/build/state base.partial.qcow2 \
  -drive "file=/vm/images/windows/$1,if=none,id=cd0,media=cdrom,readonly=on" -device ide-cd,drive=cd0,bus=ide.0,bootindex=1 \
  -drive file=seed.iso,if=none,id=cd1,media=cdrom,readonly=on -device ide-cd,drive=cd1,bus=ide.1 \
  -netdev user,id=n0,ipv6=off -device e1000e,netdev=n0 \
  -serial file:console.log
grep -q 'SOREN-PROVISION-OK' console.log || { echo "guest did not report success" >&2; cat console.log >&2; exit 1; }
