//! QEMU Machine Protocol client: screen capture, keyboard, pointer and snapshots for ANY guest
//! OS (Linux, Windows, BSD), because it drives the virtual hardware rather than the guest.

use crate::util::{fail, Result};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::thread;
use std::time::Duration;

/// Hold and gap time per key in ms. 35 is reliable on a loaded host; lower it (HANK_KEY_MS) for speed.
fn key_ms() -> u64 {
    std::env::var("HANK_KEY_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(35)
}

pub struct Qmp {
    r: BufReader<Box<dyn Read + Send>>,
    w: Box<dyn Write + Send>,
}

impl Qmp {
    /// `spec` is `unix:/path/to/qmp.sock` or `tcp:127.0.0.1:PORT` (what Hank recorded at boot).
    pub fn connect(spec: &str) -> Result<Qmp> {
        let bad = |e: std::io::Error| crate::util::Error::Msg(format!("QMP {spec}: {e} (is the VM running?)"));
        let (r, w): (Box<dyn Read + Send>, Box<dyn Write + Send>) = if let Some(addr) = spec.strip_prefix("tcp:") {
            let s = TcpStream::connect(addr).map_err(bad)?;
            s.set_read_timeout(Some(Duration::from_secs(60)))?;
            (Box::new(s.try_clone()?), Box::new(s))
        } else if let Some(path) = spec.strip_prefix("unix:") {
            #[cfg(unix)]
            {
                let s = std::os::unix::net::UnixStream::connect(Path::new(path)).map_err(bad)?;
                s.set_read_timeout(Some(Duration::from_secs(60)))?;
                (Box::new(s.try_clone()?), Box::new(s))
            }
            #[cfg(not(unix))]
            {
                let _ = path;
                return fail("unix sockets are not available on this host");
            }
        } else {
            return fail(format!("bad QMP address `{spec}`"));
        };
        let mut q = Qmp { r: BufReader::new(r), w };
        let mut greeting = String::new();
        q.r.read_line(&mut greeting)?;
        q.cmd("qmp_capabilities", json!({}))?;
        Ok(q)
    }

    pub fn cmd(&mut self, name: &str, args: Value) -> Result<Value> {
        writeln!(self.w, "{}", json!({"execute": name, "arguments": args}))?;
        loop {
            let mut line = String::new();
            if self.r.read_line(&mut line)? == 0 {
                return fail("QMP connection closed");
            }
            let v: Value = serde_json::from_str(&line)?;
            if v.get("return").is_some() {
                return Ok(v["return"].clone());
            }
            if v.get("error").is_some() {
                return fail(format!("QMP {name}: {}", v["error"]["desc"].as_str().unwrap_or("error")));
            }
            // asynchronous events are skipped
        }
    }

    /// Human monitor command (savevm, loadvm, info ...).
    pub fn hmp(&mut self, line: &str) -> Result<String> {
        let out = self.cmd("human-monitor-command", json!({"command-line": line}))?;
        Ok(out.as_str().unwrap_or("").to_string())
    }

    pub fn screendump_png(&mut self, tmp: &Path) -> Result<Vec<u8>> {
        self.cmd("screendump", json!({"filename": tmp.to_string_lossy(), "format": "png"}))?;
        let bytes = std::fs::read(tmp).map_err(|e| crate::util::Error::Msg(format!("screendump unreadable: {e}")))?;
        let _ = std::fs::remove_file(tmp);
        Ok(bytes)
    }

    fn send(&mut self, events: Vec<Value>) -> Result<()> {
        self.cmd("input-send-event", json!({"events": events})).map(|_| ())
    }

    /// Press keys together (a chord), then release in reverse.
    pub fn chord(&mut self, qcodes: &[&str]) -> Result<()> {
        let ev = |down: bool, k: &str| json!({"type":"key","data":{"down":down,"key":{"type":"qcode","data":k}}});
        self.send(qcodes.iter().map(|k| ev(true, k)).collect())?;
        // A guest's USB keyboard polls on a timer: releases sent in the same instant as the presses
        // can coalesce into one report and leave a modifier looking stuck (typed "Hank" as "HANK").
        thread::sleep(Duration::from_millis(key_ms()));
        self.send(qcodes.iter().rev().map(|k| ev(false, k)).collect())
    }

    pub fn type_text(&mut self, text: &str) -> Result<()> {
        for c in text.chars() {
            let Some(keys) = char_keys(c) else { return fail(format!("cannot type {c:?} (US layout ASCII only)")) };
            self.chord(&keys)?;
            thread::sleep(Duration::from_millis(key_ms()));
        }
        Ok(())
    }

    fn abs(x: i64, y: i64, w: i64, h: i64) -> Vec<Value> {
        let sc = |v: i64, max: i64| (v.clamp(0, max.max(1) - 1) * 32767 / (max.max(2) - 1)).min(32767);
        vec![json!({"type":"abs","data":{"axis":"x","value":sc(x, w)}}), json!({"type":"abs","data":{"axis":"y","value":sc(y, h)}})]
    }

    pub fn tap(&mut self, x: i64, y: i64, w: i64, h: i64) -> Result<()> {
        self.send(Self::abs(x, y, w, h))?;
        thread::sleep(Duration::from_millis(30));
        self.send(vec![json!({"type":"btn","data":{"down":true,"button":"left"}})])?;
        thread::sleep(Duration::from_millis(60));
        self.send(vec![json!({"type":"btn","data":{"down":false,"button":"left"}})])
    }

    #[allow(clippy::too_many_arguments)]
    pub fn swipe(&mut self, x1: i64, y1: i64, x2: i64, y2: i64, ms: i64, w: i64, h: i64) -> Result<()> {
        self.send(Self::abs(x1, y1, w, h))?;
        self.send(vec![json!({"type":"btn","data":{"down":true,"button":"left"}})])?;
        let steps = 12;
        for i in 1..=steps {
            thread::sleep(Duration::from_millis((ms.max(1) as u64) / steps as u64));
            self.send(Self::abs(x1 + (x2 - x1) * i / steps, y1 + (y2 - y1) * i / steps, w, h))?;
        }
        self.send(vec![json!({"type":"btn","data":{"down":false,"button":"left"}})])
    }
}

/// US-layout ASCII → qcode chord.
pub fn char_keys(c: char) -> Option<Vec<&'static str>> {
    const LETTERS: [&str; 26] = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m", "n", "o", "p", "q", "r", "s", "t", "u", "v", "w", "x", "y", "z"];
    const DIGITS: [&str; 10] = ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"];
    const SHIFTED: &str = ")!@#$%^&*(";
    Some(match c {
        'a'..='z' => vec![LETTERS[(c as u8 - b'a') as usize]],
        'A'..='Z' => vec!["shift", LETTERS[(c as u8 - b'A') as usize]],
        '0'..='9' => vec![DIGITS[(c as u8 - b'0') as usize]],
        ' ' => vec!["spc"],
        '\n' => vec!["ret"],
        '\t' => vec!["tab"],
        '-' => vec!["minus"],
        '_' => vec!["shift", "minus"],
        '=' => vec!["equal"],
        '+' => vec!["shift", "equal"],
        '[' => vec!["bracket_left"],
        '{' => vec!["shift", "bracket_left"],
        ']' => vec!["bracket_right"],
        '}' => vec!["shift", "bracket_right"],
        '\\' => vec!["backslash"],
        '|' => vec!["shift", "backslash"],
        ';' => vec!["semicolon"],
        ':' => vec!["shift", "semicolon"],
        '\'' => vec!["apostrophe"],
        '"' => vec!["shift", "apostrophe"],
        ',' => vec!["comma"],
        '<' => vec!["shift", "comma"],
        '.' => vec!["dot"],
        '>' => vec!["shift", "dot"],
        '/' => vec!["slash"],
        '?' => vec!["shift", "slash"],
        '`' => vec!["grave_accent"],
        '~' => vec!["shift", "grave_accent"],
        _ => {
            let i = SHIFTED.find(c)?;
            vec!["shift", DIGITS[i]]
        }
    })
}

