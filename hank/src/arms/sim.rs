//! Apple simulators (iOS, iPadOS, tvOS, watchOS, visionOS) through `xcrun simctl`.
//! simctl has no touch or keyboard injection, so tap/swipe/type/key are Unsupported until the
//! HID bridge lands (phase 1b). Everything else is real.

use crate::arm::{Arm, Device};
use crate::util::{fail, run, run_ok, which, Error, Result};
use serde_json::Value;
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

/// Split `bundle arg arg...` on whitespace (arguments are passed straight to simctl, never to a shell).
fn split_launch(app: &str) -> Vec<&str> {
    app.split_whitespace().collect()
}

fn sc(args: &[&str], t: Duration) -> Result<String> {
    let mut full = vec!["simctl"];
    full.extend_from_slice(args);
    run_ok("xcrun", &full, t)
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
        sc(&["io", id, "screenshot", "--type=png", &p], T)?;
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
        let mut a = vec!["launch", "--terminate-running-process", id];
        a.extend(split_launch(app));
        sc(&a, T).map(|_| ())
    }
    fn terminate(&self, id: &str, app: &str) -> Result<()> {
        sc(&["terminate", id, app], T).map(|_| ())
    }
    fn open_url(&self, id: &str, url: &str) -> Result<()> {
        sc(&["openurl", id, url], T).map(|_| ())
    }
    fn logs(&self, id: &str, lines: usize) -> Result<String> {
        let out = sc(&["spawn", id, "log", "show", "--last", "2m", "--style", "compact"], Duration::from_secs(90))?;
        let all: Vec<&str> = out.lines().collect();
        Ok(all[all.len().saturating_sub(lines)..].join("\n"))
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
