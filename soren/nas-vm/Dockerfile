# QEMU and the tools nas-vm.sh needs. No VM images live in here.
FROM debian:13-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends qemu-system-x86 qemu-utils seabios genisoimage \
      openssh-client iptables iproute2 util-linux socat netpbm ca-certificates curl ovmf swtpm \
 && rm -rf /var/lib/apt/lists/*
# ssh refuses to run for a user id with no account.
ARG VM_UID=1000
ARG VM_GID=10
RUN echo "vm:x:${VM_UID}:${VM_GID}::/tmp:/bin/sh" >> /etc/passwd
# A new named volume mounted here takes this ownership and mode.
RUN install -d -m 700 -o ${VM_UID} -g ${VM_GID} /vm
COPY inside /opt/nas-vm
RUN chmod 755 /opt/nas-vm/*.sh
