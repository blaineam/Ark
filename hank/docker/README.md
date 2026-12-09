# Hank exec node container

Runs `hank node --allow-exec` so a Linux box (a NAS, a server) can run `hank cluster exec` jobs, e.g. Soren's
cargo and cmd suites. Remote execution is remote code execution as the node's user, so this node lives in a
locked-down container, published only on your private network.

Image: Hank (built from this repo), Rust (rustup toolchain, gcc, make, pkg-config, libssl-dev), Node 22,
python3, git, bash, Go. Runs as uid 10001; all state is on the named volume `hank-node-data` (`/home/hank/.hank`:
token, workspaces, cargo caches).

## Deploy / update

```sh
export DOCKER_HOST=ssh://nas               # a Docker host you can reach
export HANK_PUBLISH_ADDR=100.x.y.z         # that host's tailnet address
export HANK_NODE_NAME=nas                  # optional
scripts/deploy-node.sh                     # builds ON the host (native arch), then restarts the container
docker exec hank-node hank node token | hank cluster add nas http://100.x.y.z:7878   # enrol, once
hank cluster status
```

Re-running the script updates the image and recreates the container; the volume (and so the token and caches)
survives. It only touches `hank-node` and `hank-node-data`, and builds at low CPU priority (legacy builder,
4 CPUs max) so a busy host stays usable.

## Day to day

```sh
docker logs -f hank-node
docker restart hank-node
# rotate the token (then enrol again as above):
docker exec hank-node rm /home/hank/.hank/node-token && docker restart hank-node
# remove everything (add `docker volume rm hank-node-data` to drop the token and caches too):
docker rm -f hank-node
```

## Security model

- Port 7878 is published on the tailnet address only (never `0.0.0.0` or a LAN address; the script refuses
  anything outside 100.64.0.0/10). `0.0.0.0` in the entrypoint is inside the container only.
- Container limits: 6 CPUs, 12 GB RAM with no swap, 2048 pids, all capabilities dropped, `no-new-privileges`,
  not privileged, no Docker socket, no host network.
- Auth is a 256-bit bearer token generated on first start inside the volume; it is never logged. Treat
  `~/.hank/cluster.json` on enrolled machines as secret.
- Jobs run as the same unprivileged user as the node, with a scrubbed environment (no node env) and a private
  workspace and HOME. A job *can* read the node's token file by absolute path, but only someone who already holds
  the token can submit jobs, so that grants nothing new; never run untrusted jobs here.
- `hank cluster exec` exit codes are clamped to 1-63 (64+ is reserved: 74 infrastructure, 75 busy, 124 timeout),
  so a failing `cargo test` (101) exits 63. Zero and non-zero are preserved.

## Android emulator container

`android-emulator/` runs a headless x86_64 Android emulator (API 35, Google APIs) on any Docker host with
`/dev/kvm`, so a Mac does not have to run one. `emulator.sh build|start|stop` (with `DOCKER_HOST` pointing at the
host). It listens on that host's loopback only (console `EMU_PORT`, adb `EMU_PORT+1`, default 5584/5585); reach it
with an SSH tunnel. Choose ports nothing else holds: if the console port is taken, adb quietly talks to the other
service and reports the device `offline`.
