//! One dispatcher for every front end (CLI, MCP, flows). A verb takes a JSON object and returns
//! text and/or a PNG, so the three front ends can never drift apart.

use crate::arm::Arm;
use crate::arms;
use crate::sched::Sched;
use crate::util::{downscale_png, fail, Error, Result};
use serde_json::{json, Value};
use std::time::Duration;

pub struct Reply {
    pub text: String,
    pub png: Option<Vec<u8>>,
}
impl Reply {
    fn text(s: impl Into<String>) -> Self {
        Reply { text: s.into(), png: None }
    }
    fn ok() -> Self {
        Reply::text("ok")
    }
}

/// name, description, args as (name, json type, required)
pub struct Verb {
    pub name: &'static str,
    pub desc: &'static str,
    pub args: &'static [(&'static str, &'static str, bool)],
}

const DEV: (&str, &str, bool) = ("device", "string", true);

pub const VERBS: &[Verb] = &[
    Verb { name: "devices", desc: "List every device, emulator, simulator and browser Hank can drive, as `arm:id`.", args: &[] },
    Verb { name: "status", desc: "Show host load, lease capacity and who holds each slot.", args: &[] },
    Verb { name: "doctor", desc: "Read-only: which platforms are installed and ready on this host. (Installing is `hank setup`, run by a human.)", args: &[] },
    Verb { name: "boot", desc: "Boot a device (admission-controlled: capacity, one boot at a time, host load). Returns the id to use afterwards.", args: &[DEV] },
    Verb { name: "shutdown", desc: "Shut a device down and free its slot.", args: &[DEV] },
    Verb { name: "screenshot", desc: "Capture the screen as a PNG, downscaled so it costs fewer tokens (max = longest edge, default 1024, 0 = full size).", args: &[DEV, ("max", "integer", false)] },
    Verb { name: "tree", desc: "Accessibility tree as compact text: one line per useful element with the point to tap. Prefer this over guessing coordinates from a screenshot.", args: &[DEV] },
    Verb { name: "tap", desc: "Tap at x,y in device pixels.", args: &[DEV, ("x", "integer", true), ("y", "integer", true)] },
    Verb { name: "swipe", desc: "Swipe from x1,y1 to x2,y2 over ms milliseconds.", args: &[DEV, ("x1", "integer", true), ("y1", "integer", true), ("x2", "integer", true), ("y2", "integer", true), ("ms", "integer", false)] },
    Verb { name: "type", desc: "Type text into the focused field.", args: &[DEV, ("text", "string", true)] },
    Verb { name: "key", desc: "Press a key (home, back, enter, ...).", args: &[DEV, ("key", "string", true)] },
    Verb { name: "install", desc: "Install an app (.app/.apk/...) from a local path.", args: &[DEV, ("path", "string", true)] },
    Verb { name: "launch", desc: "Launch an app by bundle id or package name.", args: &[DEV, ("app", "string", true)] },
    Verb { name: "terminate", desc: "Stop an app by bundle id or package name.", args: &[DEV, ("app", "string", true)] },
    Verb { name: "open_url", desc: "Open a URL (deep link or web page).", args: &[DEV, ("url", "string", true)] },
    Verb { name: "logs", desc: "Recent device logs (last N lines, default 200).", args: &[DEV, ("lines", "integer", false)] },
    Verb { name: "uninstall", desc: "Remove an app (a pristine container for the next install).", args: &[DEV, ("app", "string", true)] },
    Verb { name: "privacy", desc: "Grant or revoke a permission for an app on a simulator (service=camera|microphone|photos|location|..., action=grant|revoke, default grant).", args: &[DEV, ("app", "string", true), ("service", "string", true), ("action", "string", false)] },
    Verb { name: "defaults_write", desc: "Write a preference on a simulator (domain=<bundle id>, key, value, kind=bool|int|float|string) to stage deterministic app state.", args: &[DEV, ("domain", "string", true), ("key", "string", true), ("value", "string", true), ("kind", "string", false)] },
    Verb { name: "set_language", desc: "Set a simulator's system language and locale (lang=de, locale=de_DE); reboots it and restores the status bar and appearance.", args: &[DEV, ("lang", "string", true), ("locale", "string", true)] },
    Verb { name: "vm_create", desc: "Define a guest VM: os=linux|windows|macos, optional image, cpus, mem_mb, width, height, ephemeral=true|false (default true: boots a throwaway overlay), desktop=xfce (Linux: installs a desktop on first boot so screenshots show a real GUI; implies a persistent disk).", args: &[("name", "string", true), ("os", "string", true), ("image", "string", false), ("cpus", "integer", false), ("mem_mb", "integer", false), ("width", "integer", false), ("height", "integer", false), ("ephemeral", "string", false), ("desktop", "string", false), ("disk_gb", "integer", false), ("node", "string", false)] },
    Verb { name: "exec", desc: "Run a shell command inside a guest VM and return its output.", args: &[DEV, ("command", "string", true)] },
    Verb { name: "push", desc: "Copy a host file or folder into a guest VM.", args: &[DEV, ("from", "string", true), ("to", "string", true)] },
    Verb { name: "pull", desc: "Copy a file or folder out of a guest VM to the host.", args: &[DEV, ("from", "string", true), ("to", "string", true)] },
    Verb { name: "snapshot", desc: "Save the running guest's full state (memory + disk) under a tag.", args: &[DEV, ("tag", "string", true)] },
    Verb { name: "restore", desc: "Return a running guest to a saved tag.", args: &[DEV, ("tag", "string", true)] },
    Verb { name: "prepare_shots", desc: "Prepare for store screenshots: clean 9:41 status bar, full battery, optional appearance light|dark.", args: &[DEV, ("appearance", "string", false)] },
];

