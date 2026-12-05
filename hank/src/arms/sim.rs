//! Apple simulators (iOS, iPadOS, tvOS, watchOS, visionOS) through `xcrun simctl`.
//! simctl has no touch or keyboard injection, so tap/swipe/type/key are Unsupported until the
//! HID bridge lands (phase 1b). Everything else is real.

use crate::arm::{Arm, Device};
use crate::util::{fail, run, run_ok, which, Error, Result};
use serde_json::Value;
use std::thread;
use std::time::Duration;

pub struct Sim;

const T: Duration = Duration::from_secs(60);

fn platform_of(runtime: &str) -> (String, String) {
    // com.apple.CoreSimulator.SimRuntime.iOS-18-0
    let tail = runtime.rsplit('.').next().unwrap_or(runtime);
    let mut parts = tail.split('-');
    let p = match parts.next().unwrap_or("") {
        "iOS" => "ios",
        "tvOS" => "tvos",
        "watchOS" => "watchos",
        "xrOS" | "visionOS" => "visionos",
        other => return (other.to_lowercase(), parts.collect::<Vec<_>>().join(".")),
    };
    (p.to_string(), parts.collect::<Vec<_>>().join("."))
}

pub fn parse_devices(json: &str) -> Result<Vec<Device>> {
    let v: Value = serde_json::from_str(json)?;
    let mut out = Vec::new();
    if let Some(map) = v["devices"].as_object() {
        for (rt, arr) in map {
            let (platform, os) = platform_of(rt);
            for d in arr.as_array().into_iter().flatten() {
                if d["isAvailable"].as_bool() == Some(false) {
                    continue;
                }
                out.push(Device {
                    id: d["udid"].as_str().unwrap_or("").to_string(),
                    name: d["name"].as_str().unwrap_or("").to_string(),
                    booted: d["state"].as_str() == Some("Booted"),
                    platform: platform.clone(),
                    os: os.clone(),
                });
            }
        }
    }
    out.sort_by(|a, b| (&a.platform, &a.name).cmp(&(&b.platform, &b.name)));
    Ok(out)
}

/// The device is (being) shut down: `simctl` says `Unable to lookup in current state: Shutdown|Shutting Down`.
fn is_shutdown_state(msg: &str) -> bool {
    msg.contains("current state: Shutdown") || msg.contains("current state: Shutting Down")
}

/// CoreSimulatorService itself died or restarted under load (`Mach error -308 - (ipc/mig) server died`, `Connection invalid`).
fn is_service_died(msg: &str) -> bool {
    msg.contains("server died") || msg.contains("Mach error -308") || msg.contains("CoreSimulatorService connection") || msg.contains("Connection invalid")
}

/// The system could not open the app yet (`FBSOpenApplicationServiceErrorDomain` code 4: SpringBoard or the watch is still settling).
fn is_launch_transient(msg: &str) -> bool {
    msg.contains("FBSOpenApplicationServiceErrorDomain") && (msg.contains("code=4") || msg.contains("code 4"))
}

/// `simctl spawn` against a device that was torn down under load fails with a launch-host error (code 3) or a shutdown state.
fn is_spawn_lost(msg: &str) -> bool {
    is_shutdown_state(msg) || is_service_died(msg) || msg.contains("SimLaunchHostService") || msg.contains("Unable to boot") || msg.contains("not booted")
}

/// Run a `simctl spawn` command; when the device was lost, boot it again and retry (up to 3 times).
fn spawn_retry(id: &str, args: &[&str]) -> Result<String> {
    let mut last = None;
    for n in 0..3 {
        match sc(args, T) {
            Ok(o) => return Ok(o),
            Err(e) if is_spawn_lost(&e.to_string()) => {
                last = Some(e);
                let _ = run("xcrun", &["simctl", "boot", id], Duration::from_secs(240));
                let _ = run("xcrun", &["simctl", "bootstatus", id, "-b"], Duration::from_secs(240));
                std::thread::sleep(Duration::from_secs(3 * (n + 1)));
            }
            Err(e) => return Err(e),
        }
    }
    Err(last.unwrap())
}

/// The `simctl io` ports of a two-panel simulator (the iPhone Duo): (default width, port UUID) of each display of class 0.
fn parse_displays(enumerate: &str) -> Vec<(u32, String)> {
    let mut out = Vec::new();
    for blk in enumerate.split("Port:").skip(1) {
        if !blk.contains("Display class: 0") {
            continue;
        }
        let w = blk.split("Default width:").nth(1).and_then(|r| r.split_whitespace().next()).and_then(|x| x.parse::<u32>().ok());
        let u = blk.split("UUID:").nth(1).and_then(|r| r.split_whitespace().next());
        if let (Some(w), Some(u)) = (w, u) {
            out.push((w, u.to_string()));
        }
    }
    out
}

