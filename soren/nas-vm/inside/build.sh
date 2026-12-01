#!/bin/sh
# Build container entrypoint (root): firewall, prove it, then provision the base disk as an
# unprivileged user. $1 = uid, $2 = gid, $3 = kvm gid, $4 = provision script, $5 = its argument
# (or -), rest = private "host port" probes that must fail.
set -eu
uid=$1 gid=$2 kvm=$3 script=$4 arg=$5; shift 5
/opt/nas-vm/firewall.sh
while [ $# -ge 2 ]; do
  if curl -s --connect-timeout 4 -o /dev/null "telnet://$1:$2" </dev/null; then
    echo "ISOLATION FAILED: reached $1:$2" >&2; exit 1
  else rc=$?; [ $rc -eq 7 ] || [ $rc -eq 28 ] || { echo "ISOLATION UNPROVEN: $1:$2 curl exit $rc" >&2; exit 1; }
  fi
  echo "blocked: $1:$2"; shift 2
done
curl -sf --connect-timeout 15 -o /dev/null http://deb.debian.org/debian/ || { echo "no route to the internet" >&2; exit 1; }
echo "firewall OK: private addresses refused, internet reachable"
exec setpriv --reuid "$uid" --regid "$gid" --groups "$kvm" --inh-caps=-all "/opt/nas-vm/$script" "$arg"
