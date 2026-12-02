//! Browsers. Phase 1 is one-shot: `open_url` records the page, `screenshot` renders it with the
//! browser's own headless mode. Clicking, typing and the DOM tree arrive with the CDP/BiDi
//! driver (phase 1b). Safari has no headless capture and is listed as unavailable.

use crate::arm::{Arm, Device};
use crate::util::{fail, home, run, which, Error, Result};
use std::path::PathBuf;
use std::time::Duration;

pub struct Web;

struct Browser {
    id: &'static str,
    name: &'static str,
    bins: &'static [&'static str],
    firefox: bool,
}

const BROWSERS: &[Browser] = &[
    Browser { id: "chrome", name: "Google Chrome", bins: &["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "C:/Program Files/Google/Chrome/Application/chrome.exe"], firefox: false },
    Browser { id: "edge", name: "Microsoft Edge", bins: &["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "microsoft-edge", "microsoft-edge-stable", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe"], firefox: false },
    Browser { id: "firefox", name: "Firefox", bins: &["/Applications/Firefox.app/Contents/MacOS/firefox", "firefox", "C:/Program Files/Mozilla Firefox/firefox.exe"], firefox: true },
];

fn find(b: &Browser) -> Option<String> {
    b.bins.iter().find_map(|p| if p.contains('/') || p.contains('\\') { PathBuf::from(p).is_file().then(|| p.to_string()) } else { which(p).map(|x| x.to_string_lossy().into_owned()) })
}

pub fn browser_path(id: &str) -> Option<String> {
    BROWSERS.iter().find(|b| b.id == id).and_then(find)
}

fn url_file(id: &str) -> PathBuf {
    home().join(".hank").join(format!("web-{id}.url"))
}

impl Arm for Web {
    fn name(&self) -> &'static str {
        "web"
    }
    fn class(&self) -> &'static str {
        "web"
    }
    fn available(&self) -> Result<String> {
        let found: Vec<_> = BROWSERS.iter().filter(|b| find(b).is_some()).map(|b| b.id).collect();
        if found.is_empty() { fail("no Chrome, Edge or Firefox found") } else { Ok(found.join(", ")) }
    }
    fn devices(&self) -> Result<Vec<Device>> {
        Ok(BROWSERS.iter().filter(|b| find(b).is_some()).map(|b| Device { id: b.id.into(), name: b.name.into(), booted: true, platform: "browser".into(), os: String::new() }).collect())
    }
    fn occupied(&self) -> Result<usize> {
        Ok(0) // headless runs are short-lived; the `web` lease class bounds concurrency instead
    }
    fn boot(&self, id: &str) -> Result<String> {
        Ok(id.to_string())
    }
    fn shutdown(&self, _id: &str) -> Result<()> {
        Ok(())
    }
    fn open_url(&self, id: &str, url: &str) -> Result<()> {
        if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file://")) {
            return fail("url must be http, https or file");
        }
        std::fs::create_dir_all(home().join(".hank"))?;
        std::fs::write(url_file(id), url)?;
        Ok(())
    }
    fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let b = BROWSERS.iter().find(|b| b.id == id).ok_or_else(|| Error::Msg(format!("unknown browser `{id}` (chrome, edge, firefox)")))?;
        let bin = find(b).ok_or_else(|| Error::Msg(format!("{} is not installed", b.name)))?;
        let url = std::fs::read_to_string(url_file(id)).map_err(|_| Error::Msg("open_url first".into()))?;
        let out = std::env::temp_dir().join(format!("hank-web-{}-{id}.png", std::process::id()));
        let o = out.to_string_lossy().into_owned();
        let profile = std::env::temp_dir().join(format!("hank-profile-{}-{id}", std::process::id()));
        let p = profile.to_string_lossy().into_owned();
        let args: Vec<String> = if b.firefox {
            vec!["--headless".into(), "--screenshot".into(), o.clone(), "--window-size=1280,800".into(), url.trim().into()]
        } else {
            vec!["--headless=new".into(), format!("--screenshot={o}"), "--window-size=1280,800".into(), "--hide-scrollbars".into(), format!("--user-data-dir={p}"), "--no-first-run".into(), url.trim().into()]
        };
        let refs: Vec<&str> = args.iter().map(String::as_str).collect();
        let r = run(&bin, &refs, Duration::from_secs(60));
        let bytes = std::fs::read(&out);
        let _ = std::fs::remove_file(&out);
        let _ = std::fs::remove_dir_all(&profile);
        r?;
        bytes.map_err(|_| Error::Msg("browser produced no screenshot".into()))
    }
}
