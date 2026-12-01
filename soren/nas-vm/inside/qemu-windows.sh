#!/bin/sh
# QEMU for a Windows guest: UEFI with Secure Boot and a software TPM 2.0. Disk and network are
# devices Windows has drivers for (NVMe, e1000e). The display is virtio-vga: Setup uses its plain
# VGA mode, and setup.ps1 then adds Red Hat's driver, without which Windows won't offer S3 sleep.
# -vmx: with virtualization extensions exposed, a guest with the display driver hung on wake from
# S3 (kernel spinning, no disk or network); without them it resumes.
# $1 = directory holding vars.fd and tpm/ (absolute: swtpm runs from / once it daemonizes),
# $2 = disk, rest = extra QEMU arguments.
set -eu
state=$1 disk=$2; shift 2
swtpm socket --tpm2 --tpmstate "dir=$state/tpm" --ctrl type=unixio,path=/tmp/tpm.sock --daemon --terminate
exec qemu-system-x86_64 -enable-kvm -smp 4 -m 6G \
  -cpu host,-vmx,hv_relaxed,hv_vapic,hv_spinlocks=0x1fff,hv_time \
  -machine q35,smm=on -global driver=cfi.pflash01,property=secure,value=on -global ICH9-LPC.disable_s3=0 \
  -drive if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.ms.fd \
  -drive if=pflash,format=raw,unit=1,file="$state/vars.fd" \
  -chardev socket,id=chrtpm,path=/tmp/tpm.sock -tpmdev emulator,id=tpm0,chardev=chrtpm -device tpm-crb,tpmdev=tpm0 \
  -drive "file=$disk,if=none,id=os,discard=unmap" -device nvme,drive=os,serial=soren,bootindex=0 \
  -device virtio-vga,xres=1280,yres=800 -device qemu-xhci -device usb-tablet -rtc base=localtime \
  -display none -qmp unix:/tmp/qmp.sock,server=on,wait=off -monitor unix:/tmp/monitor.sock,server=on,wait=off \
  "$@"