/// Width (points of native size, the smaller side) of the panel that is lit, from `devicectl device info displays`.
fn active_panel_min_side(displays: &str) -> Option<f64> {
    for blk in displays.split("\n? ").skip(1) {
        if !(blk.contains("backlight is on") || blk.contains("active: true")) {
            continue;
        }
        let r = blk.split("nativeSize: (").nth(1)?;
        let mut it = r.split(|c| c == ',' || c == ')').map(|x| x.trim().parse::<f64>());
        let (a, b) = (it.next()?.ok()?, it.next()?.ok()?);
        return Some(a.min(b));
    }
    None
}

/// For a simulator with two panels, the display port of the lit one (a screenshot of the dark panel is black). None for ordinary devices.
fn duo_lit_display(id: &str) -> Option<String> {
    let ports = parse_displays(&sc(&["io", id, "enumerate"], T).ok()?);
    if ports.len() < 2 {
        return None;
    }
    let dc = run("xcrun", &["devicectl", "device", "info", "displays", "--device", id], T).ok()?;
    let side = active_panel_min_side(&String::from_utf8_lossy(&dc.stdout))?;
    // the cover panel is the narrower one (native short side under 1500 px)
    let want = if side < 1500.0 { ports.iter().min_by_key(|p| p.0) } else { ports.iter().max_by_key(|p| p.0) };
    want.map(|p| p.1.clone())
}

/// Which panel of a two-panel simulator is lit, `cover` or `inner`; None for an ordinary device. The lit one is the panel with its
/// backlight on (newer OS builds keep `primary`/`active` on the cover whatever the posture).
pub fn lit_panel(id: &str) -> Option<&'static str> {
    let ports = parse_displays(&sc(&["io", id, "enumerate"], T).ok()?);
    if ports.len() < 2 {
        return None;
    }
    let dc = run("xcrun", &["devicectl", "device", "info", "displays", "--device", id], T).ok()?;
    let side = active_panel_min_side(&String::from_utf8_lossy(&dc.stdout))?;
    Some(if side < 1500.0 { "cover" } else { "inner" })
}

const CLAUDE_HINGE_HELPER: &str = "/Applications/Claude.app/Contents/Helpers/Claude iOS Sim.app/Contents/MacOS/claude-ios-sim";
const HINGE_SCRIPT: &str = include_str!("../../guest/duo/hinge.py");

