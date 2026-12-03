//! A flow is a JSON file of steps, so Soren (or CI) can replay an agent's session with no LLM:
//! {"name":"login","device":"android:emulator-5554","steps":[{"do":"launch","app":"com.x"},
//!  {"do":"expect_text","text":"Welcome","timeoutMs":5000},{"do":"screenshot","save":"home.png"}]}
//! Besides every verb, a step can be `wait` {ms}, `expect_text` {text,timeoutMs} or `expect_no_text`.

use crate::ops::Hank;
use crate::util::{fail, Error, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

pub struct Outcome {
    pub ok: bool,
    pub steps: Vec<Value>,
}

pub fn parse(text: &str) -> Result<Value> {
    let v: Value = serde_json::from_str(text)?;
    if !v["steps"].is_array() {
        return fail("a flow needs a `steps` array");
    }
    Ok(v)
}

fn poll_text(h: &Hank, device: &str, text: &str, present: bool, timeout: Duration) -> Result<()> {
    let start = Instant::now();
    loop {
        let tree = h.exec("tree", &json!({"device": device}))?.text;
        if tree.contains(text) == present {
            return Ok(());
        }
        if start.elapsed() >= timeout {
            return fail(format!("`{text}` {} after {}ms\n{tree}", if present { "never appeared" } else { "never went away" }, timeout.as_millis()));
        }
        thread::sleep(Duration::from_millis(400));
    }
}

/// A flow gets its own browser session so flows running at the same time never share page state.
fn isolate(dev: &str, tag: &str) -> String {
    if dev.starts_with("web:") && !dev.contains('@') { format!("{dev}@{tag}") } else { dev.to_string() }
}

pub fn run(h: &Hank, flow: &Value, out_dir: &Path) -> Result<Outcome> {
    std::fs::create_dir_all(out_dir)?;
    static SEQ: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
    let tag = format!("f{}-{}", std::process::id(), SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed));
    let default_dev = isolate(flow["device"].as_str().unwrap_or(""), &tag);
    let mut results = Vec::new();
    let mut ok = true;
    for (i, step) in flow["steps"].as_array().unwrap().iter().enumerate() {
        let verb = step["do"].as_str().unwrap_or("").to_string();
        let mut args = step.clone();
        if args["device"].is_null() && !default_dev.is_empty() {
            args["device"] = json!(default_dev);
        } else if let Some(d) = args["device"].as_str() {
            args["device"] = json!(isolate(d, &tag));
        }
        let device = args["device"].as_str().unwrap_or("").to_string();
        let t0 = Instant::now();
        let r: Result<String> = (|| match verb.as_str() {
            "wait" => {
                thread::sleep(Duration::from_millis(args["ms"].as_u64().unwrap_or(500)));
                Ok("ok".into())
            }
            "expect_text" | "expect_no_text" => {
                let text = args["text"].as_str().ok_or_else(|| Error::Msg("needs `text`".into()))?;
                poll_text(h, &device, text, verb == "expect_text", Duration::from_millis(args["timeoutMs"].as_u64().unwrap_or(5000)))?;
                Ok("ok".into())
            }
            "screenshot" => {
                let rep = h.exec("screenshot", &args)?;
                let name = args["save"].as_str().map(str::to_string).unwrap_or_else(|| format!("step-{i:03}.png"));
                if name.contains('/') || name.contains("..") {
                    return fail("`save` is a plain file name");
                }
                let path: PathBuf = out_dir.join(name);
                std::fs::write(&path, rep.png.unwrap_or_default())?;
                Ok(path.to_string_lossy().into_owned())
            }
            _ => h.exec(&verb, &args).map(|r| r.text),
        })();
        let ms = t0.elapsed().as_millis() as u64;
        match r {
            Ok(t) => results.push(json!({"step": i, "do": verb, "ok": true, "ms": ms, "detail": t})),
            Err(e) => {
                ok = false;
                results.push(json!({"step": i, "do": verb, "ok": false, "ms": ms, "error": e.to_string()}));
                break; // later steps depend on this one
            }
        }
    }
    Ok(Outcome { ok, steps: results })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn web_devices_get_a_private_session() {
        assert_eq!(isolate("web:chrome", "t1"), "web:chrome@t1");
        assert_eq!(isolate("web:chrome@mine", "t1"), "web:chrome@mine");
        assert_eq!(isolate("sim:ABC", "t1"), "sim:ABC");
    }
    #[test]
    fn needs_steps() {
        assert!(parse("{}").is_err());
        assert!(parse(r#"{"steps":[]}"#).is_ok());
    }
    #[test]
    fn unknown_verb_fails_and_stops() {
        let h = Hank::new();
        let f = parse(r#"{"steps":[{"do":"nope"},{"do":"wait","ms":1}]}"#).unwrap();
        let o = run(&h, &f, &std::env::temp_dir().join("hank-flow-test")).unwrap();
        assert!(!o.ok);
        assert_eq!(o.steps.len(), 1);
    }
}
