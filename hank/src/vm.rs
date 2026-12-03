//! Guest VMs. QEMU for Linux and Windows (hardware-accelerated, disposable copy-on-write overlays,
//! screen + input over QMP so it works for any guest OS), Tart for macOS guests on Apple silicon.
//!
//! A guest is a definition in ~/.hank/vms/<name>/vm.json. A disposable guest (the default) boots
//! from a fresh overlay on an untouched base image and the overlay is deleted at shutdown.

use crate::arm::{Arm, Device};
use crate::qmp::{parse_chord, Qmp};
use crate::setup::image_dir;
use crate::util::{fail, home, run, run_ok, which, Error, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};

pub struct VmArm;

const T: Duration = Duration::from_secs(60);

pub fn root() -> PathBuf {
    home().join(".hank/vms")
}
fn dir(name: &str) -> PathBuf {
    root().join(name)
}

#[derive(Clone, Debug)]
pub struct Def {
    pub name: String,
    pub os: String,
    pub backend: String,
    pub base: String,
    pub cpus: u64,
    pub mem_mb: u64,
    pub width: i64,
    pub height: i64,
    pub user: String,
    pub ephemeral: bool,
    pub desktop: String,
    pub disk_gb: u64,
}

impl Def {
    fn to_json(&self) -> Value {
        json!({"name":self.name,"os":self.os,"backend":self.backend,"base":self.base,"cpus":self.cpus,"mem_mb":self.mem_mb,"width":self.width,"height":self.height,"user":self.user,"ephemeral":self.ephemeral,"desktop":self.desktop,"disk_gb":self.disk_gb})
    }
    fn from_json(v: &Value) -> Result<Def> {
        let s = |k: &str| v[k].as_str().map(str::to_string).ok_or_else(|| Error::Msg(format!("vm.json missing `{k}`")));
        Ok(Def {
            name: s("name")?,
            os: s("os")?,
            backend: s("backend")?,
            base: s("base")?,
            cpus: v["cpus"].as_u64().unwrap_or(2),
            mem_mb: v["mem_mb"].as_u64().unwrap_or(4096),
            width: v["width"].as_i64().unwrap_or(1280),
            height: v["height"].as_i64().unwrap_or(800),
            user: v["user"].as_str().unwrap_or("hank").to_string(),
            ephemeral: v["ephemeral"].as_bool().unwrap_or(true),
            desktop: v["desktop"].as_str().unwrap_or("none").to_string(),
            disk_gb: v["disk_gb"].as_u64().unwrap_or(0),
        })
    }
}

pub fn valid_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 40 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn load(name: &str) -> Result<Def> {
    if !valid_name(name) {
        return fail(format!("bad VM name `{name}`"));
    }
    let text = fs::read_to_string(dir(name).join("vm.json")).map_err(|_| Error::Msg(format!("no VM named `{name}` (hank vm_create first; `hank devices` lists them)")))?;
    Def::from_json(&serde_json::from_str(&text)?)
}

fn run_state(name: &str) -> Option<Value> {
    serde_json::from_str(&fs::read_to_string(dir(name).join("run.json")).ok()?).ok()
}

use crate::sys::{detach, kill_pid, pid_alive};

fn running(d: &Def) -> bool {
    if d.backend == "tart" {
        let vm = run_state(&d.name).and_then(|s| s["tart_vm"].as_str().map(str::to_string)).unwrap_or_else(|| d.base.clone());
        return run_ok("tart", &["list", "--format", "json"], T).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).map(|v| v.as_array().into_iter().flatten().any(|e| e["Name"] == vm && e["Running"] == true)).unwrap_or(false);
    }
    run_state(&d.name).and_then(|s| s["pid"].as_i64()).map(|p| pid_alive(p as i32)).unwrap_or(false)
}

// ---------- host / machine description ----------

fn arm64() -> bool {
    std::env::consts::ARCH == "aarch64"
}

fn accel() -> &'static str {
    if cfg!(target_os = "macos") {
        "hvf"
    } else if cfg!(windows) {
        "whpx"
    } else if Path::new("/dev/kvm").exists() {
        "kvm"
    } else {
        "tcg"
    }
}

fn qemu_bin() -> &'static str {
    if arm64() { "qemu-system-aarch64" } else { "qemu-system-x86_64" }
}

fn firmware() -> Option<PathBuf> {
    if !arm64() {
        return None; // SeaBIOS is built in
    }
    ["/opt/homebrew/share/qemu/edk2-aarch64-code.fd", "/usr/local/share/qemu/edk2-aarch64-code.fd", "/usr/share/qemu-efi-aarch64/QEMU_EFI.fd", "/usr/share/AAVMF/AAVMF_CODE.fd"].iter().map(PathBuf::from).find(|p| p.is_file())
}

