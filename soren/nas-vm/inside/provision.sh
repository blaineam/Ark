#!/bin/sh
# Boots the cloud image once with a cloud-init seed; the guest installs the desktop and powers off.
set -eu
cd /vm/build
genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data
timeout 3600 qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
  -drive file=base.partial.qcow2,if=virtio,discard=unmap \
  -drive file=seed.iso,if=virtio,format=raw,readonly=on \
  -netdev user,id=n0,ipv6=off -device virtio-net-pci,netdev=n0 \
  -display none -serial file:console.log -monitor none -no-reboot
grep -q 'SOREN-PROVISION-OK' console.log || { echo "guest did not report success" >&2; tail -40 console.log >&2; exit 1; }
