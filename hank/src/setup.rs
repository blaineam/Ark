//! `hank doctor` (what is ready) and `hank setup` (ask a few questions, show the plan, run it).
//! Setup installs host tooling and fetches guest images; it never signs in anywhere. The plan is
//! always printed first, and nothing runs without a yes (or `--yes`).

use crate::arms::{android, web};
use crate::util::{fail, home, run_ok, which, Result};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::process::{Command, ExitCode, Stdio};
use std::time::Duration;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Os {
    Mac,
    Linux,
    Windows,
}
pub fn host() -> Os {
    if cfg!(target_os = "macos") { Os::Mac } else if cfg!(windows) { Os::Windows } else { Os::Linux }
}
fn arm64() -> bool {
    std::env::consts::ARCH == "aarch64"
}

pub struct Item {
    pub id: &'static str,
    pub label: &'static str,
    pub group: &'static str,
}

pub const ITEMS: &[Item] = &[
    Item { id: "ios", label: "iOS, iPadOS and CarPlay simulators", group: "Apple" },
    Item { id: "tvos", label: "tvOS simulator", group: "Apple" },
    Item { id: "watchos", label: "watchOS simulator", group: "Apple" },
    Item { id: "visionos", label: "visionOS simulator", group: "Apple" },
    Item { id: "android", label: "Android phone/tablet emulator", group: "Android" },
    Item { id: "wear", label: "Wear OS emulator", group: "Android" },
    Item { id: "tv", label: "Android TV emulator", group: "Android" },
    Item { id: "auto", label: "Android Auto (Desktop Head Unit)", group: "Android" },
    Item { id: "chrome", label: "Google Chrome", group: "Browsers" },
    Item { id: "edge", label: "Microsoft Edge", group: "Browsers" },
    Item { id: "firefox", label: "Firefox", group: "Browsers" },
    Item { id: "safari", label: "Safari automation (safaridriver)", group: "Browsers" },
    Item { id: "docker", label: "Docker", group: "Containers" },
    Item { id: "guest-linux", label: "Linux guest VM (Debian cloud image + QEMU)", group: "Guest VMs" },
    Item { id: "guest-macos", label: "macOS guest VM (Tart, Apple silicon only)", group: "Guest VMs" },
    Item { id: "guest-windows", label: "Windows guest VM tooling (QEMU + TPM)", group: "Guest VMs" },
    Item { id: "cluster", label: "Cluster node networking (Tailscale)", group: "Cluster" },
];

