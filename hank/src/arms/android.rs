//! Android, Wear OS, Android TV and Android Auto (Desktop Head Unit) targets over `adb`, with
//! AVD emulators bootable by name. The accessibility tree comes from `uiautomator dump`.

use crate::arm::{Arm, Device};
use crate::util::{fail, run, run_ok, unescape_xml, which, Error, Result};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub struct Android;

const T: Duration = Duration::from_secs(60);

fn sdk() -> Option<PathBuf> {
    for k in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
        if let Some(v) = std::env::var_os(k) {
            return Some(PathBuf::from(v));
        }
    }
    let mac = crate::util::home().join("Library/Android/sdk");
    let lin = crate::util::home().join("Android/Sdk");
    [mac, lin].into_iter().find(|p| p.is_dir())
}

pub fn adb_path() -> Option<String> {
    adb_bin()
}

pub fn emulator_path() -> Option<String> {
    emulator_bin()
}

/// Where a fresh SDK goes (and where `hank setup` installs it).
pub fn default_sdk_root() -> PathBuf {
    if let Some(v) = std::env::var_os("ANDROID_HOME") {
        return PathBuf::from(v);
    }
    if cfg!(target_os = "macos") { crate::util::home().join("Library/Android/sdk") } else { crate::util::home().join("Android/Sdk") }
}

/// A JDK for the Android tools: JAVA_HOME, macOS java_home, or a Homebrew openjdk.
pub fn java_home() -> Option<String> {
    if let Some(j) = std::env::var_os("JAVA_HOME").filter(|j| PathBuf::from(j).is_dir()) {
        return Some(j.to_string_lossy().into_owned());
    }
    if let Ok(o) = run_ok("/usr/libexec/java_home", &[], Duration::from_secs(5)) {
        let t = o.trim();
        if !t.is_empty() {
            return Some(t.to_string());
        }
    }
    ["/opt/homebrew/opt/openjdk@21", "/usr/local/opt/openjdk@21", "/usr/lib/jvm/default-java"].iter().find(|p| PathBuf::from(p).is_dir()).map(|p| p.to_string())
}

fn adb_bin() -> Option<String> {
    sdk().map(|s| s.join("platform-tools/adb")).filter(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned()).or_else(|| which("adb").map(|p| p.to_string_lossy().into_owned()))
}

fn emulator_bin() -> Option<String> {
    sdk().map(|s| s.join("emulator/emulator")).filter(|p| p.is_file()).map(|p| p.to_string_lossy().into_owned()).or_else(|| which("emulator").map(|p| p.to_string_lossy().into_owned()))
}

fn adb(id: &str, args: &[&str], t: Duration) -> Result<String> {
    let bin = adb_bin().ok_or_else(|| Error::Msg("adb not found (set ANDROID_HOME)".into()))?;
    let mut full = vec!["-s", id];
    full.extend_from_slice(args);
    run_ok(&bin, &full, t)
}

pub fn parse_adb_devices(text: &str) -> Vec<Device> {
    text.lines()
        .skip(1)
        .filter_map(|l| {
            let mut it = l.split_whitespace();
            let id = it.next()?;
            let state = it.next()?;
            let model = l.split("model:").nth(1).and_then(|r| r.split_whitespace().next()).unwrap_or(id);
            Some(Device { id: id.to_string(), name: model.to_string(), booted: state == "device", platform: "android".into(), os: String::new() })
        })
        .collect()
}

fn attr(seg: &str, name: &str) -> String {
    let pat = format!(" {name}=\"");
    seg.find(&pat).map(|i| &seg[i + pat.len()..]).and_then(|r| r.find('"').map(|j| unescape_xml(&r[..j]))).unwrap_or_default()
}