fn ssh_key() -> Result<PathBuf> {
    let key = home().join(".hank/id_ed25519");
    if !key.is_file() {
        fs::create_dir_all(home().join(".hank"))?;
        run_ok("ssh-keygen", &["-q", "-t", "ed25519", "-N", "", "-C", "hank", "-f", &key.to_string_lossy()], T)?;
    }
    Ok(key)
}

fn free_port() -> Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

pub fn qemu_args(d: &Def, disk: &Path, run_dir: &Path, ssh_port: u16, cloud_port: Option<u16>, window: bool, qmp_listen: &str) -> Vec<String> {
    let mut a: Vec<String> = Vec::new();
    let mut push = |xs: &[&str]| a.extend(xs.iter().map(|x| x.to_string()));
    if arm64() {
        push(&["-machine", "virt,highmem=on", "-cpu", if accel() == "tcg" { "max" } else { "host" }]);
    } else {
        push(&["-machine", "q35", "-cpu", if accel() == "tcg" { "max" } else { "host" }]);
    }
    a.extend(["-accel".into(), accel().into(), "-smp".into(), d.cpus.to_string(), "-m".into(), d.mem_mb.to_string()]);
    if let Some(fw) = firmware() {
        a.extend(["-bios".into(), fw.to_string_lossy().into_owned()]);
    }
    let gpu = if d.os == "windows" && arm64() { "ramfb".to_string() } else { format!("virtio-gpu-pci,xres={},yres={}", d.width, d.height) };
    a.extend(["-device".into(), gpu, "-device".into(), "qemu-xhci".into(), "-device".into(), "usb-kbd".into(), "-device".into(), "usb-tablet".into()]);
    a.extend(["-drive".into(), format!("file={},if=none,id=d0,format=qcow2,discard=unmap", disk.display()), "-device".into(), "virtio-blk-pci,drive=d0".into()]);
    a.extend(["-netdev".into(), format!("user,id=n0,hostfwd=tcp:127.0.0.1:{ssh_port}-:22"), "-device".into(), "virtio-net-pci,netdev=n0".into()]);
    a.extend(["-qmp".into(), qmp_listen.to_string()]);
    a.extend(["-serial".into(), format!("file:{}", run_dir.join("console.log").display())]);
    a.extend(["-pidfile".into(), run_dir.join("qemu.pid").to_string_lossy().into_owned()]);
    if let Some(p) = cloud_port {
        a.extend(["-smbios".into(), format!("type=1,serial=ds=nocloud;s=http://10.0.2.2:{p}/")]);
    }
    if d.os == "windows" && cfg!(unix) && which("swtpm").is_some() {
        a.extend(["-chardev".into(), format!("socket,id=chrtpm,path={}", run_dir.join("swtpm.sock").display()), "-tpmdev".into(), "emulator,id=tpm0,chardev=chrtpm".into(), "-device".into(), if arm64() { "tpm-tis-device,tpmdev=tpm0".into() } else { "tpm-crb,tpmdev=tpm0".into() }]);
    }
    if window {
        a.extend(["-display".into(), if cfg!(target_os = "macos") { "cocoa".into() } else { "gtk".into() }]);
    } else {
        a.extend(["-display".into(), "none".into()]);
    }
    if cfg!(unix) {
        a.extend(["-daemonize".into()]); // Windows hosts have no -daemonize; boot_qemu spawns detached instead
    }
    a
}

/// (what QEMU listens on, what Hank connects to). Unix sockets live in the private run dir; Windows
/// has none, so it falls back to a loopback port.
fn qmp_endpoints(run_dir: &Path) -> Result<(String, String)> {
    if cfg!(unix) {
        let p = run_dir.join("qmp.sock");
        Ok((format!("unix:{},server,nowait", p.display()), format!("unix:{}", p.display())))
    } else {
        let port = free_port()?;
        Ok((format!("tcp:127.0.0.1:{port},server=on,wait=off"), format!("tcp:127.0.0.1:{port}")))
    }
}