#[derive(Clone)]
pub enum Step {
    Cmd { desc: String, args: Vec<String> },
    AndroidImage { tag: &'static str, avd: &'static str, device: &'static str },
    Licenses,
    Download { desc: String, url: String, dest: PathBuf, sums: Option<String> },
    Confirm { desc: String, text: &'static str },
    Manual(String),
}
impl Step {
    pub fn key(&self) -> String {
        match self {
            Step::Cmd { desc, .. } | Step::Download { desc, .. } | Step::Confirm { desc, .. } => desc.clone(),
            Step::AndroidImage { avd, .. } => format!("avd {avd}"),
            Step::Licenses => "android licenses".into(),
            Step::Manual(m) => m.clone(),
        }
    }
    pub fn describe(&self) -> String {
        match self {
            Step::Cmd { desc, args } => format!("{desc}\n       $ {}", args.join(" ")),
            Step::Download { desc, url, .. } => format!("{desc}\n       $ curl -fL {url}"),
            Step::AndroidImage { tag, avd, .. } => format!("Install the newest `{tag}` system image and create the `{avd}` virtual device"),
            Step::Licenses => "Accept the Android SDK licences".into(),
            Step::Confirm { desc, .. } => desc.clone(),
            Step::Manual(m) => format!("MANUAL: {m}"),
        }
    }
}

fn s(v: &[&str]) -> Vec<String> {
    v.iter().map(|x| x.to_string()).collect()
}

/// Install a package with the host's package manager. (mac cask or formula, apt, winget)
fn pkg(desc: &str, mac: (&str, bool), apt: &str, winget: &str) -> Step {
    let args = match host() {
        Os::Mac => if mac.1 { s(&["brew", "install", "--cask", mac.0]) } else { s(&["brew", "install", mac.0]) },
        Os::Linux => s(&["sudo", "apt-get", "install", "-y", apt]),
        Os::Windows => s(&["winget", "install", "-e", "--id", winget, "--accept-package-agreements", "--accept-source-agreements"]),
    };
    Step::Cmd { desc: desc.into(), args }
}

fn simctl_has(platform: &str) -> bool {
    run_ok("xcrun", &["simctl", "list", "runtimes"], Duration::from_secs(30)).map(|t| t.contains(&format!("SimRuntime.{platform}-"))).unwrap_or(false)
}
fn avd_exists(name: &str) -> bool {
    let em = android::emulator_path();
    em.and_then(|e| run_ok(&e, &["-list-avds"], Duration::from_secs(20)).ok()).map(|t| t.lines().any(|l| l.trim() == name)).unwrap_or(false)
}
pub fn image_dir() -> PathBuf {
    home().join(".hank/images")
}
fn debian_image() -> String {
    format!("debian-13-genericcloud-{}.qcow2", if arm64() { "arm64" } else { "amd64" })
}

/// Some(detail) when ready.
pub fn check(id: &str) -> Option<String> {
    match id {
        "ios" => simctl_has("iOS").then(|| "runtime installed".into()),
        "tvos" => simctl_has("tvOS").then(|| "runtime installed".into()),
        "watchos" => simctl_has("watchOS").then(|| "runtime installed".into()),
        "visionos" => (simctl_has("xrOS") || simctl_has("visionOS")).then(|| "runtime installed".into()),
        "android" => (android::adb_path().is_some() && android::emulator_path().is_some() && avd_exists("hank-phone")).then(|| "hank-phone AVD".into()),
        "wear" => avd_exists("hank-wear").then(|| "hank-wear AVD".into()),
        "tv" => avd_exists("hank-tv").then(|| "hank-tv AVD".into()),
        "auto" => android::default_sdk_root().join("extras/google/auto").is_dir().then(|| "DHU installed".into()),
        "chrome" | "edge" | "firefox" => web::browser_path(id),
        "safari" => which("safaridriver").or_else(|| PathBuf::from("/usr/bin/safaridriver").is_file().then(|| "/usr/bin/safaridriver".into())).map(|p| p.display().to_string()),
        "docker" => which("docker").map(|p| p.display().to_string()),
        "guest-linux" => (which(if arm64() { "qemu-system-aarch64" } else { "qemu-system-x86_64" }).is_some() && image_dir().join(debian_image()).is_file()).then(|| "qemu + image".into()),
        "guest-macos" => which("tart").map(|p| p.display().to_string()),
        "guest-windows" => ((which("qemu-system-x86_64").is_some() || which("qemu-system-aarch64").is_some()) && which("swtpm").is_some()).then(|| "qemu + swtpm".into()),
        "cluster" => which("tailscale").map(|p| p.display().to_string()).or_else(|| PathBuf::from("/Applications/Tailscale.app").is_dir().then(|| "Tailscale.app".into())),
        _ => None,
    }
}

fn xcode_platform(name: &str) -> Vec<Step> {
    if host() != Os::Mac {
        return vec![Step::Manual("Apple simulators only run on a Mac".into())];
    }
    if which("xcodebuild").is_none() {
        return vec![Step::Manual("install Xcode from the App Store, open it once and accept the licence, then re-run setup".into())];
    }
    vec![Step::Cmd { desc: format!("Download the {name} simulator runtime (several GB)"), args: s(&["xcodebuild", "-downloadPlatform", name]) }]
}

fn android_base() -> Vec<Step> {
    let mut v = Vec::new();
    if android::java_home().is_none() {
        v.push(pkg("Install a JDK (needed by the Android tools)", ("openjdk@21", false), "openjdk-21-jdk", "EclipseAdoptium.Temurin.21.JDK"));
    }
    if which("sdkmanager").is_none() && !android::default_sdk_root().join("cmdline-tools/latest/bin/sdkmanager").is_file() {
        if host() == Os::Mac {
            v.push(pkg("Install the Android command-line tools", ("android-commandlinetools", true), "", ""));
        } else {
            v.push(Step::Manual("install the Android command-line tools (https://developer.android.com/studio#command-line-tools-only) into ~/Android/Sdk/cmdline-tools/latest".into()));
        }
    }
    v.push(Step::Licenses);
    let root = format!("--sdk_root={}", android::default_sdk_root().display());
    v.push(Step::Cmd { desc: "Install platform-tools and the emulator".into(), args: vec!["sdkmanager".into(), root, "platform-tools".into(), "emulator".into()] });
    v
}

pub fn plan(id: &str) -> Vec<Step> {
    let linux_qemu = || pkg("Install QEMU", ("qemu", false), "qemu-system qemu-utils", "SoftwareFreedomConservancy.QEMU");
    match id {
        "ios" => xcode_platform("iOS"),
        "tvos" => xcode_platform("tvOS"),
        "watchos" => xcode_platform("watchOS"),
        "visionos" => xcode_platform("visionOS"),
        "android" => [android_base(), vec![Step::AndroidImage { tag: "google_apis_playstore", avd: "hank-phone", device: "pixel_8" }]].concat(),
        "wear" => [android_base(), vec![Step::AndroidImage { tag: "android-wear", avd: "hank-wear", device: "wearos_small_round" }]].concat(),
        "tv" => [android_base(), vec![Step::AndroidImage { tag: "android-tv", avd: "hank-tv", device: "tv_1080p" }]].concat(),
        "auto" => {
            let root = format!("--sdk_root={}", android::default_sdk_root().display());
            let mut v = android_base();
            v.push(Step::Cmd { desc: "Install the Android Auto Desktop Head Unit".into(), args: vec!["sdkmanager".into(), root, "extras;google;auto".into()] });
            v.push(Step::Manual("enable Android Auto developer mode on the phone image, then start the head-unit server and run the DHU".into()));
            v
        }
        "chrome" => vec![pkg("Install Google Chrome", ("google-chrome", true), "chromium", "Google.Chrome")],
        "edge" => vec![pkg("Install Microsoft Edge", ("microsoft-edge", true), "microsoft-edge-stable", "Microsoft.Edge")],
        "firefox" => vec![pkg("Install Firefox", ("firefox", true), "firefox", "Mozilla.Firefox")],
        "safari" => if host() == Os::Mac { vec![Step::Cmd { desc: "Enable Safari remote automation (asks for your password)".into(), args: s(&["sudo", "safaridriver", "--enable"]) }] } else { vec![Step::Manual("Safari only exists on macOS".into())] },
        "docker" => vec![pkg("Install Docker", ("docker", true), "docker.io", "Docker.DockerDesktop")],
        "guest-linux" => {
            let img = debian_image();
            let base = "https://cloud.debian.org/images/cloud/trixie/latest";
            vec![
                linux_qemu(),
                Step::Download { desc: format!("Download {img} (verified against Debian's SHA512SUMS)"), url: format!("{base}/{img}"), dest: image_dir().join(&img), sums: Some(format!("{base}/SHA512SUMS")) },
            ]
        }
        "guest-macos" => {
            if host() != Os::Mac || !arm64() {
                return vec![Step::Manual("macOS guests need an Apple-silicon Mac (Apple's licence also caps it at two macOS VMs per Mac)".into())];
            }
            let image = std::env::var("HANK_MACOS_IMAGE").unwrap_or_else(|_| "ghcr.io/cirruslabs/macos-sequoia-base:latest".into());
            vec![
                Step::Cmd { desc: "Install Tart".into(), args: s(&["brew", "install", "cirruslabs/cli/tart"]) },
                Step::Cmd { desc: "Clone the macOS base image as `hank-macos` (about 25 GB; override with HANK_MACOS_IMAGE)".to_string(), args: vec!["tart".into(), "clone".into(), image, "hank-macos".into()] },
            ]
        }
        "guest-windows" => vec![
            Step::Confirm { desc: "Accept the Windows evaluation licence terms".into(), text: "Windows guests use Microsoft's evaluation edition (about 90 days). Only continue if you accept Microsoft's evaluation licence terms." },
            linux_qemu(),
            pkg("Install swtpm (virtual TPM for Windows 11)", ("swtpm", false), "swtpm", "none"),
            Step::Manual("the unattended Windows 11 install itself lands with the VM arm (phase 2); on the NAS use soren/nas-vm `nas-vm.sh build windows11` today".into()),
        ],
        "cluster" => vec![pkg("Install Tailscale", ("tailscale", true), "tailscale", "Tailscale.Tailscale"), Step::Manual("sign in to Tailscale yourself (`tailscale up`); Hank never handles your credentials".into())],
        _ => vec![],
    }
}

/// Merge plans, dropping repeated steps (two Android items share the SDK install).
pub fn combined(ids: &[String]) -> Vec<Step> {
    let mut seen = std::collections::HashSet::new();
    ids.iter().flat_map(|i| plan(i)).filter(|st| seen.insert(st.key())).collect()
}

pub fn doctor(json: bool) -> String {
    if json {
        let items: Vec<String> = ITEMS.iter().map(|i| format!("{{\"id\":\"{}\",\"ready\":{}}}", i.id, check(i.id).is_some())).collect();
        return format!("[{}]", items.join(","));
    }
    let mut out = format!("Hank doctor ({:?}, {})\n", host(), std::env::consts::ARCH);
    let mut group = "";
    for i in ITEMS {
        if i.group != group {
            group = i.group;
            out.push_str(&format!("\n{group}\n"));
        }
        match check(i.id) {
            Some(d) => out.push_str(&format!("  ok       {:<14} {}  ({d})\n", i.id, i.label)),
            None => out.push_str(&format!("  missing  {:<14} {}\n", i.id, i.label)),
        }
    }
    out.push_str("\nRun `hank setup` to install what is missing.\n");
    out
}

fn ask(prompt: &str) -> String {
    print!("{prompt}");
    let _ = std::io::stdout().flush();
    let mut l = String::new();
    let _ = std::io::stdin().lock().read_line(&mut l);
    l.trim().to_string()
}
fn yes(prompt: &str) -> bool {
    matches!(ask(&format!("{prompt} [y/N] ")).to_lowercase().as_str(), "y" | "yes")
}
fn is_tty() -> bool {
    // SAFETY: isatty only inspects a descriptor.
    unsafe { libc::isatty(0) == 1 }
}

/// Parse "1 3 android,chrome", "all" or "" against the item list.
pub fn parse_selection(input: &str, defaults: &[&str]) -> std::result::Result<Vec<String>, String> {
    let t = input.trim();
    if t.is_empty() {
        return Ok(defaults.iter().map(|d| d.to_string()).collect());
    }
    if t == "all" {
        return Ok(ITEMS.iter().map(|i| i.id.to_string()).collect());
    }
    let mut out = Vec::new();
    for tok in t.split(|c: char| c == ',' || c.is_whitespace()).filter(|x| !x.is_empty()) {
        let id = match tok.parse::<usize>() {
            Ok(n) if n >= 1 && n <= ITEMS.len() => ITEMS[n - 1].id,
            _ => ITEMS.iter().find(|i| i.id == tok).map(|i| i.id).ok_or_else(|| format!("unknown platform `{tok}`"))?,
        };
        if !out.iter().any(|o| o == id) {
            out.push(id.to_string());
        }
    }
    Ok(out)
}

fn java_env() -> Vec<(String, String)> {
    let mut e = vec![("ANDROID_HOME".to_string(), android::default_sdk_root().display().to_string()), ("ANDROID_SDK_ROOT".to_string(), android::default_sdk_root().display().to_string())];
    if let Some(j) = android::java_home() {
        e.push(("JAVA_HOME".into(), j));
    }
    e
}

fn spawn(args: &[String], stdin: Option<&str>) -> Result<bool> {
    let mut c = Command::new(&args[0]);
    c.args(&args[1..]).envs(java_env());
    if stdin.is_some() {
        c.stdin(Stdio::piped());
    }
    let mut child = c.spawn().map_err(|e| crate::util::Error::Msg(format!("cannot start {}: {e}", args[0])))?;
    if let (Some(text), Some(mut si)) = (stdin, child.stdin.take()) {
        let _ = si.write_all(text.as_bytes());
    }
    Ok(child.wait()?.success())
}

/// Highest-API system image for `tag` on this CPU, from `sdkmanager --list` text.
pub fn pick_image(list: &str, tag: &str) -> Option<String> {
    let abi = if arm64() { "arm64-v8a" } else { "x86_64" };
    list.split_whitespace()
        .filter(|w| w.starts_with("system-images;android-"))
        .filter_map(|w| {
            let p: Vec<&str> = w.split(';').collect();
            (p.len() == 4 && p[2] == tag && p[3] == abi).then(|| (p[1].trim_start_matches("android-").parse::<f64>().ok(), w))
        })
        .filter_map(|(api, w)| api.map(|a| (a, w)))
        .max_by(|a, b| a.0.partial_cmp(&b.0).unwrap())
        .map(|(_, w)| w.to_string())
}

fn exec(step: &Step, assume_yes: bool) -> Result<bool> {
    match step {
        Step::Cmd { args, .. } => spawn(args, None),
        Step::Licenses => spawn(&["sdkmanager".into(), format!("--sdk_root={}", android::default_sdk_root().display()), "--licenses".into()], Some(&"y\n".repeat(40))),
        Step::AndroidImage { tag, avd, device } => {
            let root = format!("--sdk_root={}", android::default_sdk_root().display());
            let list = run_ok("sdkmanager", &[&root, "--list"], Duration::from_secs(180))?;
            let Some(image) = pick_image(&list, tag) else { return fail(format!("no `{tag}` system image for this CPU in `sdkmanager --list`")) };
            println!("       using {image}");
            if !spawn(&["sdkmanager".into(), root, image.clone()], None)? {
                return Ok(false);
            }
            spawn(&["avdmanager".into(), "create".into(), "avd".into(), "--force".into(), "-n".into(), (*avd).into(), "-k".into(), image, "-d".into(), (*device).into()], Some("no\n"))
        }
        Step::Download { url, dest, sums, .. } => {
            std::fs::create_dir_all(dest.parent().unwrap())?;
            let d = dest.display().to_string();
            if !spawn(&s(&["curl", "-fL", "--progress-bar", "-o", &d, url]), None)? {
                return Ok(false);
            }
            if let Some(sum_url) = sums {
                let sums_text = run_ok("curl", &["-fsSL", sum_url], Duration::from_secs(60))?;
                let name = dest.file_name().unwrap().to_string_lossy().into_owned();
                let want = sums_text.lines().find(|l| l.ends_with(&name)).and_then(|l| l.split_whitespace().next()).map(str::to_string);
                let tool: Vec<&str> = if which("sha512sum").is_some() { vec!["sha512sum"] } else { vec!["shasum", "-a", "512"] };
                let mut args = tool[1..].to_vec();
                args.push(&d);
                let got = run_ok(tool[0], &args, Duration::from_secs(300))?.split_whitespace().next().map(str::to_string);
                if want.is_none() || want != got {
                    let _ = std::fs::remove_file(dest);
                    return fail("checksum mismatch, download deleted");
                }
                println!("       checksum verified");
            }
            Ok(true)
        }
        Step::Confirm { text, .. } => {
            if assume_yes && std::env::var("HANK_ACCEPT_WINDOWS_EVAL").as_deref() == Ok("1") {
                return Ok(true);
            }
            if assume_yes || !is_tty() {
                return fail("needs your acceptance: run interactively, or set HANK_ACCEPT_WINDOWS_EVAL=1 with --yes");
            }
            println!("       {text}");
            Ok(yes("       Accept?"))
        }
        Step::Manual(_) => Ok(true),
    }
}

pub fn setup(argv: &[String]) -> ExitCode {
    let mut args = argv.to_vec();
    let take = |args: &mut Vec<String>, f: &str| args.iter().position(|a| a == f).map(|i| { args.remove(i); }).is_some();
    let assume_yes = take(&mut args, "--yes");
    let plan_only = take(&mut args, "--plan");
    let picked = args.iter().position(|a| a == "--platforms").and_then(|i| { args.remove(i); (i < args.len()).then(|| args.remove(i)) });

    println!("Hank setup on {:?} {}\n", host(), std::env::consts::ARCH);
    let interactive = is_tty() && picked.is_none();
    let chosen = if let Some(p) = picked {
        parse_selection(&p, &[])
    } else if !interactive {
        eprintln!("hank setup: not a terminal. Pass --platforms a,b (see `hank doctor` for ids).");
        return ExitCode::from(2);
    } else {
        let mut group = "";
        for (n, i) in ITEMS.iter().enumerate() {
            if i.group != group {
                group = i.group;
                println!("{group}");
            }
            println!("  {:>2}. {:<14} {:<48} {}", n + 1, i.id, i.label, if check(i.id).is_some() { "[ready]" } else { "" });
        }
        let defaults: Vec<&str> = match host() { Os::Mac => vec!["ios", "android", "chrome"], _ => vec!["android", "chrome"] };
        let mut sel = parse_selection(&ask(&format!("\nWhich do you need? Numbers or ids, `all`, or Enter for {}: ", defaults.join(" "))), &defaults);
        if let Ok(v) = sel.as_mut() {
            for (q, id) in [("Run Linux guest VMs on this machine?", "guest-linux"), ("Run Windows guest VMs on this machine?", "guest-windows"), ("Run macOS guest VMs on this machine?", "guest-macos"), ("Join a multi-machine cluster (Tailscale)?", "cluster"), ("Test Docker targets?", "docker")] {
                if !v.iter().any(|x| x == id) && (id != "guest-macos" || (host() == Os::Mac && arm64())) && yes(q) {
                    v.push(id.to_string());
                }
            }
        }
        sel
    };
    let chosen = match chosen {
        Ok(c) => c,
        Err(e) => {
            eprintln!("hank setup: {e}");
            return ExitCode::from(2);
        }
    };
    let missing: Vec<String> = chosen.iter().filter(|c| check(c).is_none()).cloned().collect();
    for c in chosen.iter().filter(|c| check(c).is_some()) {
        println!("already ready: {c}");
    }
    if missing.is_empty() {
        println!("Nothing to install.");
        return ExitCode::SUCCESS;
    }
    let steps = combined(&missing);
    println!("\nPlan:");
    for (n, st) in steps.iter().enumerate() {
        println!("  {}. {}", n + 1, st.describe());
    }
    if plan_only {
        return ExitCode::SUCCESS;
    }
    if !assume_yes && !(interactive && yes("\nRun this plan?")) {
        println!("Nothing changed.");
        return ExitCode::SUCCESS;
    }
    let mut failed = 0;
    for (n, st) in steps.iter().enumerate() {
        println!("\n[{}/{}] {}", n + 1, steps.len(), st.describe().lines().next().unwrap_or(""));
        match exec(st, assume_yes) {
            Ok(true) => {}
            Ok(false) => {
                failed += 1;
                eprintln!("       step failed");
                if !assume_yes && interactive && !yes("       Continue with the remaining steps?") {
                    break;
                }
            }
            Err(e) => {
                failed += 1;
                eprintln!("       {e}");
            }
        }
    }
    println!("\n{}", doctor(false));
    if failed > 0 { ExitCode::FAILURE } else { ExitCode::SUCCESS }
}


#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn selection_parses_numbers_ids_all_and_default() {
        assert_eq!(parse_selection("1 chrome,1", &[]).unwrap(), vec!["ios", "chrome"]);
        assert_eq!(parse_selection("", &["ios"]).unwrap(), vec!["ios"]);
        assert_eq!(parse_selection("all", &[]).unwrap().len(), ITEMS.len());
        assert!(parse_selection("nope", &[]).is_err());
        assert!(parse_selection("99", &[]).is_err());
    }
    #[test]
    fn every_item_has_a_plan_and_check() {
        for i in ITEMS {
            assert!(!plan(i.id).is_empty(), "{} has no plan", i.id);
            let _ = check(i.id);
        }
    }
    #[test]
    fn shared_android_steps_are_not_repeated() {
        let ids = vec!["android".to_string(), "wear".to_string(), "tv".to_string()];
        let steps = combined(&ids);
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::Licenses)).count(), 1);
        assert_eq!(steps.iter().filter(|s| matches!(s, Step::AndroidImage { .. })).count(), 3);
    }
    #[test]
    fn picks_newest_matching_image() {
        let l = "system-images;android-34;google_apis;arm64-v8a | 1\nsystem-images;android-36;google_apis;arm64-v8a | 1\nsystem-images;android-36;google_apis;x86_64 | 1\nsystem-images;android-VanillaIceCream;google_apis;arm64-v8a";
        let want = if arm64() { "system-images;android-36;google_apis;arm64-v8a" } else { "system-images;android-36;google_apis;x86_64" };
        assert_eq!(pick_image(l, "google_apis").as_deref(), Some(want));
        assert_eq!(pick_image(l, "android-wear"), None);
    }
}