/// "ctrl+alt+delete", "enter", "f5", "a" → qcodes.
pub fn parse_chord(spec: &str) -> Result<Vec<String>> {
    let mut out = Vec::new();
    for part in spec.split('+') {
        let p = part.trim().to_lowercase();
        let q: String = match p.as_str() {
            "enter" | "return" => "ret".into(),
            "esc" | "escape" => "esc".into(),
            "space" => "spc".into(),
            "backspace" => "backspace".into(),
            "delete" | "del" => "delete".into(),
            "tab" | "up" | "down" | "left" | "right" | "home" | "end" | "shift" | "alt" | "insert" => p.clone(),
            "ctrl" | "control" => "ctrl".into(),
            "cmd" | "meta" | "win" | "super" => "meta_l".into(),
            "pageup" => "pgup".into(),
            "pagedown" => "pgdn".into(),
            f if f.starts_with('f') && f[1..].parse::<u8>().map(|n| (1..=12).contains(&n)).unwrap_or(false) => f.to_string(),
            one if one.chars().count() == 1 => match char_keys(one.chars().next().unwrap()) {
                Some(k) if k.len() == 1 => k[0].to_string(),
                _ => return fail(format!("unknown key `{part}`")),
            },
            _ => return fail(format!("unknown key `{part}`")),
        };
        out.push(q);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn typing_map() {
        assert_eq!(char_keys('a'), Some(vec!["a"]));
        assert_eq!(char_keys('A'), Some(vec!["shift", "a"]));
        assert_eq!(char_keys('!'), Some(vec!["shift", "1"]));
        assert_eq!(char_keys('é'), None);
    }
    #[test]
    fn chords() {
        assert_eq!(parse_chord("ctrl+alt+delete").unwrap(), vec!["ctrl", "alt", "delete"]);
        assert_eq!(parse_chord("Enter").unwrap(), vec!["ret"]);
        assert_eq!(parse_chord("f5").unwrap(), vec!["f5"]);
        assert!(parse_chord("banana").is_err());
    }
    #[test]
    fn pointer_scaling_is_in_range() {
        let v = Qmp::abs(1279, 799, 1280, 800);
        assert_eq!(v[0]["data"]["value"], 32767);
        assert_eq!(v[1]["data"]["value"], 32767);
        assert_eq!(Qmp::abs(0, 0, 1280, 800)[0]["data"]["value"], 0);
    }
}