/// Get a two-panel simulator into `want` (`cover` = folded, `inner` = unfolded). Folding cannot be done with `simctl`, so a backend does
/// the move: the command in HANK_POSTURE_CMD, run through `sh -c` with HANK_UDID and HANK_POSE (`closed` or `open`) set. With no command, the hinge
/// helper inside the Claude desktop app is used when it is installed (guest/duo/hinge.py). With no backend
/// (or when it does not get there in time) the error says which way to flip the device.
pub fn ensure_posture(id: &str, want: &str) -> Result<()> {
    if want != "cover" && want != "inner" {
        return fail("posture is `cover` (folded) or `inner` (unfolded)");
    }
    let pose = if want == "cover" { "closed" } else { "open" };
    let mut tried = false;
    let deadline = std::time::Instant::now() + Duration::from_secs(120);
    loop {
        match lit_panel(id) {
            Some(p) if p == want => return Ok(()),
            None => return fail(format!("{id} is not a two-panel simulator (or its displays cannot be read)")),
            _ => {}
        }
        if !tried {
            tried = true;
            match std::env::var("HANK_POSTURE_CMD") {
                Ok(cmd) if !cmd.trim().is_empty() => {
                    let _ = std::process::Command::new("sh").arg("-c").arg(&cmd).env("HANK_UDID", id).env("HANK_POSE", pose).status();
                }
                // no backend given: the simulator helper inside the Claude desktop app, when it is installed
                _ => {
                    let helper = std::env::var("HANK_HINGE_HELPER").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| CLAUDE_HINGE_HELPER.to_string());
                    if std::path::Path::new(&helper).exists() {
                        use std::io::Write;
                        if let Ok(mut c) = std::process::Command::new("python3").arg("-").env("HANK_UDID", id).env("HANK_POSE", pose).stdin(std::process::Stdio::piped()).spawn() {
                            if let Some(mut si) = c.stdin.take() {
                                let _ = si.write_all(HINGE_SCRIPT.as_bytes());
                            }
                            let _ = c.wait();
                        }
                    }
                }
            }
        }
        if std::time::Instant::now() > deadline {
            return fail(format!(
                "{id} is not showing its {want} panel: {} it (Xcode's device hub), or set HANK_POSTURE_CMD to a command that moves the hinge (it gets HANK_UDID and HANK_POSE={pose})",
                if want == "cover" { "fold" } else { "unfold" }
            ));
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

/// Split `bundle arg arg...` on whitespace (arguments are passed straight to simctl, never to a shell).
fn split_launch(app: &str) -> Vec<&str> {
    app.split_whitespace().collect()
}

/// A launch on a loaded host (a watch simulator especially) can take well over a minute.
const LAUNCH_T: Duration = Duration::from_secs(180);

fn sc(args: &[&str], t: Duration) -> Result<String> {
    let mut full = vec!["simctl"];
    full.extend_from_slice(args);
    run_ok("xcrun", &full, t)
}

impl Sim {
    /// Stop every third-party app running on the device except `keep`; returns what was stopped.
    pub fn sweep_foreign(&self, id: &str, keep: &[&str]) -> Vec<String> {
        let Ok(list) = sc(&["spawn", id, "launchctl", "list"], T) else { return Vec::new() };
        let mut killed = Vec::new();
        for b in foreign_apps(&list) {
            if keep.contains(&b.as_str()) {
                continue;
            }
            let _ = sc(&["terminate", id, &b], T);
            killed.push(b);
        }
        killed
    }
}

/// Bundle ids of running third-party apps in `launchctl list` output (`UIKitApplication:<id>[pid]`).
pub fn foreign_apps(list: &str) -> Vec<String> {
    let mut v: Vec<String> = list
        .lines()
        .filter_map(|l| l.split_whitespace().nth(2))
        .filter_map(|n| n.strip_prefix("UIKitApplication:"))
        .map(|n| n.split('[').next().unwrap_or(n).to_string())
        .filter(|b| !b.starts_with("com.apple."))
        .collect();
    v.sort();
    v.dedup();
    v
}

impl Arm for Sim {
    fn name(&self) -> &'static str {
        "sim"
    }
    fn class(&self) -> &'static str {
        "sim"
    }
    fn available(&self) -> Result<String> {
        if which("xcrun").is_none() {
            return fail("xcrun not found (needs macOS with Xcode)");
        }
        sc(&["help"], T).map(|_| "xcrun simctl".into())
    }
    fn devices(&self) -> Result<Vec<Device>> {
        parse_devices(&sc(&["list", "devices", "-j"], T)?)
    }
    fn boot(&self, id: &str) -> Result<String> {
        let o = run("xcrun", &["simctl", "boot", id], Duration::from_secs(240))?;
        // 149 = already booted (Unable to boot device in current state: Booted)
        if o.code != 0 && !o.stderr.contains("current state: Booted") {
            return fail(format!("simctl boot {id}: {}", o.stderr.trim()));
        }
        sc(&["bootstatus", id, "-b"], Duration::from_secs(240))?;
        Ok(id.to_string())
    }
    fn shutdown(&self, id: &str) -> Result<()> {
        let o = run("xcrun", &["simctl", "shutdown", id], T)?;
        if o.code != 0 && !o.stderr.contains("current state: Shutdown") {
            return fail(format!("simctl shutdown {id}: {}", o.stderr.trim()));
        }
        Ok(())
    }
    fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let path = std::env::temp_dir().join(format!("hank-sim-{}-{}.png", std::process::id(), id));
        let p = path.to_string_lossy().into_owned();
        match duo_lit_display(id) {
            Some(d) => sc(&["io", id, "screenshot", "--type=png", "--display", &d, &p], T)?,
            None => sc(&["io", id, "screenshot", "--type=png", &p], T)?,
        };
        let bytes = std::fs::read(&path).map_err(|e| Error::Msg(format!("screenshot unreadable: {e}")))?;
        let _ = std::fs::remove_file(&path);
        Ok(bytes)
    }
    fn install(&self, id: &str, path: &str) -> Result<()> {
        sc(&["install", id, path], Duration::from_secs(180)).map(|_| ())
    }
    /// `app` is a bundle id, optionally followed by launch arguments: `com.x -route home -AppleLanguages (de)`.
    fn launch(&self, id: &str, app: &str) -> Result<()> {
        // Always a fresh process: launching a running app only foregrounds it and drops the arguments.
        // Foreign apps are stopped first: an app launched FROM another one draws a "back to <App>"
        // breadcrumb in the status bar that only a relaunch after terminating the source clears.
        if let Some(bundle) = app.split_whitespace().next() {
            self.sweep_foreign(id, &[bundle]);
        }
        let mut a = vec!["launch", "--terminate-running-process", id];
        a.extend(split_launch(app));
        // Something else shut the device down mid-run (another session's `simctl shutdown all`): wait out
        // a shutdown in progress, boot it again and retry (up to 3 times) rather than failing the scene set.
        let mut last = sc(&a, LAUNCH_T);
        for _ in 0..3 {
            match &last {
                Err(e) if is_shutdown_state(&e.to_string()) || is_service_died(&e.to_string()) || is_launch_transient(&e.to_string()) => {
                    thread::sleep(Duration::from_secs(6));
                    if let Err(b) = self.boot(id) {
                        last = Err(b);
                        continue;
                    }
                    last = sc(&a, LAUNCH_T);
                }
                _ => break,
            }
        }
        last.map(|_| ())
    }
    fn uninstall(&self, id: &str, app: &str) -> Result<()> {
        // absent is fine: a pristine container is the point
        let _ = run("xcrun", &["simctl", "uninstall", id, app], T)?;
        Ok(())
    }
    fn privacy(&self, id: &str, app: &str, service: &str, grant: bool) -> Result<()> {
        if !service.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || service.is_empty() {
            return fail("service is like camera, microphone, photos, location");
        }
        sc(&["privacy", id, if grant { "grant" } else { "revoke" }, service, app], T).map(|_| ())
    }
    fn terminate(&self, id: &str, app: &str) -> Result<()> {
        // an app that is not running is already terminated (simctl exits 3: "found nothing to terminate")
        let o = run("xcrun", &["simctl", "terminate", id, app], T)?;
        if o.code != 0 && o.code != 3 {
            return fail(format!("simctl terminate {id} {app} exited {}: {}", o.code, o.stderr.trim()));
        }
        Ok(())
    }
    fn open_url(&self, id: &str, url: &str) -> Result<()> {
        sc(&["openurl", id, url], T).map(|_| ())
    }
    fn logs(&self, id: &str, lines: usize) -> Result<String> {
        let out = sc(&["spawn", id, "log", "show", "--last", "2m", "--style", "compact"], Duration::from_secs(90))?;
        let all: Vec<&str> = out.lines().collect();
        Ok(all[all.len().saturating_sub(lines)..].join("\n"))
    }
    fn defaults_write(&self, id: &str, domain: &str, key: &str, kind: &str, value: &str) -> Result<()> {
        let ok = |t: &str| !t.is_empty() && t.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c));
        if !ok(domain) || !ok(key) {
            return fail("domain and key are letters, digits, dot, dash, underscore");
        }
        if kind == "delete" {
            let _ = run("xcrun", &["simctl", "spawn", id, "defaults", "delete", domain, key], T)?; // absent is fine
            return Ok(());
        }
        let flag = match kind {
            "bool" => "-bool",
            "int" => "-int",
            "float" => "-float",
            "string" | "" => "-string",
            _ => return fail("kind is bool, int, float or string"),
        };
        spawn_retry(id, &["spawn", id, "defaults", "write", domain, key, flag, value]).map(|_| ())
    }
    /// Simulator-wide language: system chrome (sheets, alerts) follows the device, not the app's launch
    /// arguments. A change needs a reboot to land, and a reboot can drop the appearance and status-bar
    /// overrides, so both are put back.
    fn set_language(&self, id: &str, lang: &str, locale: &str) -> Result<()> {
        if !lang.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') || !locale.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '@' || c == '=') {
            return fail("language is like `de` or `zh-Hans`, locale like `de_DE`");
        }
        let appearance = sc(&["ui", id, "appearance"], T).map(|s| s.trim().to_string()).unwrap_or_default();
        spawn_retry(id, &["spawn", id, "defaults", "write", "-g", "AppleLanguages", "-array", lang])?;
        spawn_retry(id, &["spawn", id, "defaults", "write", "-g", "AppleLocale", "-string", locale])?;
        let _ = run("xcrun", &["simctl", "shutdown", id], T);
        self.boot(id)?;
        // watchOS simulators refuse status-bar overrides: best effort (the status-bar guard still checks iOS frames)
        let _ = self.prepare_shots(id, if appearance == "light" || appearance == "dark" { Some(appearance.as_str()) } else { None });
        Ok(())
    }
    fn prepare_shots(&self, id: &str, appearance: Option<&str>) -> Result<()> {
        sc(
            &["status_bar", id, "override", "--time", "9:41", "--batteryState", "charged", "--batteryLevel", "100", "--wifiBars", "3", "--cellularBars", "4", "--operatorName", ""],
            T,
        )?;
        if let Some(a) = appearance {
            if a != "light" && a != "dark" {
                return fail("appearance is `light` or `dark`");
            }
            sc(&["ui", id, "appearance", a], T)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn foreign_apps_skip_system_apps_and_dedupe() {
        let l = "PID\tStatus\tLabel\n123\t0\tUIKitApplication:com.x.One[abcd][rb-legacy]\n124\t0\tUIKitApplication:com.apple.Preferences[1]\n125\t0\tUIKitApplication:com.x.One[abcd]\n126\t0\tcom.apple.thing";
        assert_eq!(foreign_apps(l), vec!["com.x.One"]);
    }
    #[test]
    fn shutdown_states_are_recognised() {
        assert!(is_shutdown_state("Unable to lookup in current state: Shutting Down"));
        assert!(is_shutdown_state("x current state: Shutdown"));
        assert!(!is_shutdown_state("current state: Booted"));
        assert!(is_service_died("The operation couldn’t be completed. (Mach error -308 - (ipc/mig) server died)"));
        assert!(!is_service_died("app crashed"));
        assert!(is_launch_transient("Underlying error (domain=FBSOpenApplicationServiceErrorDomain, code=4):"));
        assert!(!is_launch_transient("domain=FBSOpenApplicationServiceErrorDomain, code=1"));
        assert!(is_spawn_lost("Underlying error (domain=com.apple.SimLaunchHostService.RequestError, code=3)"));
        assert!(!is_spawn_lost("defaults: unknown domain"));
    }

    #[test]
    fn duo_ports_and_lit_panel() {
        let e = "Port:\n UUID: AAAA-1\n Display class: 0\n Default width: 1398\nPort:\n UUID: BBBB-2\n Display class: 0\n Default width: 2007\nPort:\n UUID: CCCC\n Display class: 1\n Default width: 9\n";
        let p = parse_displays(e);
        assert_eq!(p, vec![(1398, "AAAA-1".to_string()), (2007, "BBBB-2".to_string())]);
        let d = "Displays:\n? 0: x\n  active: false\n  nativeSize: (2007.0, 2853.0)\n? 1: y\n  active: true\n  nativeSize: (1398.0, 2034.0)\n";
        assert_eq!(active_panel_min_side(d), Some(1398.0));
        // newer OS builds: `primary`/`(active)` stay on the cover panel; the lit one is the one with its backlight on
        let newer = "Current Displays:\n? 1: LCD (primary) (active):\n    ? nativeSize: (1398.0, 2034.0)\n    ? primary: true\n    ? backlightState: backlight is off\n? 3: LCD-1:\n    ? nativeSize: (2007.0, 2853.0)\n    ? primary: false\n    ? backlightState: backlight is on and active\n";
        assert_eq!(active_panel_min_side(newer), Some(2007.0));
    }
    #[test]
    fn launch_arguments_split_on_whitespace() {
        assert_eq!(split_launch("com.x -route home -AppleLanguages (de)"), vec!["com.x", "-route", "home", "-AppleLanguages", "(de)"]);
        assert_eq!(split_launch("com.x"), vec!["com.x"]);
    }
    #[test]
    fn parses_simctl_json() {
        let j = r#"{"devices":{"com.apple.CoreSimulator.SimRuntime.iOS-18-0":[
          {"udid":"A","name":"iPhone 16","state":"Booted","isAvailable":true},
          {"udid":"B","name":"Gone","state":"Shutdown","isAvailable":false}],
          "com.apple.CoreSimulator.SimRuntime.watchOS-11-0":[
          {"udid":"C","name":"Watch","state":"Shutdown","isAvailable":true}]}}"#;
        let d = parse_devices(j).unwrap();
        assert_eq!(d.len(), 2);
        assert!(d.iter().any(|x| x.id == "A" && x.booted && x.platform == "ios" && x.os == "18.0"));
        assert!(d.iter().any(|x| x.id == "C" && x.platform == "watchos"));
    }
}