pub fn cloud_user_data(user: &str, pubkey: &str, desktop: &str) -> String {
    let mut t = format!("#cloud-config\nusers:\n  - name: {user}\n    sudo: ALL=(ALL) NOPASSWD:ALL\n    shell: /bin/bash\n    lock_passwd: true\n    ssh_authorized_keys:\n      - {}\nssh_pwauth: false\n", pubkey.trim());
    if desktop == "xfce" {
        // The cloud kernel has no display drivers, so a desktop needs the regular kernel too.
        let kernel = if arm64() { "linux-image-arm64" } else { "linux-image-amd64" };
        t.push_str(&format!("package_update: true\npackages:\n  - {kernel}\n  - xfce4\n  - lightdm\n  - dbus-x11\n  - xterm\nwrite_files:\n  - path: /etc/lightdm/lightdm.conf.d/50-hank.conf\n    content: |\n      [Seat:*]\n      autologin-user={user}\n      autologin-session=xfce\nruncmd:\n  - [systemctl, set-default, graphical.target]\n"));
    }
    t
}

/// Tiny NoCloud datasource: the guest fetches user-data and meta-data from the host over QEMU's
/// user network (10.0.2.2), so no ISO tooling is needed on any host OS.
fn serve_cloud_init(user_data: String, meta_data: String, stop: Arc<AtomicBool>) -> Result<u16> {
    let l = TcpListener::bind("127.0.0.1:0")?;
    l.set_nonblocking(true)?;
    let port = l.local_addr()?.port();
    thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match l.accept() {
                Ok((mut s, _)) => {
                    let _ = s.set_nonblocking(false);
                    let _ = s.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 2048];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.split_whitespace().nth(1).unwrap_or("");
                    let (code, body) = match path.trim_end_matches('/').rsplit('/').next().unwrap_or("") {
                        "user-data" => ("200 OK", user_data.clone()),
                        "meta-data" => ("200 OK", meta_data.clone()),
                        "vendor-data" => ("200 OK", String::new()),
                        _ => ("404 Not Found", String::new()),
                    };
                    let _ = write!(s, "HTTP/1.1 {code}\r\nContent-Length: {}\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n{body}", body.len());
                }
                Err(_) => thread::sleep(Duration::from_millis(100)),
            }
        }
    });
    Ok(port)
}

fn ssh_opts(key: &Path, port: u16) -> Vec<String> {
    ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=5", "-i", &key.to_string_lossy(), "-p", &port.to_string()].iter().map(|s| s.to_string()).collect()
}

fn ssh_run(d: &Def, cmd: &str, timeout: Duration) -> Result<String> {
    let st = run_state(&d.name).ok_or_else(|| Error::Msg(format!("`{}` is not running", d.name)))?;
    let port = st["ssh_port"].as_u64().ok_or_else(|| Error::Msg("no ssh port recorded".into()))? as u16;
    let mut args = ssh_opts(&ssh_key()?, port);
    args.push(format!("{}@127.0.0.1", d.user));
    args.push(cmd.to_string());
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    let o = run("ssh", &refs, timeout)?;
    let text = format!("{}{}", String::from_utf8_lossy(&o.stdout), o.stderr);
    if o.code != 0 {
        return fail(format!("exit {}: {}", o.code, text.trim()));
    }
    Ok(text)
}

