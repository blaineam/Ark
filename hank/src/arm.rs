//! The Arm trait: one verb set for every kind of target. An arm that cannot do a verb says so
//! plainly (Unsupported) rather than pretending.

use crate::util::{Error, Result};

#[derive(Clone, Debug)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub booted: bool,
    pub platform: String,
    pub os: String,
}

fn no<T>(arm: &str, verb: &str, hint: &str) -> Result<T> {
    Err(Error::Unsupported(format!("{arm} arm has no `{verb}`{}", if hint.is_empty() { String::new() } else { format!(" ({hint})") })))
}

pub trait Arm: Send + Sync {
    fn name(&self) -> &'static str;
    /// Scheduler class this arm's booted devices count against.
    fn class(&self) -> &'static str;
    /// Ok(detail) if the toolchain is present.
    fn available(&self) -> Result<String>;
    fn devices(&self) -> Result<Vec<Device>>;
    /// Booted devices that count against capacity (physical devices do not).
    fn occupied(&self) -> Result<usize> {
        Ok(self.devices()?.iter().filter(|d| d.booted).count())
    }
    /// Boot and return the id to use from now on.
    fn boot(&self, id: &str) -> Result<String>;
    fn shutdown(&self, id: &str) -> Result<()>;
    fn screenshot(&self, id: &str) -> Result<Vec<u8>>;
    fn tap(&self, _id: &str, _x: i64, _y: i64) -> Result<()> {
        no(self.name(), "tap", "")
    }
    fn swipe(&self, _id: &str, _x1: i64, _y1: i64, _x2: i64, _y2: i64, _ms: i64) -> Result<()> {
        no(self.name(), "swipe", "")
    }
    fn text(&self, _id: &str, _s: &str) -> Result<()> {
        no(self.name(), "type", "")
    }
    fn key(&self, _id: &str, _k: &str) -> Result<()> {
        no(self.name(), "key", "")
    }
    fn tree(&self, _id: &str) -> Result<String> {
        no(self.name(), "tree", "")
    }
    fn install(&self, _id: &str, _path: &str) -> Result<()> {
        no(self.name(), "install", "")
    }
    fn uninstall(&self, _id: &str, _app: &str) -> Result<()> {
        no(self.name(), "uninstall", "")
    }
    /// Grant or revoke a privacy permission for an app (simulators): camera, microphone, photos, ...
    fn privacy(&self, _id: &str, _app: &str, _service: &str, _grant: bool) -> Result<()> {
        no(self.name(), "privacy", "")
    }
    fn launch(&self, _id: &str, _app: &str) -> Result<()> {
        no(self.name(), "launch", "")
    }
    fn terminate(&self, _id: &str, _app: &str) -> Result<()> {
        no(self.name(), "terminate", "")
    }
    fn open_url(&self, _id: &str, _url: &str) -> Result<()> {
        no(self.name(), "open_url", "")
    }
    fn logs(&self, _id: &str, _lines: usize) -> Result<String> {
        no(self.name(), "logs", "")
    }
    /// Run a command inside a guest (VMs).
    fn exec(&self, _id: &str, _cmd: &str) -> Result<String> {
        no(self.name(), "exec", "")
    }
    fn push(&self, _id: &str, _from: &str, _to: &str) -> Result<()> {
        no(self.name(), "push", "")
    }
    fn pull(&self, _id: &str, _from: &str, _to: &str) -> Result<()> {
        no(self.name(), "pull", "")
    }
    fn snapshot(&self, _id: &str, _tag: &str) -> Result<()> {
        no(self.name(), "snapshot", "")
    }
    fn restore(&self, _id: &str, _tag: &str) -> Result<()> {
        no(self.name(), "restore", "")
    }
    /// Define a new guest from a JSON spec; returns its id.
    fn create(&self, _spec: &serde_json::Value) -> Result<String> {
        no(self.name(), "vm_create", "")
    }
    /// Store-screenshot prep: clean status bar, optional light/dark appearance.
    /// Write a preference for a domain (simulators): `kind` is bool, int, float or string.
    fn defaults_write(&self, _id: &str, _domain: &str, _key: &str, _kind: &str, _value: &str) -> Result<()> {
        no(self.name(), "defaults_write", "")
    }
    /// Set the system language and locale (simulators). Reboots the device.
    fn set_language(&self, _id: &str, _lang: &str, _locale: &str) -> Result<()> {
        no(self.name(), "set_language", "")
    }
    fn prepare_shots(&self, _id: &str, _appearance: Option<&str>) -> Result<()> {
        no(self.name(), "prepare_shots", "")
    }
}
