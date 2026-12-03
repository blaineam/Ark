//! macOS guests under Tart, driven over SSH. Plain macOS images have no Tart guest agent, so every
//! verb goes through SSH to the guest's address (`tart ip`) with a key the guest trusts. Anything
//! that touches the screen runs in the logged-in desktop session (`sudo launchctl asuser`), because
//! an SSH session has no display and no Screen Recording consent.
//!
//! Store screenshots: `prepare_shots` sets the guest display to an App Store size (points x2 px),
//! hides the Dock, desktop icons and widgets and sets a solid wallpaper, remembering what it
//! changed; `restore_shots` puts it back. A disposable guest simply discards the changes.

use crate::util::{fail, home, png_dims, run, run_ok, Error, Result};
use std::fs;
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

const T: Duration = Duration::from_secs(60);
const DEV: &str = "/Applications/Xcode.app/Contents/Developer";
const VMRES: &str = include_str!("../guest/macos/vmres.swift");
const VMPREP: &str = include_str!("../guest/macos/vmprep.swift");

pub fn q(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// The first key that exists: `HANK_TART_KEY`, Soren's guest key, Hank's own.
pub fn key() -> Result<PathBuf> {
    let mut c: Vec<PathBuf> = Vec::new();
    if let Ok(k) = std::env::var("HANK_TART_KEY") {
        c.push(PathBuf::from(k));
    }
    c.push(home().join(".ssh/soren_vm_ed25519"));
    c.push(home().join(".hank/id_ed25519"));
    c.into_iter().find(|p| p.is_file()).ok_or_else(|| Error::Msg("no SSH key for the macOS guest: set HANK_TART_KEY (the guest must trust its public key)".into()))
}

pub fn ip(vm: &str) -> Result<String> {
    let o = run_ok("tart", &["ip", vm], Duration::from_secs(20))?;
    let ip = o.trim().to_string();
    if ip.is_empty() { fail(format!("`{vm}` has no address (is it running?)")) } else { Ok(ip) }
}

fn opts(k: &Path) -> Vec<String> {
    ["-o", "BatchMode=yes", "-o", "IdentitiesOnly=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=8", "-i", &k.to_string_lossy()].iter().map(|s| s.to_string()).collect()
}

/// Run a command over SSH; Ok(stdout) on exit 0.
pub fn ssh(vm: &str, user: &str, cmd: &str, timeout: Duration) -> Result<String> {
    let mut a = opts(&key()?);
    a.push(format!("{user}@{}", ip(vm)?));
    a.push(cmd.to_string());
    let r: Vec<&str> = a.iter().map(String::as_str).collect();
    let o = run("ssh", &r, timeout)?;
    if o.code != 0 {
        return fail(format!("exit {}: {}{}", o.code, String::from_utf8_lossy(&o.stdout).trim(), o.stderr.trim()));
    }
    Ok(format!("{}{}", String::from_utf8_lossy(&o.stdout), o.stderr))
}

/// Run a command in the guest's logged-in desktop session.
pub fn asuser(vm: &str, user: &str, cmd: &str, timeout: Duration) -> Result<String> {
    ssh(vm, user, &format!("sudo -n launchctl asuser $(id -u) env DEVELOPER_DIR={DEV} /bin/sh -c {}", q(cmd)), timeout)
}

pub fn ready(vm: &str, user: &str, wait: Duration) -> Result<()> {
    let t0 = Instant::now();
    loop {
        if ssh(vm, user, "true", Duration::from_secs(15)).is_ok() {
            return Ok(());
        }
        if t0.elapsed() > wait {
            return fail("macOS guest did not answer over SSH (does it trust the key from `HANK_TART_KEY`/~/.ssh/soren_vm_ed25519?)");
        }
        thread::sleep(Duration::from_secs(3));
    }
}

pub fn push(vm: &str, user: &str, from: &str, to: &str) -> Result<()> {
    let a = opts(&key()?).join(" ");
    let dest = format!("{user}@{}:{}", ip(vm)?, q(to));
    let src = if Path::new(from).is_dir() { format!("{}/", from.trim_end_matches('/')) } else { from.to_string() };
    run_ok("rsync", &["-a", "--delete", "-e", &format!("ssh {a}"), &src, &dest], Duration::from_secs(900)).map(|_| ())
}

pub fn pull(vm: &str, user: &str, from: &str, to: &str) -> Result<()> {
    let a = opts(&key()?).join(" ");
    let src = format!("{user}@{}:{}", ip(vm)?, q(from));
    run_ok("rsync", &["-a", "-e", &format!("ssh {a}"), &src, to], Duration::from_secs(900)).map(|_| ())
}

fn tools_dir(user: &str) -> String {
    format!("/Users/{user}/qa/tools")
}

/// Copy and compile the guest helpers once (they only change with Hank).
fn ensure_tools(vm: &str, user: &str) -> Result<()> {
    let td = tools_dir(user);
    let tmp = std::env::temp_dir().join(format!("hank-guest-{}", std::process::id()));
    fs::create_dir_all(&tmp)?;
    fs::write(tmp.join("vmres.swift"), VMRES)?;
    fs::write(tmp.join("vmprep.swift"), VMPREP)?;
    ssh(vm, user, &format!("mkdir -p {}", q(&td)), T)?;
    push(vm, user, &tmp.to_string_lossy(), &td)?;
    let _ = fs::remove_dir_all(&tmp);
    ssh(vm, user, &format!("cd {td} && for t in vmres vmprep; do [ $t -nt $t.swift ] || DEVELOPER_DIR={DEV} xcrun swiftc -O $t.swift -o $t || exit 1; done"), Duration::from_secs(600)).map(|_| ())
}

fn pid_of(vm: &str, user: &str, app: &str) -> Option<String> {
    let pat = format!("{}/Contents/MacOS", app.trim_end_matches('/'));
    ssh(vm, user, &format!("pgrep -n -f {}", q(&pat)), T).ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

pub fn launch(vm: &str, user: &str, app: &str, prepared: bool, settle: Duration) -> Result<()> {
    let (path, args) = match app.split_once(" --args ") {
        Some((p, a)) => (p.to_string(), format!(" --args {a}")),
        None => (app.to_string(), String::new()),
    };
    if path.starts_with('/') {
        let _ = ssh(vm, user, &format!("pkill -f {}; true", q(&format!("{path}/Contents/MacOS"))), T);
        thread::sleep(Duration::from_secs(1));
        asuser(vm, user, "caffeinate -u -t 2 >/dev/null 2>&1; true", T)?;
        asuser(vm, user, &format!("open -n {}{args}", q(&path)), T)?;
    } else {
        asuser(vm, user, &format!("open -b {}", q(&path)), T)?;
    }
    thread::sleep(settle);
    if path.starts_with('/') {
        let Some(pid) = pid_of(vm, user, &path) else { return fail("the app did not start in the guest") };
        if prepared {
            let t = tools_dir(user);
            let _ = asuser(vm, user, &format!("{t}/vmprep quit-others {pid}"), T);
            let _ = asuser(vm, user, &format!("{t}/vmprep activate {pid}"), T);
            thread::sleep(Duration::from_secs(1));
        }
    }
    Ok(())
}

pub fn terminate(vm: &str, user: &str, app: &str) -> Result<()> {
    if app.starts_with('/') {
        ssh(vm, user, &format!("pkill -f {}; true", q(&format!("{}/Contents/MacOS", app.trim_end_matches('/')))), T).map(|_| ())
    } else {
        asuser(vm, user, &format!("osascript -e 'tell application id {} to quit'", q(app)), T).map(|_| ())
    }
}

pub fn open_url(vm: &str, user: &str, url: &str) -> Result<()> {
    asuser(vm, user, &format!("open {}", q(url)), T).map(|_| ())
}

/// One screenshot of the whole display. A Screen Recording consent dialog ("Allow") is pressed
/// automatically while tools are installed; a frame that caught one is retaken (3 tries).
pub fn screenshot(vm: &str, user: &str) -> Result<Vec<u8>> {
    let remote = format!("/tmp/hank-{}.png", std::process::id());
    let t = tools_dir(user);
    let have_tools = ssh(vm, user, &format!("test -x {}/vmprep", q(&t)), T).is_ok();
    let mut last = String::new();
    for attempt in 0..3 {
        if have_tools {
            let _ = asuser(vm, user, &format!("{t}/vmprep ax-click '^Allow' 2"), T);
        }
        match asuser(vm, user, &format!("screencapture -x -t png {remote}"), T) {
            Ok(_) => {}
            Err(e) => last = e.to_string(),
        }
        if have_tools {
            let _ = asuser(vm, user, &format!("{t}/vmprep ax-click '^Allow' 3"), T);
            // a dialog in the frame: press it and retake, but keep the last frame rather than fail
            if attempt < 2 && asuser(vm, user, &format!("{t}/vmprep windows-all"), T).map(|o| o.contains("UserNotificationCenter")).unwrap_or(false) {
                continue;
            }
        }
        let local = std::env::temp_dir().join(format!("hank-tart-{}-{}.png", std::process::id(), vm));
        pull(vm, user, &remote, &local.to_string_lossy())?;
        let _ = ssh(vm, user, &format!("rm -f {remote}"), T);
        let bytes = fs::read(&local).unwrap_or_default();
        let _ = fs::remove_file(&local);
        if png_dims(&bytes).is_some() {
            return Ok(bytes);
        }
        last = "capture produced no image".into();
    }
    fail(format!("macOS guest capture failed ({last}); grant Screen Recording in the guest (see README)"))
}

/// Where `prepare_shots` records what it changed, so `restore_shots` can undo it.
fn state_path(vm: &str) -> PathBuf {
    home().join(".hank/vms").join(format!("{vm}.prep"))
}

const PREFS: [(&str, &str); 6] = [
    ("com.apple.dock", "autohide"),
    ("com.apple.dock", "autohide-delay"),
    ("com.apple.dock", "autohide-time-modifier"),
    ("com.apple.finder", "CreateDesktop"),
    ("com.apple.WindowManager", "StandardHideWidgets"),
    ("com.apple.WindowManager", "EnableStandardClickToShowDesktop"),
];

pub fn prepare_shots(vm: &str, user: &str, width: i64, height: i64, appearance: Option<&str>) -> Result<()> {
    ensure_tools(vm, user)?;
    let t = tools_dir(user);
    // remember the originals (one line each: domain key type value)
    let mut saved = String::new();
    let cur = asuser(vm, user, &format!("{t}/vmres get"), T)?;
    if let Some(m) = cur.split(" pts").next() {
        saved.push_str(&format!("display {}\n", m.replace('x', " ")));
    }
    let wall = asuser(vm, user, &format!("{t}/vmprep wallpaper get"), T).unwrap_or_default();
    saved.push_str(&format!("wallpaper {}\n", wall.trim()));
    for (d, k) in PREFS {
        let v = ssh(vm, user, &format!("defaults read {d} {k} 2>/dev/null || echo __none__"), T).unwrap_or_default();
        let ty = ssh(vm, user, &format!("defaults read-type {d} {k} 2>/dev/null | awk '{{print $NF}}'"), T).unwrap_or_default();
        saved.push_str(&format!("pref {d} {k} {} {}\n", if ty.trim().is_empty() { "none" } else { ty.trim() }, v.trim()));
    }
    if !state_path(vm).exists() {
        fs::create_dir_all(state_path(vm).parent().unwrap())?;
        fs::write(state_path(vm), saved)?;
    }
    asuser(vm, user, &format!("{t}/vmres set {width} {height}"), T).map_err(|e| Error::Msg(format!("the guest has no {width}x{height} @2x display mode: {e}")))?;
    // solid wallpaper
    let png = solid_png([0x14, 0x23, 0x3c], 64);
    let local = std::env::temp_dir().join(format!("hank-wall-{}.png", std::process::id()));
    fs::write(&local, png)?;
    push(vm, user, &local.to_string_lossy(), &format!("{t}/wall.png"))?;
    let _ = fs::remove_file(&local);
    ssh(
        vm,
        user,
        "defaults write com.apple.dock autohide -bool true; defaults write com.apple.dock autohide-delay -float 0; defaults write com.apple.dock autohide-time-modifier -float 0; defaults write com.apple.finder CreateDesktop -bool false; defaults write com.apple.WindowManager StandardHideWidgets -bool true; defaults write com.apple.WindowManager EnableStandardClickToShowDesktop -bool false; killall Dock Finder WindowManager; true",
        T,
    )?;
    asuser(vm, user, &format!("{t}/vmprep wallpaper set {t}/wall.png"), T)?;
    match appearance {
        Some("dark") => {
            ssh(vm, user, "defaults write -g AppleInterfaceStyle Dark", T)?;
        }
        Some("light") => {
            let _ = ssh(vm, user, "defaults delete -g AppleInterfaceStyle", T);
        }
        _ => {}
    }
    thread::sleep(Duration::from_secs(4));
    Ok(())
}

pub fn prepared(vm: &str) -> bool {
    state_path(vm).exists()
}

pub fn restore_shots(vm: &str, user: &str) -> Result<()> {
    let Ok(text) = fs::read_to_string(state_path(vm)) else { return Ok(()) };
    let t = tools_dir(user);
    for l in text.lines() {
        if let Some(w) = l.strip_prefix("wallpaper ") {
            if !w.is_empty() {
                let _ = asuser(vm, user, &format!("{t}/vmprep wallpaper set {}", q(w)), T);
            }
            continue;
        }
        let p: Vec<&str> = l.splitn(5, ' ').collect();
        match p.as_slice() {
            ["display", w, h] => {
                let _ = asuser(vm, user, &format!("{t}/vmres set {w} {h}"), T);
            }
            ["pref", d, k, ty, v] => {
                let cmd = if *v == "__none__" {
                    format!("defaults delete {d} {k}")
                } else {
                    match *ty {
                        "boolean" => format!("defaults write {d} {k} -bool {}", if *v == "1" { "true" } else { "false" }),
                        "float" => format!("defaults write {d} {k} -float {v}"),
                        "integer" => format!("defaults write {d} {k} -int {v}"),
                        _ => format!("defaults write {d} {k} {}", q(v)),
                    }
                };
                let _ = ssh(vm, user, &cmd, T);
            }
            _ => {}
        }
    }
    let _ = ssh(vm, user, "killall Dock Finder WindowManager; true", T);
    let _ = fs::remove_file(state_path(vm));
    Ok(())
}

/// A solid-colour square PNG (stored deflate blocks, no compression library needed).
pub fn solid_png(rgb: [u8; 3], n: u32) -> Vec<u8> {
    let mut raw = Vec::new();
    for _ in 0..n {
        raw.extend_from_slice(&[0u8]);
        for _ in 0..n {
            raw.extend_from_slice(&rgb);
        }
    }
    let mut z = vec![0x78, 0x01];
    let mut i = 0;
    while i < raw.len() {
        let len = (raw.len() - i).min(65535);
        let last = i + len == raw.len();
        z.push(last as u8);
        z.extend_from_slice(&(len as u16).to_le_bytes());
        z.extend_from_slice(&(!(len as u16)).to_le_bytes());
        z.extend_from_slice(&raw[i..i + len]);
        i += len;
    }
    let (mut a, mut b) = (1u32, 0u32);
    for x in &raw {
        a = (a + *x as u32) % 65521;
        b = (b + a) % 65521;
    }
    z.extend_from_slice(&((b << 16) | a).to_be_bytes());
    fn crc(data: &[u8]) -> u32 {
        let mut c = 0xffff_ffffu32;
        for x in data {
            c ^= *x as u32;
            for _ in 0..8 {
                c = if c & 1 != 0 { 0xedb8_8320 ^ (c >> 1) } else { c >> 1 };
            }
        }
        !c
    }
    let chunk = |t: &[u8; 4], d: &[u8]| {
        let mut v = (d.len() as u32).to_be_bytes().to_vec();
        let mut body = t.to_vec();
        body.extend_from_slice(d);
        v.extend_from_slice(&body);
        v.extend_from_slice(&crc(&body).to_be_bytes());
        v
    };
    let mut ihdr = Vec::new();
    ihdr.extend_from_slice(&n.to_be_bytes());
    ihdr.extend_from_slice(&n.to_be_bytes());
    ihdr.extend_from_slice(&[8, 2, 0, 0, 0]);
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    out.extend(chunk(b"IHDR", &ihdr));
    out.extend(chunk(b"IDAT", &z));
    out.extend(chunk(b"IEND", &[]));
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn quoting_survives_quotes_and_spaces() {
        assert_eq!(q("a b"), "'a b'");
        assert_eq!(q("it's"), "'it'\\''s'");
    }
    #[test]
    fn solid_png_is_a_valid_png_of_the_right_size() {
        let p = solid_png([1, 2, 3], 64);
        assert_eq!(png_dims(&p), Some((64, 64)));
        assert!(p.ends_with(&[0xAE, 0x42, 0x60, 0x82]));
    }
}