fn scp(d: &Def, from: &str, to: &str, upload: bool) -> Result<()> {
    let st = run_state(&d.name).ok_or_else(|| Error::Msg(format!("`{}` is not running", d.name)))?;
    let port = st["ssh_port"].as_u64().unwrap_or(0).to_string();
    let key = ssh_key()?;
    let remote = |p: &str| format!("{}@127.0.0.1:{p}", d.user);
    let (src, dst) = if upload { (from.to_string(), remote(to)) } else { (remote(from), to.to_string()) };
    let args = ["-q", "-r", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-i", &key.to_string_lossy(), "-P", &port, &src, &dst];
    run_ok("scp", &args, Duration::from_secs(900)).map(|_| ())
}

fn qmp_of(d: &Def) -> Result<Qmp> {
    if d.backend != "qemu" {
        return Err(Error::Unsupported(format!("`{}` is a {} guest; screen and input control needs the qemu backend", d.name, d.backend)));
    }
    qmp_connect(&d.name)
}

fn qmp_connect(name: &str) -> Result<Qmp> {
    let spec = run_state(name).and_then(|s| s["qmp"].as_str().map(str::to_string)).ok_or_else(|| Error::Msg(format!("`{name}` is not running")))?;
    Qmp::connect(&spec)
}

fn qimg_format(path: &str) -> Result<String> {
    let t = run_ok("qemu-img", &["info", "--output=json", path], T)?;
    let v: Value = serde_json::from_str(&t)?;
    Ok(v["format"].as_str().unwrap_or("raw").to_string())
}

fn boot_qemu(d: &Def, window: bool, reuse: bool) -> Result<()> {
    if which(qemu_bin()).is_none() || which("qemu-img").is_none() {
        return fail("QEMU not installed: run `hank setup --platforms guest-linux`");
    }
    if !Path::new(&d.base).is_file() {
        return fail(format!("base image {} not found (run `hank setup --platforms guest-linux` or pass image=...)", d.base));
    }
    let vdir = dir(&d.name);
    let rdir = vdir.join("run");
    let _ = fs::remove_dir_all(&rdir);
    fs::create_dir_all(&rdir)?;
    let overlay = vdir.join("disk.qcow2");
    if !reuse && (d.ephemeral || !overlay.is_file()) {
        let _ = fs::remove_file(&overlay);
        let fmt = qimg_format(&d.base)?;
        run_ok("qemu-img", &["create", "-q", "-f", "qcow2", "-b", &d.base, "-F", &fmt, &overlay.to_string_lossy()], T)?;
        if d.disk_gb > 0 {
            run_ok("qemu-img", &["resize", "-q", &overlay.to_string_lossy(), &format!("{}G", d.disk_gb)], T)?;
        }
    }
    let key = ssh_key()?;
    let pubkey = fs::read_to_string(format!("{}.pub", key.display()))?;
    let ssh_port = free_port()?;
    let stop = Arc::new(AtomicBool::new(false));
    let cloud_port = if d.os == "linux" {
        let meta = format!("instance-id: hank-{}-{}\nlocal-hostname: {}\n", d.name, std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|t| t.as_secs()).unwrap_or(0), d.name);
        Some(serve_cloud_init(cloud_user_data(&d.user, &pubkey, &d.desktop), meta, stop.clone())?)
    } else {
        None
    };
    if d.os == "windows" && cfg!(unix) && which("swtpm").is_some() {
        let sdir = vdir.join("tpm");
        fs::create_dir_all(&sdir)?;
        run_ok("swtpm", &["socket", "--tpmstate", &format!("dir={}", sdir.display()), "--ctrl", &format!("type=unixio,path={}", rdir.join("swtpm.sock").display()), "--tpm2", "--daemon"], T)?;
    }
    let (qmp_listen, qmp_connect_spec) = qmp_endpoints(&rdir)?;
    let args = qemu_args(d, &overlay, &rdir, ssh_port, cloud_port, window, &qmp_listen);
    let mut cmd = Command::new(qemu_bin());
    cmd.args(&args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    detach(&mut cmd);
    if cfg!(unix) {
        // -daemonize: the launcher exits once the VM is up, so its exit status is the result.
        let out = cmd.output().map_err(|e| Error::Msg(format!("cannot start QEMU: {e}")))?;
        if !out.status.success() {
            stop.store(true, Ordering::Relaxed);
            return fail(format!("QEMU failed: {}", String::from_utf8_lossy(&out.stderr).trim()));
        }
    } else {
        cmd.spawn().map_err(|e| Error::Msg(format!("cannot start QEMU: {e}")))?;
        let t0 = Instant::now();
        while !rdir.join("qemu.pid").is_file() {
            if t0.elapsed() > Duration::from_secs(30) {
                stop.store(true, Ordering::Relaxed);
                return fail("QEMU did not start (no pid file after 30 s)");
            }
            thread::sleep(Duration::from_millis(200));
        }
    }
    let pid: i64 = fs::read_to_string(rdir.join("qemu.pid")).ok().and_then(|t| t.trim().parse().ok()).unwrap_or(0);
    fs::write(vdir.join("run.json"), json!({"pid": pid, "ssh_port": ssh_port, "qmp": qmp_connect_spec}).to_string())?;
    if d.os != "linux" {
        stop.store(true, Ordering::Relaxed);
        return Ok(()); // no SSH contract for Windows guests; drive them by screen, or exec once OpenSSH is on
    }
    let start = Instant::now();
    let mut args = ssh_opts(&key, ssh_port);
    args.push(format!("{}@127.0.0.1", d.user));
    args.push("true".into());
    let refs: Vec<&str> = args.iter().map(String::as_str).collect();
    loop {
        if run("ssh", &refs, Duration::from_secs(10)).map(|o| o.code == 0).unwrap_or(false) {
            if d.desktop != "none" && !vdir.join("desktop-ready").exists() {
                finish_desktop_install(d, &refs)?;
            }
            stop.store(true, Ordering::Relaxed);
            return Ok(());
        }
        if !pid_alive(pid as i32) {
            stop.store(true, Ordering::Relaxed);
            return fail("QEMU exited while booting");
        }
        if start.elapsed() > Duration::from_secs(420) {
            stop.store(true, Ordering::Relaxed);
            let _ = shutdown_qemu(d, false);
            return fail("guest did not accept SSH within 7 minutes");
        }
        thread::sleep(Duration::from_secs(2));
    }
}

/// First boot of a desktop guest: wait for cloud-init to finish installing, reboot into the new
/// kernel and desktop, wait for SSH again, then remember it is done.
fn finish_desktop_install(d: &Def, ssh_probe: &[&str]) -> Result<()> {
    eprintln!("hank: installing the {} desktop (first boot only, several minutes)...", d.desktop);
    if let Err(e) = ssh_run(d, "sudo cloud-init status --wait", Duration::from_secs(45 * 60)) {
        eprintln!("hank: cloud-init reported a problem ({}); repairing packages", e.to_string().chars().take(60).collect::<String>());
    }
    let arch = if arm64() { "arm64" } else { "amd64" };
    // Idempotent: finish any half-configured packages, make sure the regular kernel exists, hide the
    // text-only cloud kernel from GRUB (moved out of the directory GRUB scans; a rename in place still matched) so the guest cannot boot into it, and boot to the desktop.
    let repair = format!(
        "sudo dpkg --configure -a && sudo DEBIAN_FRONTEND=noninteractive apt-get -f install -y -qq && \
         ls /boot/vmlinuz-*-{arch} | grep -v cloud >/dev/null && dpkg -s xfce4 lightdm >/dev/null 2>&1 && \
         sudo sh -c 'mkdir -p /boot/hank-disabled; for f in /boot/vmlinuz-*cloud-* /boot/initrd.img-*cloud-* /boot/config-*cloud-* /boot/System.map-*cloud-*; do [ -e \"$f\" ] && mv \"$f\" /boot/hank-disabled/; done; update-grub >/dev/null 2>&1; systemctl set-default graphical.target >/dev/null 2>&1'"
    );
    ssh_run(d, &repair, Duration::from_secs(30 * 60)).map_err(|e| Error::Msg(format!("desktop install failed: {e}")))?;
    let _ = ssh_run(d, "sudo systemctl reboot", Duration::from_secs(20));
    thread::sleep(Duration::from_secs(15));
    let t0 = Instant::now();
    while !run("ssh", ssh_probe, Duration::from_secs(10)).map(|o| o.code == 0).unwrap_or(false) {
        if t0.elapsed() > Duration::from_secs(300) {
            return fail("guest did not come back after installing the desktop");
        }
        thread::sleep(Duration::from_secs(3));
    }
    thread::sleep(Duration::from_secs(10)); // let the display manager log in
    fs::write(dir(&d.name).join("desktop-ready"), "ok")?;
    Ok(())
}

fn shutdown_qemu(d: &Def, keep_disk: bool) -> Result<()> {
    let pid = run_state(&d.name).and_then(|s| s["pid"].as_i64()).unwrap_or(0) as i32;
    if let Ok(mut q) = qmp_connect(&d.name) {
        let _ = q.cmd("system_powerdown", json!({}));
        let t0 = Instant::now();
        while pid > 0 && pid_alive(pid) && t0.elapsed() < Duration::from_secs(25) {
            thread::sleep(Duration::from_millis(300));
        }
        if pid > 0 && pid_alive(pid) {
            let _ = q.cmd("quit", json!({}));
            thread::sleep(Duration::from_secs(1));
        }
    }
    if pid > 0 && pid_alive(pid) {
        kill_pid(pid); // last resort for a QEMU we started that ignored both requests
    }
    let _ = fs::remove_file(dir(&d.name).join("run.json"));
    if d.ephemeral && !keep_disk {
        let _ = fs::remove_file(dir(&d.name).join("disk.qcow2"));
    }
    let _ = fs::remove_dir_all(dir(&d.name).join("run"));
    Ok(())
}

fn state_exists(vm: &str) -> bool {
    crate::tart::prepared(vm)
}

fn tart_vm(d: &Def) -> String {
    run_state(&d.name).and_then(|s| s["tart_vm"].as_str().map(str::to_string)).unwrap_or_else(|| d.base.clone())
}

fn boot_tart(d: &Def) -> Result<()> {
    if which("tart").is_none() {
        return fail("Tart not installed: run `hank setup --platforms guest-macos`");
    }
    let vm = if d.ephemeral { format!("hank-run-{}", d.name) } else { d.base.clone() };
    if d.ephemeral {
        let _ = run("tart", &["delete", &vm], T);
        run_ok("tart", &["clone", &d.base, &vm], Duration::from_secs(300))?;
    }
    fs::create_dir_all(dir(&d.name))?;
    fs::write(dir(&d.name).join("run.json"), json!({"tart_vm": vm}).to_string())?;
    let mut cmd = Command::new("tart");
    cmd.args(["run", "--no-graphics", &vm]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    detach(&mut cmd);
    cmd.spawn().map_err(|e| Error::Msg(format!("cannot start tart: {e}")))?;
    run_ok("tart", &["ip", &vm, "--wait", "240"], Duration::from_secs(260))?;
    // Plain macOS images have no Tart guest agent: wait for SSH with the guest's trusted key.
    crate::tart::ready(&vm, &d.user, Duration::from_secs(300))?;
    Ok(())
}

impl Arm for VmArm {
    fn name(&self) -> &'static str {
        "vm"
    }
    fn class(&self) -> &'static str {
        "vm"
    }
    fn available(&self) -> Result<String> {
        let mut have = Vec::new();
        if which(qemu_bin()).is_some() && which("qemu-img").is_some() {
            have.push(format!("qemu ({})", accel()));
        }
        if which("tart").is_some() {
            have.push("tart".into());
        }
        if have.is_empty() { fail("no QEMU or Tart (hank setup --platforms guest-linux)") } else { Ok(have.join(", ")) }
    }
    fn devices(&self) -> Result<Vec<Device>> {
        let mut v = Vec::new();
        if let Ok(rd) = fs::read_dir(root()) {
            for e in rd.flatten() {
                if let Ok(d) = load(&e.file_name().to_string_lossy()) {
                    v.push(Device { id: d.name.clone(), name: format!("{} guest ({})", d.os, d.backend), booted: running(&d), platform: d.os.clone(), os: String::new() });
                }
            }
        }
        v.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(v)
    }
    fn create(&self, spec: &Value) -> Result<String> {
        let name = spec["name"].as_str().unwrap_or("");
        if !valid_name(name) {
            return fail("VM name is letters, digits, dash, underscore");
        }
        if dir(name).join("vm.json").exists() {
            return fail(format!("VM `{name}` already exists"));
        }
        let os = spec["os"].as_str().unwrap_or("");
        let (backend, base) = match os {
            "linux" => ("qemu", spec["image"].as_str().map(str::to_string).unwrap_or_else(|| image_dir().join(format!("debian-13-genericcloud-{}.qcow2", if arm64() { "arm64" } else { "amd64" })).to_string_lossy().into_owned())),
            "windows" => ("qemu", spec["image"].as_str().map(str::to_string).ok_or_else(|| Error::Msg("a Windows guest needs `image=<prepared .qcow2>` (the unattended installer is not built yet)".to_string()))?),
            "macos" => ("tart", spec["image"].as_str().unwrap_or("hank-macos").to_string()),
            _ => return fail("os is linux, windows or macos"),
        };
        if backend == "qemu" && !Path::new(&base).is_file() {
            return fail(format!("image not found: {base} (hank setup --platforms guest-linux fetches the Debian one)"));
        }
        let desktop = spec["desktop"].as_str().unwrap_or("none").to_string();
        if !["none", "xfce"].contains(&desktop.as_str()) || (desktop != "none" && os != "linux") {
            return fail("desktop is `none` or `xfce` (Linux guests only)");
        }
        let d = Def {
            name: name.into(),
            os: os.into(),
            backend: backend.into(),
            base,
            cpus: spec["cpus"].as_u64().unwrap_or(2),
            mem_mb: spec["mem_mb"].as_u64().unwrap_or(if os == "windows" { 6144 } else if desktop == "none" { 2048 } else { 4096 }),
            width: spec["width"].as_i64().unwrap_or(1280),
            height: spec["height"].as_i64().unwrap_or(800),
            user: if os == "macos" { "admin".into() } else { "hank".into() },
            ephemeral: spec["ephemeral"].as_str().map(|s| s != "false").unwrap_or(true) && desktop == "none",
            desktop: desktop.clone(),
            disk_gb: spec["disk_gb"].as_u64().unwrap_or(if os == "windows" || os == "macos" { 0 } else if desktop == "none" { 8 } else { 20 }),
        };
        fs::create_dir_all(dir(name))?;
        fs::write(dir(name).join("vm.json"), serde_json::to_string_pretty(&d.to_json())?)?;
        Ok(format!("vm:{name}"))
    }
    fn boot(&self, id: &str) -> Result<String> {
        let d = load(id)?;
        if running(&d) {
            return Ok(id.to_string());
        }
        let window = std::env::var("HANK_VM_WINDOW").as_deref() == Ok("1");
        match d.backend.as_str() {
            "tart" => boot_tart(&d)?,
            _ => boot_qemu(&d, window, false)?,
        }
        Ok(id.to_string())
    }
    fn shutdown(&self, id: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend == "tart" {
            let vm = tart_vm(&d);
            if !d.ephemeral {
                let _ = crate::tart::restore_shots(&vm, &d.user);
            }
            let _ = run("tart", &["stop", &vm], Duration::from_secs(120));
            if d.ephemeral {
                let _ = run("tart", &["delete", &vm], T);
            }
            let _ = fs::remove_file(dir(id).join("run.json"));
            return Ok(());
        }
        shutdown_qemu(&d, false)
    }
    fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let d = load(id)?;
        if d.backend == "tart" {
            return crate::tart::screenshot(&tart_vm(&d), &d.user);
        }
        let tmp = std::env::temp_dir().join(format!("hank-vm-{}-{}.png", std::process::id(), id));
        qmp_of(&d)?.screendump_png(&tmp)
    }
    fn tap(&self, id: &str, x: i64, y: i64) -> Result<()> {
        let d = load(id)?;
        qmp_of(&d)?.tap(x, y, d.width, d.height)
    }
    fn swipe(&self, id: &str, x1: i64, y1: i64, x2: i64, y2: i64, ms: i64) -> Result<()> {
        let d = load(id)?;
        qmp_of(&d)?.swipe(x1, y1, x2, y2, ms, d.width, d.height)
    }
    fn text(&self, id: &str, s: &str) -> Result<()> {
        qmp_of(&load(id)?)?.type_text(s)
    }
    fn key(&self, id: &str, k: &str) -> Result<()> {
        let keys = parse_chord(k)?;
        let refs: Vec<&str> = keys.iter().map(String::as_str).collect();
        qmp_of(&load(id)?)?.chord(&refs)
    }
    fn exec(&self, id: &str, cmd: &str) -> Result<String> {
        let d = load(id)?;
        if d.backend == "tart" {
            return crate::tart::ssh(&tart_vm(&d), &d.user, cmd, Duration::from_secs(600));
        }
        if d.os != "linux" {
            return Err(Error::Unsupported("exec on a Windows guest needs OpenSSH inside it".into()));
        }
        ssh_run(&d, cmd, Duration::from_secs(600))
    }
    fn push(&self, id: &str, from: &str, to: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend == "tart" {
            return crate::tart::push(&tart_vm(&d), &d.user, from, to);
        }
        if d.backend != "qemu" || d.os != "linux" {
            return Err(Error::Unsupported("push is implemented for Linux and macOS guests".into()));
        }
        scp(&d, from, to, true)
    }
    fn pull(&self, id: &str, from: &str, to: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend == "tart" {
            return crate::tart::pull(&tart_vm(&d), &d.user, from, to);
        }
        if d.backend != "qemu" || d.os != "linux" {
            return Err(Error::Unsupported("pull is implemented for Linux and macOS guests".into()));
        }
        scp(&d, from, to, false)
    }
    /// Disk-level, crash-consistent snapshot (QEMU's full-state `savevm` kills the VM under Apple's
    /// hypervisor, so it is not used). Linux guests get a `sync` first.
    fn snapshot(&self, id: &str, tag: &str) -> Result<()> {
        let d = load(id)?;
        if tag.is_empty() || !tag.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return fail("snapshot tag is letters, digits, dash, underscore");
        }
        if d.os == "linux" {
            let _ = ssh_run(&d, "sync", Duration::from_secs(60));
        }
        qmp_of(&d)?.cmd("blockdev-snapshot-internal-sync", json!({"device": "d0", "name": tag})).map(|_| ())
    }
    /// Roll the disk back to `tag` and boot again (the guest restarts; memory is not preserved).
    fn restore(&self, id: &str, tag: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend != "qemu" {
            return Err(Error::Unsupported("restore needs the qemu backend".into()));
        }
        shutdown_qemu(&d, true)?;
        run_ok("qemu-img", &["snapshot", "-a", tag, &dir(id).join("disk.qcow2").to_string_lossy()], T)?;
        boot_qemu(&d, std::env::var("HANK_VM_WINDOW").as_deref() == Ok("1"), true)
    }
    fn install(&self, id: &str, path: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend != "tart" {
            return Err(Error::Unsupported("install is implemented for macOS guests (the .app is synced to the same path)".into()));
        }
        let vm = tart_vm(&d);
        crate::tart::ssh(&vm, &d.user, &format!("mkdir -p {}", crate::tart::q(&Path::new(path).parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default())), T)?;
        crate::tart::push(&vm, &d.user, path, path)
    }
    /// `app` is a path to a .app (optionally `"<path> --args a b"`) or a bundle id.
    fn launch(&self, id: &str, app: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend != "tart" {
            return Err(Error::Unsupported("launch is implemented for macOS guests".into()));
        }
        let settle = Duration::from_secs(std::env::var("HANK_LAUNCH_SETTLE").ok().and_then(|v| v.parse().ok()).unwrap_or(8));
        crate::tart::launch(&tart_vm(&d), &d.user, app, state_exists(&tart_vm(&d)), settle)
    }
    fn terminate(&self, id: &str, app: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend != "tart" {
            return Err(Error::Unsupported("terminate is implemented for macOS guests".into()));
        }
        crate::tart::terminate(&tart_vm(&d), &d.user, app)
    }
    fn open_url(&self, id: &str, url: &str) -> Result<()> {
        let d = load(id)?;
        if d.backend != "tart" {
            return Err(Error::Unsupported("open_url is implemented for macOS guests".into()));
        }
        crate::tart::open_url(&tart_vm(&d), &d.user, url)
    }
    fn prepare_shots(&self, id: &str, appearance: Option<&str>) -> Result<()> {
        let d = load(id)?;
        if d.backend != "tart" {
            return Err(Error::Unsupported("prepare_shots on a guest is implemented for macOS guests".into()));
        }
        crate::tart::prepare_shots(&tart_vm(&d), &d.user, d.width, d.height, appearance)
    }
    fn logs(&self, id: &str, lines: usize) -> Result<String> {
        match self.exec(id, &format!("sudo journalctl -n {lines} --no-pager")) {
            Ok(t) => Ok(t),
            Err(e) => {
                // SSH is down: the serial console still shows what the guest printed while booting.
                let text = fs::read_to_string(dir(id).join("run").join("console.log")).map_err(|_| e)?;
                let all: Vec<&str> = text.lines().collect();
                Ok(format!("(guest unreachable over SSH; serial console)\n{}", all[all.len().saturating_sub(lines)..].join("\n")))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn def(os: &str) -> Def {
        Def { name: "t".into(), os: os.into(), backend: "qemu".into(), base: "/b".into(), cpus: 2, mem_mb: 2048, width: 1280, height: 800, user: "hank".into(), ephemeral: true, desktop: "none".into(), disk_gb: 8 }
    }
    #[test]
    fn names_are_validated() {
        assert!(valid_name("debian-1"));
        assert!(!valid_name("../x"));
        assert!(!valid_name(""));
    }
    #[test]
    fn cloud_init_has_key_and_no_password_login() {
        let u = cloud_user_data("hank", "ssh-ed25519 AAAA hank\n", "none");
        assert!(u.starts_with("#cloud-config"));
        assert!(u.contains("ssh-ed25519 AAAA hank") && u.contains("ssh_pwauth: false") && u.contains("NOPASSWD"));
        assert!(!u.contains("lightdm"));
        let x = cloud_user_data("hank", "k", "xfce");
        assert!(x.contains("lightdm") && x.contains("autologin-user=hank") && x.contains("linux-image-"));
    }
    #[test]
    fn qemu_args_wire_ssh_qmp_and_cloud_init() {
        let a = qemu_args(&def("linux"), Path::new("/d/disk.qcow2"), Path::new("/r"), 2222, Some(8080), false, "unix:/r/qmp.sock,server,nowait").join(" ");
        assert!(a.contains("hostfwd=tcp:127.0.0.1:2222-:22"));
        assert!(a.contains("unix:/r/qmp.sock,server,nowait"));
        assert!(a.contains("ds=nocloud;s=http://10.0.2.2:8080/"));
        assert!(a.contains("-display none") && (a.ends_with("-daemonize") || !cfg!(unix)));
        #[cfg(unix)]
        assert!(a.contains("file:/r/console.log"));
        let w = qemu_args(&def("linux"), Path::new("/d"), Path::new("/r"), 1, None, true, "unix:/r/qmp.sock,server,nowait").join(" ");
        assert!(!w.contains("nocloud") && !w.contains("-display none"));
    }
    #[test]
    fn windows_needs_an_image() {
        let e = VmArm.create(&json!({"name":"w-test-never-created","os":"windows"}));
        assert!(e.is_err());
    }
    #[test]
    fn def_round_trips() {
        let d = def("linux");
        let back = Def::from_json(&d.to_json()).unwrap();
        assert_eq!((back.name, back.cpus, back.ephemeral), ("t".into(), 2, true));
    }
}
