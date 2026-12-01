#!/bin/sh
# Test VM: a throwaway overlay on the read-only base. The container has no network at all, and
# restrict=on also stops the guest from opening connections; only SSH comes in, from this container.
set -eu
rm -f /vm/run/overlay.qcow2
qemu-img create -q -f qcow2 -F qcow2 -b "$BASE" /vm/run/overlay.qcow2
exec qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 6G \
  -drive file=/vm/run/overlay.qcow2,if=virtio,discard=unmap \
  -netdev user,id=n0,ipv6=off,restrict=on,hostfwd=tcp:127.0.0.1:2222-:22 -device virtio-net-pci,netdev=n0 \
  -device virtio-vga,xres=1280,yres=800 -device qemu-xhci -device usb-tablet \
  -display none -qmp unix:/tmp/qmp.sock,server=on,wait=off -serial file:/vm/run/console.log -monitor unix:/tmp/monitor.sock,server=on,wait=off
