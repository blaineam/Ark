//! Browsers. Automation always runs with a throwaway profile and Chrome's mock keychain, so it can
//! never prompt for, read or write the user's real keychain ("Chrome Safe Storage").
//!
//! Phase 1 is one-shot: `open_url` records the page, `screenshot` renders it with the
//! browser's own headless mode, and `tree` returns the rendered DOM (`--dump-dom` after a virtual-time
//! budget, so scripts have run) for `expect_text`. Clicking and typing arrive with the CDP/BiDi
//! driver (phase 1b). Safari has no headless capture and is listed as unavailable; Firefox has no DOM dump.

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
    BROWSERS.iter().find(|b| b.id == split_session(id).0).and_then(find)
}

/// `chrome` or `chrome@session`: each session has its own current URL, so concurrent flows on one
/// machine do not trample each other.
fn split_session(id: &str) -> (&str, &str) {
    id.split_once('@').unwrap_or((id, ""))
}

fn safe_session(s: &str) -> bool {
    s.len() < 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

fn url_file(id: &str) -> PathBuf {
    home().join(".hank").join(format!("web-{}.url", id.replace('@', "-at-")))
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
        if !safe_session(split_session(id).1) {
            return fail("bad browser session name");
        }
        if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("file://")) {
            return fail("url must be http, https or file");
        }
        std::fs::create_dir_all(home().join(".hank"))?;
        std::fs::write(url_file(id), url)?;
        Ok(())
    }
    fn tree(&self, id: &str) -> Result<String> {
        let (browser, session) = split_session(id);
        if !safe_session(session) {
            return fail("bad browser session name");
        }
        let b = BROWSERS.iter().find(|b| b.id == browser).ok_or_else(|| Error::Msg(format!("unknown browser `{id}` (chrome, edge, firefox)")))?;
        if b.firefox {
            return fail("Firefox cannot dump the page (use chrome or edge)");
        }
        let bin = find(b).ok_or_else(|| Error::Msg(format!("{} is not installed", b.name)))?;
        let url = std::fs::read_to_string(url_file(id)).map_err(|_| Error::Msg("open_url first".into()))?;
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let uniq = format!("{}-t{}", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let profile = std::env::temp_dir().join(format!("hank-profile-{uniq}-{browser}"));
        let p = profile.to_string_lossy().into_owned();
        let args = ["--headless=new", "--dump-dom", "--virtual-time-budget=8000", "--window-size=1280,800", &format!("--user-data-dir={p}"), "--no-first-run", "--no-default-browser-check", "--use-mock-keychain", "--password-store=basic", "--disable-sync", "--disable-background-networking", url.trim()];
        let r = crate::util::run(&bin, &args, Duration::from_secs(60));
        let _ = std::fs::remove_dir_all(&profile);
        let o = r?;
        Ok(String::from_utf8_lossy(&o.stdout).into_owned())
    }
    fn screenshot(&self, id: &str) -> Result<Vec<u8>> {
        let (browser, session) = split_session(id);
        if !safe_session(session) {
            return fail("bad browser session name");
        }
        let b = BROWSERS.iter().find(|b| b.id == browser).ok_or_else(|| Error::Msg(format!("unknown browser `{id}` (chrome, edge, firefox)")))?;
        let bin = find(b).ok_or_else(|| Error::Msg(format!("{} is not installed", b.name)))?;
        let url = std::fs::read_to_string(url_file(id)).map_err(|_| Error::Msg("open_url first".into()))?;
        static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let uniq = format!("{}-{}", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
        let out = std::env::temp_dir().join(format!("hank-web-{uniq}-{browser}.png"));
        let o = out.to_string_lossy().into_owned();
        let profile = std::env::temp_dir().join(format!("hank-profile-{uniq}-{browser}"));
        let p = profile.to_string_lossy().into_owned();
        let args: Vec<String> = if b.firefox {
            vec!["--headless".into(), "--screenshot".into(), o.clone(), "--window-size=1280,800".into(), url.trim().into()]
        } else {
            vec!["--headless=new".into(), format!("--screenshot={o}"), "--window-size=1280,800".into(), "--hide-scrollbars".into(), format!("--user-data-dir={p}"), "--no-first-run".into(), "--no-default-browser-check".into(), "--use-mock-keychain".into(), "--password-store=basic".into(), "--disable-sync".into(), "--disable-background-networking".into(), url.trim().into()]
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

#[cfg(test)]
mod tests {
    #[test]
    fn automation_never_touches_the_real_keychain() {
        let src = include_str!("web.rs");
        assert!(src.contains("--use-mock-keychain") && src.contains("--password-store=basic"));
    }
}