/// uiautomator XML → one line per useful node, with the centre point to tap.
pub fn compact_tree(xml: &str) -> String {
    let mut out = Vec::new();
    for (i, seg) in xml.split("<node ").skip(1).enumerate() {
        let seg = seg.split('>').next().unwrap_or(seg);
        let (text, desc, rid) = (attr(seg, "text"), attr(seg, "content-desc"), attr(seg, "resource-id"));
        let clickable = attr(seg, "clickable") == "true";
        if text.is_empty() && desc.is_empty() && rid.is_empty() && !clickable {
            continue;
        }
        let b = attr(seg, "bounds");
        let n: Vec<i64> = b.split(|c: char| !c.is_ascii_digit()).filter(|s| !s.is_empty()).filter_map(|s| s.parse().ok()).collect();
        if n.len() != 4 {
            continue;
        }
        let class = attr(seg, "class");
        let mut line = format!("e{i} {}", class.rsplit('.').next().unwrap_or(&class));
        if !text.is_empty() {
            line.push_str(&format!(" \"{text}\""));
        }
        if !desc.is_empty() {
            line.push_str(&format!(" desc=\"{desc}\""));
        }
        if let Some(short) = rid.rsplit('/').next().filter(|s| !s.is_empty()) {
            line.push_str(&format!(" id={short}"));
        }
        line.push_str(&format!(" @({},{})", (n[0] + n[2]) / 2, (n[1] + n[3]) / 2));
        if clickable {
            line.push_str(" tap");
        }
        out.push(line);
    }
    out.join("\n")
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace(' ', "%s").replace('\'', "'\\''"))
}

