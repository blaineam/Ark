#!/bin/sh
# Runs as root in the BUILD container's own network namespace (never the NAS's): the VM being built
# may reach the internet for packages, and nothing private. QEMU's user networking makes the
# guest's connections from this namespace, so these rules bind the guest too. Fails closed.
set -eu
iptables -A OUTPUT -o lo -j ACCEPT
for net in 0.0.0.0/8 10.0.0.0/8 100.64.0.0/10 169.254.0.0/16 172.16.0.0/12 192.0.0.0/24 \
           192.100.0.0/16 192.168.0.0/16 198.18.0.0/15 224.0.0.0/4 240.0.0.0/4; do
  iptables -A OUTPUT -d "$net" -j REJECT
done
ip6tables -A OUTPUT -o lo -j ACCEPT
ip6tables -A OUTPUT -j REJECT
