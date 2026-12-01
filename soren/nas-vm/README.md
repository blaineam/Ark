# nas-vm: throwaway desktop VMs for real-session QA

Hosted CI runners and containers (see a project's `desktop-qa.yml`) prove builds and tests. They
have no real desktop: no tray, window manager or Wayland compositor. `nas-vm.sh` boots one on the
NAS, from the Mac, with plain Docker (no libvirt access or root on the NAS needed).

Set `SOREN_VM_DOCKER_HOST` (for example `ssh://user@nas`). If the box's SSH port isn't 22, also set
`SOREN_VM_PROBE_SSH_PORT`, which the build firewall check probes.

```bash
./nas-vm.sh image                 # once, and after changing Dockerfile or inside/
./nas-vm.sh build debian13-kde    # base disk, about 15 minutes; rebuild to update packages
./nas-vm.sh up debian13-kde       # fresh VM, desktop loaded, in about a minute
./nas-vm.sh put app.tar.gz /tmp/app.tar.gz
./nas-vm.sh ssh 'cd /tmp && tar -xzf app.tar.gz'
./nas-vm.sh session /tmp/app/run  # inside the desktop session (plain ssh has no display)
./nas-vm.sh click 1010 769        # real pointer click, 1280x800 screen
./nas-vm.sh shot > screen.png
./nas-vm.sh down                  # deletes everything the run wrote
```

`session` waits for the command to finish. For an app that should stay running, start it with
`ssh 'XDG_RUNTIME_DIR=/run/user/1000 systemd-run --user --unit=app -- /path/to/app'`.

To run a project's checks this way from `soren run`, use a
[`nas-desktop` suite](../docs/config.md#nas-desktop). `SOREN_VM_OWNER=<token>` is how it keeps to
its own VM: `up` stamps the VM, and `ssh`, `put`, `session`, `shot` and `down` exit 75 rather than
touch a VM stamped otherwise. Without it, every command acts on whatever VM is up, so don't run
`down` by hand without checking whose it is.

## Windows 11

`windows11` is the 90-day **Windows 11 Enterprise Evaluation** (x64, en-US), installed unattended.
**Building it accepts Microsoft's evaluation license terms** (`AcceptEula` in
`desktops/windows11/autounattend.xml`). Only build it if you accept them.

```bash
./nas-vm.sh build windows11        # about 55 minutes on the NAS; needs the internet
./nas-vm.sh up windows11           # 2 to 3 minutes
./nas-vm.sh put test.exe C:/Users/qa/test.exe
./nas-vm.sh session 'set MYAPP_E2E=1&& C:\Users\qa\test.exe'   # exit code and output come back
./nas-vm.sh shot > screen.png
./nas-vm.sh down
```

- **`ssh` and `session` take `cmd.exe` command lines.** For PowerShell 5.1, call `powershell`.
- **`session` runs in the signed-in desktop, unelevated**, through a one-off scheduled task.
  `ssh` is elevated and has no desktop. `SOREN_VM_SESSION_TIMEOUT` (seconds, default 3600) ends a
  hung command with exit 124.
- **Baked in:** NTFS, local user `qa` with autologin, OpenSSH (key only), LibreOffice, Vim,
  Windows Search and Defender (definitions frozen at build time). No WinFsp. Test VMs have no
  network, so anything else a test needs must be added to the base.
- **Machine:** UEFI with Secure Boot and a software TPM 2.0 (no setup bypasses). Each `up` gets a
  fresh disk, firmware variables and TPM state. Disk and network use drivers Windows ships; the
  display uses Red Hat's signed `viogpudo` from virtio-win. Virtualization extensions are hidden
  from the guest, so no Hyper-V, WSL 2 or virtualization-based security inside it.
- **Sleep is not reliable.** Windows offers S3, and when the guest suspends itself (for example
  with .NET's `Application.SetSuspendState`), `./nas-vm.sh wake` resumes it most of the time:
  **18 of 21 wakes** with the current display driver and hidden virtualization; the other 3 hung
  Windows partway through resume (no disk or network activity, one CPU looping). `down` and `up`
  is the only recovery. Dropping the `hv_*` CPU flags did not fix it. A `session` command that was
  running when the guest slept has **not** been seen to return (tried once; that wake hung).
  Treat sleep tests as retryable, with your own time limit, and don't gate a release on them.
  Windows' basic display driver offers no S3 at all; with the Red Hat driver and virtualization
  exposed, the one wake tried also hung. `up` sets the 2-minute "unattended sleep timeout" to
  never, so a woken guest stays awake.
- **If a guest stops answering,** `down` and `up`. One freshly booted VM stopped answering SSH
  without any sleep (once in about a dozen boots; five more boots watched for 4 minutes each were
  fine). The cause is unknown.
- **Leaving a console program running:** use `start "" program`, not `start /b`, which ties it to
  the session command's console.
- **Expiry:** rebuild the base before the evaluation's 90 days run out. The ISO and installers are
  pinned by SHA-256 (`media.txt`, `downloads.txt`). When Microsoft replaces the ISO, the checksum
  fails; take the new one from the page linked in `media.txt`.
- **The `qa` password** is generated in the VM volume and never stored in this repo. It is readable
  inside the guest (autologin needs it).

## Isolation

- **Test VMs** run in a container with `--network none`, no capabilities, an unprivileged user and
  only `/dev/kvm`; QEMU also uses `restrict=on`. The guest can't reach anything. Commands go through
  `docker exec`. No ports are published and no NAS share is mounted. The base disk is read-only.
- **Builds** need packages, so that container has a network. Before the VM starts, iptables rules in
  the container's own namespace refuse private, Tailscale and link-local ranges and all IPv6
  (`inside/firewall.sh`). `inside/build.sh` probes the router, the NAS and the Docker gateway and
  aborts unless each is refused. The NAS firewall is not touched. Your public address is not blocked.
- State lives in the Docker volume `soren-vm`. Ordinary shares on some NAS systems ignore `chmod`.
- Never attach a self-hosted GitHub runner for a public repo to these VMs.

One VM at a time (`up` and `build` exit 75 when one is up): 4 vCPUs, 6 GB guest, 8 GB container.