pub struct Hank {
    pub arms: Vec<Box<dyn Arm>>,
    pub sched: Sched,
    pub cluster: Vec<crate::cluster::NodeCfg>,
}

impl Hank {
    pub fn new() -> Self {
        Hank { arms: arms::all(), sched: Sched::load(), cluster: crate::cluster::load_nodes() }
    }

    /// This machine only. A node serves this so one node can never proxy to another.
    pub fn local() -> Self {
        Hank { arms: arms::all(), sched: Sched::load(), cluster: Vec::new() }
    }

    fn resolve(&self, addr: &str) -> Result<(&dyn Arm, String)> {
        let (arm, id) = addr.split_once(':').ok_or_else(|| Error::Msg(format!("device must look like `arm:id`, got `{addr}` (run `devices`)")))?;
        let a = self.arms.iter().find(|a| a.name() == arm).ok_or_else(|| Error::Msg(format!("unknown arm `{arm}`")))?;
        Ok((a.as_ref(), id.to_string()))
    }

    /// `node/arm:id` addresses a device on another machine.
    fn split_node<'a>(&self, dev: &'a str) -> Option<(&'a str, &'a str)> {
        let (slash, colon) = (dev.find('/')?, dev.find(':').unwrap_or(usize::MAX));
        (slash < colon).then(|| (&dev[..slash], &dev[slash + 1..]))
    }

    fn node(&self, name: &str) -> Result<&crate::cluster::NodeCfg> {
        self.cluster.iter().find(|n| n.name == name).ok_or_else(|| Error::Msg(format!("no node `{name}` in ~/.hank/cluster.json (hank cluster status)")))
    }

    fn forward(&self, node: &str, verb: &str, a: &Value) -> Result<Reply> {
        let n = self.node(node)?;
        let mut r = crate::cluster::call_verb(n, verb, a)?;
        if verb == "boot" || verb == "vm_create" {
            r.text = format!("{node}/{}", r.text); // keep addressing the same machine afterwards
        }
        Ok(r)
    }

    pub fn exec(&self, verb: &str, a: &Value) -> Result<Reply> {
        if let Some(node) = a["node"].as_str().filter(|_| verb == "vm_create") {
            let mut args = a.clone();
            args.as_object_mut().map(|m| m.remove("node"));
            return self.forward(node, verb, &args);
        }
        if let Some((node, rest)) = a["device"].as_str().and_then(|d| self.split_node(d)) {
            let mut args = a.clone();
            args["device"] = Value::from(rest);
            return self.forward(node, verb, &args);
        }
        let s = |k: &str| -> Result<String> { a[k].as_str().map(str::to_string).ok_or_else(|| Error::Msg(format!("`{verb}` needs `{k}`"))) };
        let n = |k: &str| -> Result<i64> { a[k].as_i64().ok_or_else(|| Error::Msg(format!("`{verb}` needs integer `{k}`"))) };
        match verb {
            "devices" => {
                let mut lines = Vec::new();
                for arm in &self.arms {
                    match arm.devices() {
                        Ok(ds) => {
                            for d in ds {
                                lines.push(format!("{}:{}  {}  {}  {} {}", arm.name(), d.id, if d.booted { "booted" } else { "off" }, d.name, d.platform, d.os).trim_end().to_string());
                            }
                        }
                        Err(e) => lines.push(format!("# {} arm unavailable: {e}", arm.name())),
                    }
                }
                Ok(Reply::text(lines.join("\n")))
            }
            "status" => {
                let mut t = self.sched.status();
                for arm in &self.arms {
                    t.push_str(&format!("arm {}: {}\n", arm.name(), arm.available().unwrap_or_else(|e| format!("unavailable ({e})"))));
                }
                Ok(Reply::text(t))
            }
            "doctor" => Ok(Reply::text(crate::setup::doctor(false))),
            "boot" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                let class = arm.class();
                // Wait for capacity instead of failing: other sessions' devices come and go.
                let wait = Duration::from_secs(std::env::var("HANK_BOOT_WAIT").ok().and_then(|v| v.parse().ok()).unwrap_or(600));
                let t0 = std::time::Instant::now();
                loop {
                    let used = arm.occupied()?;
                    if used < self.sched.cap(class) || self.is_running(arm, &id) {
                        break;
                    }
                    if t0.elapsed() >= wait {
                        return Err(Error::Busy(format!("{used} `{class}` device(s) already booted, capacity {} after waiting {}s (shut one down or raise it in ~/.hank/config.json)", self.sched.cap(class), wait.as_secs())));
                    }
                    std::thread::sleep(Duration::from_secs(2));
                }
                let _lease = self.sched.acquire("boot", &format!("boot {}:{id}", arm.name()), Duration::from_secs(600), true)?;
                let new = arm.boot(&id)?;
                Ok(Reply::text(format!("{}:{new}", arm.name())))
            }
            "shutdown" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.shutdown(&id)?;
                Ok(Reply::ok())
            }
            "screenshot" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                let png = arm.screenshot(&id)?;
                let max = a["max"].as_u64().unwrap_or(1024) as u32;
                Ok(Reply { text: String::new(), png: Some(downscale_png(png, max)) })
            }
            "tree" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                Ok(Reply::text(arm.tree(&id)?))
            }
            "tap" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.tap(&id, n("x")?, n("y")?).map(|_| Reply::ok())
            }
            "swipe" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.swipe(&id, n("x1")?, n("y1")?, n("x2")?, n("y2")?, a["ms"].as_i64().unwrap_or(300)).map(|_| Reply::ok())
            }
            "type" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.text(&id, &s("text")?).map(|_| Reply::ok())
            }
            "key" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.key(&id, &s("key")?).map(|_| Reply::ok())
            }
            "install" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.install(&id, &s("path")?).map(|_| Reply::ok())
            }
            "launch" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.launch(&id, &s("app")?).map(|_| Reply::ok())
            }
            "terminate" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.terminate(&id, &s("app")?).map(|_| Reply::ok())
            }
            "open_url" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.open_url(&id, &s("url")?).map(|_| Reply::ok())
            }
            "logs" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                Ok(Reply::text(arm.logs(&id, a["lines"].as_u64().unwrap_or(200) as usize)?))
            }
            "vm_create" => {
                let arm = self.arms.iter().find(|a| a.name() == "vm").ok_or_else(|| Error::Msg("no vm arm".into()))?;
                Ok(Reply::text(arm.create(a)?))
            }
            "exec" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                Ok(Reply::text(arm.exec(&id, &s("command")?)?))
            }
            "push" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.push(&id, &s("from")?, &s("to")?).map(|_| Reply::ok())
            }
            "pull" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.pull(&id, &s("from")?, &s("to")?).map(|_| Reply::ok())
            }
            "snapshot" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.snapshot(&id, &s("tag")?).map(|_| Reply::ok())
            }
            "restore" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.restore(&id, &s("tag")?).map(|_| Reply::ok())
            }
            "uninstall" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.uninstall(&id, &s("app")?).map(|_| Reply::ok())
            }
            "privacy" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.privacy(&id, &s("app")?, &s("service")?, a["action"].as_str() != Some("revoke")).map(|_| Reply::ok())
            }
            "defaults_write" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.defaults_write(&id, &s("domain")?, &s("key")?, a["kind"].as_str().unwrap_or("string"), &s("value")?).map(|_| Reply::ok())
            }
            "set_language" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.set_language(&id, &s("lang")?, &s("locale")?).map(|_| Reply::ok())
            }
            "prepare_shots" => {
                let (arm, id) = self.resolve(&s("device")?)?;
                arm.prepare_shots(&id, a["appearance"].as_str()).map(|_| Reply::ok())
            }
            other => fail(format!("unknown verb `{other}`")),
        }
    }

    fn is_running(&self, arm: &dyn Arm, id: &str) -> bool {
        arm.devices().map(|ds| ds.iter().any(|d| d.id == id && d.booted)).unwrap_or(false)
    }
}

impl Default for Hank {
    fn default() -> Self {
        Self::new()
    }
}

pub fn verb_schema(v: &Verb) -> Value {
    let mut props = serde_json::Map::new();
    let mut req = Vec::new();
    for (name, ty, required) in v.args {
        let desc = if *name == "device" { "Target as `arm:id` from `devices`, e.g. android:emulator-5554 or sim:<UDID>" } else { "" };
        props.insert((*name).into(), json!({"type": ty, "description": desc}));
        if *required {
            req.push(*name);
        }
    }
    json!({"type":"object","properties":props,"required":req})
}
