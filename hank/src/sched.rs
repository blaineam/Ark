//! Admission control. Leases are lock files under ~/.hank/leases/<class>/slot-N, so they serialise
//! work across processes AND across separate agent sessions (a per-session temp-dir lock cannot).
//! A holder that died leaves a stale file; the next caller sees its pid is gone and takes over.

use crate::util::{fail, home, Error, Result};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::thread;
use std::time::{Duration, Instant};

pub struct Sched {
    pub dir: PathBuf,
    pub capacity: HashMap<String, usize>,
    pub max_load: f64,
}

pub struct Lease {
    path: PathBuf,
}
impl Drop for Lease {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

pub fn default_capacity() -> HashMap<String, usize> {
    [("sim", 2), ("emu", 1), ("web", 4), ("vm", 1), ("boot", 1), ("build", 1)].into_iter().map(|(k, v)| (k.to_string(), v)).collect()
}

use crate::sys::pid_alive as alive;
pub use crate::sys::load1;

impl Sched {
    pub fn with_dir(dir: PathBuf) -> Self {
        let cores = thread::available_parallelism().map(|n| n.get()).unwrap_or(4) as f64;
        let max_load = std::env::var("HANK_MAX_LOAD").ok().and_then(|v| v.parse().ok()).unwrap_or(cores * 1.5);
        Sched { dir, capacity: default_capacity(), max_load }
    }

    /// ~/.hank/config.json: {"capacity":{"sim":2,"emu":1}, "max_load": 12}
    pub fn load() -> Self {
        let root = home().join(".hank");
        let mut s = Sched::with_dir(root.join("leases"));
        if let Ok(text) = fs::read_to_string(root.join("config.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(m) = v["capacity"].as_object() {
                    for (k, n) in m {
                        if let Some(n) = n.as_u64() {
                            s.capacity.insert(k.clone(), n as usize);
                        }
                    }
                }
                if let Some(l) = v["max_load"].as_f64() {
                    s.max_load = l;
                }
            }
        }
        // HANK_CAP_SIM=4 etc. win over the file, for one run.
        for k in s.capacity.keys().cloned().collect::<Vec<_>>() {
            if let Some(n) = std::env::var(format!("HANK_CAP_{}", k.to_uppercase())).ok().and_then(|v| v.parse::<usize>().ok()) {
                s.capacity.insert(k, n);
            }
        }
        s
    }

    pub fn cap(&self, class: &str) -> usize {
        self.capacity.get(class).copied().unwrap_or(1).max(1)
    }

    fn try_slots(&self, class: &str, owner: &str) -> Result<Option<Lease>> {
        let cdir = self.dir.join(class);
        fs::create_dir_all(&cdir)?;
        for n in 0..self.cap(class) {
            let path = cdir.join(format!("slot-{n}"));
            match fs::OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(mut f) => {
                    writeln!(f, "{}\n{}", std::process::id(), owner)?;
                    return Ok(Some(Lease { path }));
                }
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    let pid = fs::read_to_string(&path).ok().and_then(|t| t.lines().next().and_then(|l| l.trim().parse::<i32>().ok()));
                    // An empty file is a holder mid-write; only a dead pid is stale.
                    if let Some(p) = pid {
                        if !alive(p) {
                            let _ = fs::remove_file(&path);
                            return self.try_slots(class, owner);
                        }
                    }
                }
                Err(e) => return Err(e.into()),
            }
        }
        Ok(None)
    }

    /// Take a slot of `class`, waiting up to `wait`. With `gate_load`, also hold until the host's
    /// 1-minute load average is under `max_load` (the 2026-10 "load 900" guard).
    pub fn acquire(&self, class: &str, owner: &str, wait: Duration, gate_load: bool) -> Result<Lease> {
        let start = Instant::now();
        loop {
            let hot = gate_load && load1() > self.max_load;
            if !hot {
                if let Some(l) = self.try_slots(class, owner)? {
                    return Ok(l);
                }
            }
            if start.elapsed() >= wait {
                let why = if hot { format!("host load {:.1} is over the {:.1} cap", load1(), self.max_load) } else { format!("all {} `{class}` slot(s) in use: {}", self.cap(class), self.holders_of(class)) };
                return Err(Error::Busy(why));
            }
            thread::sleep(Duration::from_millis(250));
        }
    }

    /// Live slot holders of a class.
    pub fn used(&self, class: &str) -> usize {
        let Ok(rd) = fs::read_dir(self.dir.join(class)) else { return 0 };
        rd.flatten().filter(|e| fs::read_to_string(e.path()).ok().and_then(|t| t.lines().next().and_then(|l| l.trim().parse::<i32>().ok())).map(alive).unwrap_or(false)).count()
    }

    pub fn holders_of(&self, class: &str) -> String {
        let mut v = Vec::new();
        if let Ok(rd) = fs::read_dir(self.dir.join(class)) {
            for e in rd.flatten() {
                if let Ok(t) = fs::read_to_string(e.path()) {
                    let mut l = t.lines();
                    v.push(format!("pid {} ({})", l.next().unwrap_or("?"), l.next().unwrap_or("?")));
                }
            }
        }
        if v.is_empty() { "none".into() } else { v.join(", ") }
    }

    pub fn status(&self) -> String {
        let mut s = format!("load {:.2} (cap {:.1})\n", load1(), self.max_load);
        let mut classes: Vec<_> = self.capacity.keys().cloned().collect();
        classes.sort();
        for c in classes {
            s.push_str(&format!("  {c}: cap {} held by {}\n", self.cap(&c), self.holders_of(&c)));
        }
        s
    }
}

pub fn require_class(class: &str) -> Result<()> {
    if class.is_empty() || !class.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return fail("class names are letters, digits and dashes");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("hank-sched-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        d
    }
    #[test]
    fn capacity_is_enforced_and_released() {
        let mut s = Sched::with_dir(tmp("cap"));
        s.capacity.insert("x".into(), 2);
        let a = s.acquire("x", "a", Duration::ZERO, false).unwrap();
        let _b = s.acquire("x", "b", Duration::ZERO, false).unwrap();
        assert!(matches!(s.acquire("x", "c", Duration::ZERO, false), Err(Error::Busy(_))));
        drop(a);
        assert!(s.acquire("x", "c", Duration::ZERO, false).is_ok());
    }
    #[test]
    fn dead_holder_is_taken_over() {
        let s = Sched::with_dir(tmp("stale"));
        let d = s.dir.join("y");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("slot-0"), "999999\nghost\n").unwrap();
        assert!(s.acquire("y", "me", Duration::ZERO, false).is_ok());
    }
    #[test]
    fn load_gate_blocks() {
        let mut s = Sched::with_dir(tmp("load"));
        s.max_load = -1.0;
        assert!(matches!(s.acquire("z", "me", Duration::ZERO, true), Err(Error::Busy(_))));
    }
}