impl Arm for Android {
    fn name(&self) -> &'static str {
        "android"
    }
    fn class(&self) -> &'static str {
        "emu"
    }
    fn available(&self) -> Result<String> {
        let b = adb_bin().ok_or_else(|| Error::Msg("adb not found (set ANDROID_HOME)".into()))?;
        Ok(format!("{b}{}", if emulator_bin().is_some() { " + emulator" } else { " (no emulator binary)" }))
    }
    fn devices(&self) -> Result<Vec<Device>> {
        let bin = adb_bin().ok_or_else(|| Error::Msg("adb not found (set ANDROID_HOME)".into()))?;
        let mut v = parse_adb_devices(&run_ok(&bin, &["devices", "-l"], T)?);
        if let Some(em) = emulator_bin() {
            if let Ok(o) = run_ok(&em, &["-list-avds"], T) {
                for name in o.lines().map(str::trim).filter(|l| !l.is_empty() && !l.contains(' ')) {
                    v.push(Device { id: format!("avd/{name}"), name: name.to_string(), booted: false, platform: "android".into(), os: String::new() });
                }
            }
        }
        Ok(v)
    }
    fn occupied(&self) -> Result<usize> {
        Ok(self.devices()?.iter().filter(|d| d.booted && d.id.starts_with("emulator-")).count())
    }
    fn boot(&self, id: &str) -> Result<String> {
        let Some(avd) = id.strip_prefix("avd/") else {
            return Ok(id.to_string()); // already a running serial or a physical device
        };
        if !avd.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.') {
            return fail("odd characters in AVD name");
        }
        let em = emulator_bin().ok_or_else(|| Error::Msg("emulator binary not found".into()))?;
        let taken: Vec<String> = self.devices()?.into_iter().map(|d| d.id).collect();
        let port = (5554..5584).step_by(2).find(|p| !taken.contains(&format!("emulator-{p}"))).ok_or_else(|| Error::Msg("no free emulator port".into()))?;
        let serial = format!("emulator-{port}");
        let mut cmd = Command::new(em);
        cmd.args(["-avd", avd, "-port", &port.to_string(), "-no-snapshot-save", "-no-boot-anim", "-netdelay", "none", "-netspeed", "full"]);
        if std::env::var("HANK_HEADLESS").as_deref() == Ok("1") {
            cmd.arg("-no-window");
        }
        cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut cmd, 0);
        cmd.spawn().map_err(|e| Error::Msg(format!("emulator start failed: {e}")))?;
        let start = Instant::now();
        loop {
            if adb(&serial, &["shell", "getprop", "sys.boot_completed"], Duration::from_secs(10)).map(|s| s.trim() == "1").unwrap_or(false) {
                return Ok(serial);
            }
            if start.elapsed() > Duration::from_secs(300) {
                return fail(format!("{avd} did not finish booting in 5 minutes"));
            }
            std::thread::sleep(Duration::from_secs(2));
        }
    }
    fn shutdown(&self, id: &str) -> Result<()> {
        adb(id, &["emu", "kill"], T).map(|_| ())
    }
    fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let bin = adb_bin().ok_or_else(|| Error::Msg("adb not found".into()))?;
        let o = run(&bin, &["-s", id, "exec-out", "screencap", "-p"], T)?;
        if o.code != 0 || o.stdout.len() < 8 {
            return fail(format!("screencap failed: {}", o.stderr.trim()));
        }
        Ok(o.stdout)
    }
    fn tap(&self, id: &str, x: i64, y: i64) -> Result<()> {
        adb(id, &["shell", "input", "tap", &x.to_string(), &y.to_string()], T).map(|_| ())
    }
    fn swipe(&self, id: &str, x1: i64, y1: i64, x2: i64, y2: i64, ms: i64) -> Result<()> {
        let a = [x1, y1, x2, y2, ms.max(1)].map(|n| n.to_string());
        adb(id, &["shell", "input", "swipe", &a[0], &a[1], &a[2], &a[3], &a[4]], T).map(|_| ())
    }
    fn text(&self, id: &str, s: &str) -> Result<()> {
        adb(id, &["shell", "input", "text", &shell_quote(s)], T).map(|_| ())
    }
    fn key(&self, id: &str, k: &str) -> Result<()> {
        let code = if k.starts_with("KEYCODE_") || k.chars().all(|c| c.is_ascii_digit()) { k.to_string() } else { format!("KEYCODE_{}", k.to_uppercase()) };
        if !code.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return fail("bad key name");
        }
        adb(id, &["shell", "input", "keyevent", &code], T).map(|_| ())
    }
    fn tree(&self, id: &str) -> Result<String> {
        let xml = adb(id, &["exec-out", "uiautomator", "dump", "/dev/tty"], Duration::from_secs(30))?;
        let body = xml.split("UI hierchary dumped").next().unwrap_or(&xml);
        Ok(compact_tree(body))
    }
    fn install(&self, id: &str, path: &str) -> Result<()> {
        adb(id, &["install", "-r", path], Duration::from_secs(300)).map(|_| ())
    }
    fn launch(&self, id: &str, app: &str) -> Result<()> {
        adb(id, &["shell", "monkey", "-p", app, "-c", "android.intent.category.LAUNCHER", "1"], T).map(|_| ())
    }
    fn terminate(&self, id: &str, app: &str) -> Result<()> {
        adb(id, &["shell", "am", "force-stop", app], T).map(|_| ())
    }
    fn open_url(&self, id: &str, url: &str) -> Result<()> {
        adb(id, &["shell", "am", "start", "-a", "android.intent.action.VIEW", "-d", &shell_quote(url)], T).map(|_| ())
    }
    fn logs(&self, id: &str, lines: usize) -> Result<String> {
        adb(id, &["logcat", "-d", "-t", &lines.to_string()], T)
    }
    fn prepare_shots(&self, id: &str, appearance: Option<&str>) -> Result<()> {
        // System UI demo mode: clean clock and full battery/signal.
        for a in [
            &["settings", "put", "global", "sysui_demo_allowed", "1"][..],
            &["am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "enter"],
            &["am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "clock", "-e", "hhmm", "0941"],
            &["am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "battery", "-e", "level", "100", "-e", "plugged", "false"],
            &["am", "broadcast", "-a", "com.android.systemui.demo", "-e", "command", "notifications", "-e", "visible", "false"],
        ] {
            let mut args = vec!["shell"];
            args.extend_from_slice(a);
            adb(id, &args, T)?;
        }
        if let Some(a) = appearance {
            let mode = match a {
                "dark" => "yes",
                "light" => "no",
                _ => return fail("appearance is `light` or `dark`"),
            };
            adb(id, &["shell", "cmd", "uimode", "night", mode], T)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn devices_parse() {
        let d = parse_adb_devices("List of devices attached\nemulator-5554 device product:sdk model:Pixel_8 device:emu\nR58 offline\n");
        assert_eq!(d.len(), 2);
        assert!(d[0].booted && d[0].name == "Pixel_8");
        assert!(!d[1].booted);
    }
    #[test]
    fn tree_is_compact() {
        let xml = r#"<hierarchy><node index="0" text="" class="android.widget.FrameLayout" resource-id="" content-desc="" clickable="false" bounds="[0,0][1080,2400]"><node index="0" text="Sign &amp; go" class="android.widget.Button" resource-id="com.x:id/login" content-desc="" clickable="true" bounds="[100,200][300,400]"/></node></hierarchy>"#;
        let t = compact_tree(xml);
        assert_eq!(t, "e1 Button \"Sign & go\" id=login @(200,300) tap");
    }
    #[test]
    fn text_is_quoted() {
        assert_eq!(shell_quote("a b'c"), "'a%sb'\\''c'");
    }
}
