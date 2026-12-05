//! Store-screenshot automation. A scenes file says which devices to capture and what to do on each
//! screen; Hank writes `<out>/[<locale>/]<key>/NN-scene.png` (the layout Monkr and Rocket's
//! pipeline read) plus `manifest.json`.
//!
//! {"locale":"en-US","targets":[{"key":"iphone-6.9","device":"sim:UDID","appearance":"light","boot":true}],
//!  (a target may also carry its own `"scenes"`, `"seed":[{domain,key,kind,value}]`, `"language":{"lang":"de","locale":"de_DE"}` and a `"guard"` object/false for
//!  the status-bar guard, on by default for simulators; a scene may carry `"settle": true` to wait for a still frame;
//!  a target may also carry `"install": "/path/App.app"`)
//!  "scenes":[{"name":"home","steps":[{"do":"open_url","url":"myapp://home"},{"do":"wait","ms":800}]}]}

use crate::flow;
use crate::guards;
use crate::ops::Hank;
use crate::util::{fail, png_dims, Result};
use serde_json::{json, Value};
use std::path::Path;
use std::thread;

pub fn slug(s: &str) -> String {
    let t: String = s.to_lowercase().chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect();
    t.split('-').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("-")
}

pub fn file_name(index: usize, scene: &str) -> String {
    format!("{:02}-{}.png", index + 1, slug(scene))
}

/// Preferences to write: an array of {domain,key,kind,value}, or a map {key: value} written to `domain`
/// (kind follows the JSON type: bool, int, float or string).
fn seed_entries(v: &Value, domain: &str) -> Vec<Value> {
    match v {
        Value::Array(a) => a.iter().map(|sd| json!({"domain": sd["domain"], "key": sd["key"], "kind": sd["kind"], "value": sd["value"].as_str().map(str::to_string).unwrap_or_else(|| sd["value"].to_string())})).collect(),
        Value::Object(m) => m
            .iter()
            .map(|(k, val)| {
                let kind = match val {
                    Value::Bool(_) => "bool",
                    Value::Number(n) if n.is_i64() || n.is_u64() => "int",
                    Value::Number(_) => "float",
                    _ => "string",
                };
                json!({"domain": domain, "key": k, "kind": kind, "value": val.as_str().map(str::to_string).unwrap_or_else(|| val.to_string())})
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn apply_seed(h: &Hank, dev: &str, seed: &Value, domain: &str) -> Result<()> {
    for e in seed_entries(seed, domain) {
        h.exec("defaults_write", &json!({"device": dev, "domain": e["domain"], "key": e["key"], "kind": e["kind"], "value": e["value"]}))?;
    }
    Ok(())
}

/// Per-locale placeholders: `"localeVars": {"default": {"bible": "ASV"}, "de-DE": {"bible": "LUT1912"}}` makes `{bible}`
/// in a scene mean the locale's value (the base set uses `default`).
fn locale_vars(t: &Value, code: Option<&str>) -> Vec<(String, String)> {
    let mut m: Vec<(String, String)> = Vec::new();
    for src in [Some("default"), code] {
        if let Some(o) = src.and_then(|k| t["localeVars"][k].as_object()) {
            for (k, v) in o {
                m.retain(|(n, _)| n != k);
                m.push((k.clone(), v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string())));
            }
        }
    }
    m
}

fn commands_allowed() -> bool {
    std::env::var("HANK_ALLOW_COMMANDS").as_deref() == Ok("1")
}

/// A command running while a frame is captured (a UI-test run that holds the screen, for example). Killed on drop.
struct Bg {
    child: std::process::Child,
}

impl Drop for Bg {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// `{"cmd": ["xcodebuild", "test-without-building", ..., "id={udid}"], "ready": "MARKER", "timeoutS": 150}`: start the
/// command and wait until its output contains MARKER (it must keep running until the frame is taken).
fn start_background(spec: &Value, udid: &str) -> std::result::Result<Bg, String> {
    let cmd: Vec<String> = spec["cmd"].as_array().map(|a| a.iter().filter_map(Value::as_str).map(|x| x.replace("{udid}", udid)).collect()).unwrap_or_default();
    if cmd.is_empty() {
        return Err("`background.cmd` is a command and its arguments".into());
    }
    let log = std::env::temp_dir().join(format!("hank-bg-{}-{}.log", std::process::id(), udid));
    let f = std::fs::File::create(&log).map_err(|e| e.to_string())?;
    let f2 = f.try_clone().map_err(|e| e.to_string())?;
    let child = std::process::Command::new(&cmd[0]).args(&cmd[1..]).stdin(std::process::Stdio::null()).stdout(f).stderr(f2).spawn().map_err(|e| format!("cannot start {}: {e}", cmd[0]))?;
    let mut bg = Bg { child };
    let ready = spec["ready"].as_str().unwrap_or("");
    let limit = std::time::Duration::from_secs(spec["timeoutS"].as_u64().unwrap_or(150));
    let t0 = std::time::Instant::now();
    loop {
        if ready.is_empty() || std::fs::read_to_string(&log).map(|t| t.contains(ready)).unwrap_or(false) {
            return Ok(bg);
        }
        if let Ok(Some(st)) = bg.child.try_wait() {
            return Err(format!("`{}` exited ({st}) before it printed `{ready}`", cmd[0]));
        }
        if t0.elapsed() > limit {
            return Err(format!("`{}` never printed `{ready}` within {}s", cmd[0], limit.as_secs()));
        }
        thread::sleep(std::time::Duration::from_secs(2));
    }
}

struct LocaleSet {
    code: Option<String>,
    args: String,
    lang: String,
    loc: String,
}

/// ASC locale -> (AppleLanguages value, AppleLocale), the mapping the shell capture library used.
pub fn locale_map(l: &str) -> (String, String) {
    let (a, b) = match l {
        "zh-Hans" => ("zh-Hans", "zh_CN".to_string()),
        "pt-BR" => ("pt-BR", "pt_BR".to_string()),
        "it" => ("it", "it_IT".to_string()),
        "ja" => ("ja", "ja_JP".to_string()),
        "ko" => ("ko", "ko_KR".to_string()),
        _ => (l.split('-').next().unwrap_or(l), l.replace('-', "_")),
    };
    (a.to_string(), b)
}

const BIG8: [&str; 8] = ["de-DE", "fr-FR", "es-ES", "it", "ja", "ko", "pt-BR", "zh-Hans"];

/// The English/base set (unless `"base": false`) plus one set per entry of `locales`
/// (`"big8"`, a list, or a space-separated string). Each locale's frames go to `<key>/<locale>/`
/// and `{locale_args}` in a scene becomes `localeArgs` (default `-AppleLanguages ({lang}) -AppleLocale {locale}`).
fn locale_sets(t: &Value) -> Vec<LocaleSet> {
    let tmpl = t["localeArgs"].as_str().unwrap_or("-AppleLanguages ({lang}) -AppleLocale {locale}");
    let mut v = Vec::new();
    if t["base"].as_bool() != Some(false) {
        let (lang, loc) = t["language"].as_object().map(|l| (l.get("lang").and_then(Value::as_str).unwrap_or("en").to_string(), l.get("locale").and_then(Value::as_str).unwrap_or("en_US").to_string())).unwrap_or(("en".into(), "en_US".into()));
        let args = t["baseArgs"].as_str().map(|b| b.replace("{lang}", &lang).replace("{locale}", &loc)).unwrap_or_default();
        v.push(LocaleSet { code: None, args, lang, loc });
    }
    let list: Vec<String> = match &t["locales"] {
        Value::String(s) if s == "big8" => BIG8.iter().map(|x| x.to_string()).collect(),
        Value::String(s) => s.split_whitespace().map(str::to_string).collect(),
        Value::Array(a) => a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect(),
        _ => Vec::new(),
    };
    for l in list {
        let (lang, loc) = locale_map(&l);
        v.push(LocaleSet { code: Some(l), args: tmpl.replace("{lang}", &lang).replace("{locale}", &loc), lang, loc });
    }
    v
}

/// `${NAME}` in a scenes file becomes the environment variable NAME (an unset one is an error),
/// so a static file can take device ids from the script that booted them.
pub fn expand_env(text: &str) -> Result<String> {
    let mut out = String::new();
    let mut rest = text;
    while let Some(i) = rest.find("${") {
        out.push_str(&rest[..i]);
        let Some(j) = rest[i..].find('}') else { return fail("unterminated ${...} in the scenes file") };
        let name = &rest[i + 2..i + j];
        if name.is_empty() || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return fail(format!("bad variable name `{name}` in ${{...}}"));
        }
        match std::env::var(name) {
            Ok(v) => out.push_str(&v),
            Err(_) => return fail(format!("the scenes file uses ${{{name}}} but it is not set")),
        }
        rest = &rest[i + j + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

fn target(h: &Hank, t: &Value, scenes: &[Value], base: &Path) -> Vec<Value> {
    // a target may carry its own `scenes` (e.g. per-locale launch arguments)
    let scenes: &[Value] = t["scenes"].as_array().map(Vec::as_slice).unwrap_or(scenes);
    let key = t["key"].as_str().unwrap_or("device").to_string();
    // a key may nest (`iphone-6.9/de-DE`) but never climb out of the output folder
    if key.is_empty() || key.starts_with('/') || key.split('/').any(|p| p.is_empty() || p == "..") {
        return vec![json!({"key": key, "scene": "(key)", "ok": false, "error": "`key` is a relative folder like iphone-6.9 or iphone-6.9/de-DE"})];
    }
    let mut dev = t["device"].as_str().unwrap_or("").to_string();
    let mut rows = Vec::new();
    let fail_row = |scene: &str, e: String| json!({"key": key, "scene": scene, "ok": false, "error": e});
    if t["boot"].as_bool() == Some(true) {
        match h.exec("boot", &json!({"device": dev})) {
            Ok(r) => dev = r.text,
            Err(e) => {
                rows.push(fail_row("(boot)", e.to_string()));
                return rows;
            }
        }
    }
    // `posture`: a two-panel simulator (iPhone Duo) is put in `cover` (folded) or `inner` (unfolded) posture first (see sim::ensure_posture);
    // targets on the same device take turns, so one simulator can serve both panels
    if let Some(want) = t["posture"].as_str() {
        if let Some(udid) = dev.strip_prefix("sim:") {
            if let Err(e) = crate::arms::sim::ensure_posture(udid, want) {
                rows.push(fail_row("(posture)", e.to_string()));
                return rows;
            }
        }
    }
    if t["prepare"].as_bool() != Some(false) {
        // Arms without store-prep (browsers, VMs) simply skip it.
        let _ = h.exec("prepare_shots", &json!({"device": dev, "appearance": t["appearance"]}));
    }
    // `uninstall`: remove an app first (a pristine container, so stale demo data cannot sidestep seeding)
    if let Some(app) = t["uninstall"].as_str() {
        let _ = h.exec("uninstall", &json!({"device": dev, "app": app}));
    }
    // `install`: a built app (.app / .apk path) put on the device before the first scene.
    if let Some(app) = t["install"].as_str() {
        if let Err(e) = h.exec("install", &json!({"device": dev, "path": app})) {
            rows.push(fail_row("(install)", e.to_string()));
            return rows;
        }
    }
    // `privacy`: {"app": "com.x", "grant": ["camera","photos"]} so no system dialog lands in a frame
    if let Some(p) = t["privacy"].as_object() {
        let app = p.get("app").and_then(Value::as_str).unwrap_or("");
        for svc in p.get("grant").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
            if let Err(e) = h.exec("privacy", &json!({"device": dev, "app": app, "service": svc})) {
                rows.push(fail_row("(privacy)", e.to_string()));
                return rows;
            }
        }
    }
    // `seed`: preferences written before the first scene: [{"domain","key","kind","value"}] or, with the target's
    // `"app": "com.x"`, a map {"key": value}
    let app = t["app"].as_str().or_else(|| t["privacy"]["app"].as_str()).unwrap_or("").to_string();
    if let Err(e) = apply_seed(h, &dev, &t["seed"], &app) {
        rows.push(fail_row("(seed)", e.to_string()));
        return rows;
    }
    if let Some(l) = t["language"].as_object() {
        let (lang, loc) = (l.get("lang").and_then(Value::as_str).unwrap_or(""), l.get("locale").and_then(Value::as_str).unwrap_or(""));
        if let Err(e) = h.exec("set_language", &json!({"device": dev, "lang": lang, "locale": loc})) {
            rows.push(fail_row("(language)", e.to_string()));
            return rows;
        }
    }
    // Guards: on by default for simulators (App Store frames), `"guard": false` turns them off.
    let guard = match &t["guard"] {
        Value::Bool(false) => None,
        Value::Object(_) => Some(guards::StatusBar::from_json(&t["guard"])),
        _ if dev.starts_with("sim:") => Some(guards::StatusBar::default()),
        _ => None,
    };
    let mut guard_note = false;
    for set in &locale_sets(t) {
    let key_l = match &set.code {
        Some(c) => format!("{key}/{c}"),
        None => key.clone(),
    };
    let out = base.join(&key_l);
    // `systemLanguage`: also switch the whole simulator (system sheets and alerts follow it, not the launch arguments);
    // `afterLanguage`: steps to run after that reboot (e.g. warm up a heavy first launch)
    if t["systemLanguage"].as_bool() == Some(true) {
        if let Err(e) = h.exec("set_language", &json!({"device": dev, "lang": set.lang, "locale": set.loc})) {
            rows.push(json!({"key": key_l, "scene": "(language)", "ok": false, "error": e.to_string()}));
            continue;
        }
        if let Some(steps) = t["afterLanguage"].as_array() {
            let _ = flow::run(h, &json!({"device": dev, "steps": steps}), &out);
        }
    }
    // `guardLocales: false` turns the status-bar guard off for the localized sets only (its clock grammar is English)
    let guard = if set.code.is_some() && t["guardLocales"].as_bool() == Some(false) { None } else { guard.clone() };
    let vars = locale_vars(t, set.code.as_deref());
    // `beforeSet`: a shell command run before each locale set (needs `hank shots --allow-commands`), with HANK_LOCALE,
    // HANK_KEY, HANK_DEVICE, HANK_UDID and HANK_VAR_<name> in its environment, e.g. to put a per-locale file in the app container
    if let Some(cmd) = t["beforeSet"].as_str() {
        if std::env::var("HANK_ALLOW_COMMANDS").as_deref() != Ok("1") {
            rows.push(json!({"key": key_l, "scene": "(beforeSet)", "ok": false, "error": "this scenes file runs a command: pass --allow-commands to hank shots"}));
            continue;
        }
        let mut c = std::process::Command::new("sh");
        c.args(["-c", cmd]).env("HANK_LOCALE", set.code.clone().unwrap_or_else(|| "base".into())).env("HANK_KEY", &key_l).env("HANK_DEVICE", &dev).env("HANK_UDID", dev.trim_start_matches("sim:"));
        for (k, v) in &vars {
            c.env(format!("HANK_VAR_{k}"), v);
        }
        match c.status() {
            Ok(st) if st.success() => {}
            other => {
                rows.push(json!({"key": key_l, "scene": "(beforeSet)", "ok": false, "error": format!("command failed: {other:?}")}));
                continue;
            }
        }
    }
    let scenes_l: Vec<Value> = scenes
        .iter()
        .map(|sc| {
            let mut text = sc.to_string().replace("{locale_args}", &set.args);
            for (k, v) in &vars {
                text = text.replace(&format!("{{{k}}}"), v);
            }
            serde_json::from_str(&text).unwrap_or_else(|_| sc.clone())
        })
        .collect();
    for (i, sc) in scenes_l.iter().enumerate() {
        let name = sc["name"].as_str().unwrap_or("scene");
        if let Some(a) = sc["appearance"].as_str() {
            let _ = h.exec("prepare_shots", &json!({"device": dev, "appearance": a}));
        }
        if let Err(e) = apply_seed(h, &dev, &sc["seed"], &app) {
            rows.push(json!({"key": key_l, "scene": name, "ok": false, "error": format!("seed: {e}")}));
            continue;
        }
        // `number` pins the file number (a target that shoots only some scenes keeps each scene's own number)
        let file = file_name(sc["number"].as_u64().map(|n| (n as usize).saturating_sub(1)).unwrap_or(i), name);
        let steps: Vec<Value> = sc["steps"].as_array().cloned().unwrap_or_default();
        let min_bytes = sc["minBytes"].as_u64().or(t["minBytes"].as_u64()).unwrap_or(0) as usize;
        let max_attempts = sc["attempts"].as_u64().or(t["attempts"].as_u64()).unwrap_or(3).max(1) as usize;
        let want_content = sc["content"].as_bool().or(t["content"].as_bool()).unwrap_or(false);
        let settle = match &sc["settle"] {
            Value::Bool(true) => Some(guards::Settle::default()),
            Value::Object(_) => Some(guards::Settle::from_json(&sc["settle"])),
            _ => None,
        };
        let grab = || h.exec("screenshot", &json!({"device": dev, "max": 0})).and_then(|r| r.png.ok_or_else(|| crate::util::Error::Msg("no image".into())));
        let mut result: std::result::Result<Vec<u8>, String> = Err("no attempt".into());
        // A leak that survives a settled retake is re-staged (steps run again, which relaunches the app).
        for attempt in 0..max_attempts {
            // `before`: a shell command run before each attempt (needs --allow-commands), e.g. to kill a cached extension process
            if let Some(cmd) = sc["before"].as_str() {
                if !commands_allowed() {
                    result = Err("this scene runs a command: pass --allow-commands to hank shots".into());
                    break;
                }
                let _ = std::process::Command::new("sh").args(["-c", cmd]).env("HANK_UDID", dev.trim_start_matches("sim:")).env("HANK_DEVICE", &dev).env("HANK_KEY", &key_l).status();
            }
            match flow::run(h, &json!({"device": dev, "steps": steps}), &out) {
                Ok(o) if o.ok => {}
                Ok(o) => {
                    result = Err(o.steps.last().and_then(|s| s["error"].as_str()).unwrap_or("failed").to_string());
                    break;
                }
                Err(e) => {
                    result = Err(e.to_string());
                    break;
                }
            }
            // `background`: a command that must be running (and have printed its marker) while the frame is taken
            let _bg = match sc["background"].as_object() {
                None => None,
                Some(_) if !commands_allowed() => {
                    result = Err("this scene runs a command: pass --allow-commands to hank shots".into());
                    break;
                }
                Some(_) => match start_background(&sc["background"], dev.trim_start_matches("sim:")) {
                    Ok(b) => Some(b),
                    Err(e) => {
                        result = Err(format!("{e} (attempt {}/{max_attempts})", attempt + 1));
                        continue;
                    }
                },
            };
            thread::sleep(std::time::Duration::from_millis(sc["settleMs"].as_u64().unwrap_or(0)));
            let frame = if sc["pickLargest"].is_object() {
                // for a UI that takes an unknown time to be fully drawn (an iMessage app expanding inside Messages): sample
                // frames across a window and keep the LARGEST, which skips early, collapsed or black frames
                let window = sc["pickLargest"]["windowS"].as_u64().unwrap_or(16);
                let every = sc["pickLargest"]["intervalS"].as_u64().unwrap_or(2).max(1);
                let mut best: Vec<u8> = Vec::new();
                let mut t = 0;
                while t < window {
                    if let Ok(f) = grab() {
                        if f.len() > best.len() {
                            best = f;
                        }
                    }
                    thread::sleep(std::time::Duration::from_secs(every));
                    t += every;
                }
                if best.len() > 40_000 { Ok(best) } else { Err(crate::util::Error::Msg("no frame was drawn during the window".into())) }
            } else {
                match &settle {
                    Some(o) => guards::settle(grab, o),
                    None => grab(),
                }
            };
            let mut png = match frame {
                Ok(p) => p,
                Err(e) => {
                    result = Err(e.to_string());
                    continue;
                }
            };
            // `minBytes`: a busy store frame under this size is blank or half drawn; retake once after a longer settle
            if png.len() < min_bytes {
                thread::sleep(std::time::Duration::from_secs(6));
                if let Ok(p) = grab() {
                    png = p;
                }
                if png.len() < min_bytes {
                    result = Err(format!("frame looks blank ({} bytes, expected at least {min_bytes}) (attempt {}/{max_attempts})", png.len(), attempt + 1));
                    continue;
                }
            }
            if want_content && !guards::content_ok(&png).unwrap_or(true) {
                result = Err(format!("frame is blank or a splash (no luminance variation) (attempt {}/{max_attempts})", attempt + 1));
                continue;
            }
            if let Some(sb) = &guard {
                if sb.island {
                    // a live system activity draws the Dynamic Island as a solid black pill: wait it out
                    let mut n = 0;
                    while guards::island_visible(&png).unwrap_or(false) && n < 8 {
                        thread::sleep(std::time::Duration::from_secs(4));
                        if let Ok(p) = grab() {
                            png = p;
                        }
                        n += 1;
                    }
                    if guards::island_visible(&png).unwrap_or(false) {
                        result = Err(format!("Dynamic Island never cleared (attempt {}/{max_attempts})", attempt + 1));
                        continue;
                    }
                }
                let check = |p: &[u8]| if sb.watch_face { guards::verify_watch_app(p) } else { guards::verify_statusbar(p, sb) };
                let mut verdict = check(&png);
                if matches!(&verdict, Err(crate::util::Error::Msg(_))) {
                    // transient states (an activity pill's counter, a not-yet-propagated override) clear in seconds
                    thread::sleep(std::time::Duration::from_secs(4));
                    if let Ok(p) = grab() {
                        png = p;
                        verdict = check(&png);
                    }
                }
                match verdict {
                    Ok(()) => {}
                    Err(crate::util::Error::Unsupported(why)) => {
                        if !guard_note {
                            eprintln!("hank shots: status-bar guard skipped: {why}");
                            guard_note = true;
                        }
                    }
                    Err(e) => {
                        result = Err(format!("{e} (attempt {}/{max_attempts})", attempt + 1));
                        continue;
                    }
                }
            }
            // `region`: {"ref": "ref.png", "box": [x0,y0,x1,y1], "maxChanged": 0.0001} the box must match a verified-clean crop
            if let Some(r) = sc["region"].as_object() {
                let b: Vec<u32> = r.get("box").and_then(Value::as_array).map(|a| a.iter().filter_map(|v| v.as_u64().map(|x| x as u32)).collect()).unwrap_or_default();
                let reference = r.get("ref").and_then(Value::as_str).and_then(|p| std::fs::read(p).ok());
                if let (4, Some(reference)) = (b.len(), reference) {
                    let max = r.get("maxChanged").and_then(Value::as_f64).unwrap_or(0.0001);
                    match guards::region_changed(&png, &reference, [b[0], b[1], b[2], b[3]]) {
                        Ok(share) if share <= max => {}
                        Ok(share) => {
                            result = Err(format!("region differs from the reference ({:.3}% changed) (attempt {}/{max_attempts})", share * 100.0, attempt + 1));
                            continue;
                        }
                        Err(e) => {
                            result = Err(format!("region check: {e}"));
                            continue;
                        }
                    }
                } else {
                    result = Err("`region` needs `ref` (a readable PNG) and `box` [x0,y0,x1,y1]".into());
                    break;
                }
            }
            // `burst`: take N more frames and keep the one most like the others (drops a transient spark or flash)
            let burst = sc["burst"].as_u64().unwrap_or(0) as usize;
            if burst > 0 {
                let mut frames: Vec<Vec<u8>> = Vec::new();
                for _ in 0..burst {
                    thread::sleep(std::time::Duration::from_millis(800));
                    if let Ok(f) = grab() {
                        if (!want_content || guards::content_ok(&f).unwrap_or(true)) && !guard.as_ref().map(|g| g.island && guards::island_visible(&f).unwrap_or(false)).unwrap_or(false) {
                            frames.push(f);
                        }
                    }
                }
                frames.push(png.clone());
                if let Ok(i) = guards::medoid(&frames) {
                    png = frames.swap_remove(i);
                }
            }
            result = Ok(png);
            break;
        }
        match result {
            Ok(png) => {
                let _ = std::fs::create_dir_all(&out);
                let _ = std::fs::write(out.join(&file), &png);
                let (w, hh) = png_dims(&png).unwrap_or((0, 0));
                rows.push(json!({"key": key_l, "scene": name, "ok": true, "file": format!("{key_l}/{file}"), "width": w, "height": hh}));
            }
            Err(e) => rows.push(json!({"key": key_l, "scene": name, "ok": false, "error": e})),
        }
    }
    }
    // put the simulator's language back after localized sets
    if t["systemLanguage"].as_bool() == Some(true) && t["locales"].as_str().map(|s| !s.is_empty()).unwrap_or(t["locales"].is_array()) {
        let (lang, loc) = t["language"].as_object().map(|l| (l.get("lang").and_then(Value::as_str).unwrap_or("en").to_string(), l.get("locale").and_then(Value::as_str).unwrap_or("en_US").to_string())).unwrap_or(("en".into(), "en_US".into()));
        let _ = h.exec("set_language", &json!({"device": dev, "lang": lang, "locale": loc}));
    }
    rows
}

pub fn run(h: &Hank, spec: &Value, out: &Path) -> Result<(bool, Value)> {
    let targets = spec["targets"].as_array().ok_or_else(|| crate::util::Error::Msg("scenes file needs `targets`".into()))?;
    let scenes = spec["scenes"].as_array().cloned().unwrap_or_default();
    if targets.is_empty() || scenes.is_empty() {
        return fail("scenes file needs at least one target and one scene");
    }
    let base = match spec["locale"].as_str() {
        Some(l) if slug(l) == l.to_lowercase().replace('_', "-") || l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') => out.join(l),
        Some(_) => return fail("`locale` is letters, digits and dashes (en-US)"),
        None => out.to_path_buf(),
    };
    std::fs::create_dir_all(&base)?;
    // Targets on the same device take turns (a language change reboots it); different devices run in parallel.
    let mut groups: Vec<(String, Vec<&Value>)> = Vec::new();
    for t in targets {
        let d = t["device"].as_str().unwrap_or("").to_string();
        if d.is_empty() {
            continue; // `"device": "${X}"` with X empty: the caller left this target out
        }
        match groups.iter_mut().find(|(g, _)| *g == d) {
            Some((_, v)) => v.push(t),
            None => groups.push((d, vec![t])),
        }
    }
    let rows: Vec<Value> = thread::scope(|s| {
        let hs: Vec<_> = groups.iter().map(|(_, ts)| s.spawn(|| ts.iter().flat_map(|t| target(h, t, &scenes, &base)).collect::<Vec<Value>>())).collect();
        hs.into_iter().flat_map(|j| j.join().unwrap_or_default()).collect()
    });
    let ok = rows.iter().all(|r| r["ok"] == true);
    let manifest = json!({"generated_by": "hank", "version": env!("CARGO_PKG_VERSION"), "locale": spec["locale"], "ok": ok, "shots": rows});
    std::fs::write(base.join("manifest.json"), serde_json::to_string_pretty(&manifest)?)?;
    Ok((ok, manifest))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn names_are_ordered_and_safe() {
        assert_eq!(file_name(0, "Home Screen!"), "01-home-screen.png");
        assert_eq!(file_name(11, "../etc"), "12-etc.png");
    }
    #[test]
    fn needs_targets_and_scenes() {
        let h = Hank::new();
        assert!(run(&h, &json!({}), &std::env::temp_dir()).is_err());
        assert!(run(&h, &json!({"targets":[{}],"scenes":[]}), &std::env::temp_dir()).is_err());
    }
    #[test]
    fn locale_sets_expand_base_plus_locales() {
        let t = json!({"locales": "de-DE ja"});
        let v = locale_sets(&t);
        assert_eq!(v.len(), 3);
        assert!(v[0].code.is_none() && v[0].args.is_empty());
        assert_eq!(v[1].args, "-AppleLanguages (de) -AppleLocale de_DE");
        assert_eq!(v[2].args, "-AppleLanguages (ja) -AppleLocale ja_JP");
        assert_eq!(locale_sets(&json!({"locales":"big8","base":false})).len(), 8);
        assert_eq!(locale_map("zh-Hans"), ("zh-Hans".to_string(), "zh_CN".to_string()));
        assert_eq!(locale_map("pt-BR").1, "pt_BR");
    }
    #[test]
    fn seed_maps_infer_kinds() {
        let v = seed_entries(&json!({"a": true, "b": 3, "c": 1.5, "d": "x"}), "com.x");
        let kinds: Vec<(&str, &str)> = v.iter().map(|e| (e["key"].as_str().unwrap(), e["kind"].as_str().unwrap())).collect();
        assert_eq!(kinds, vec![("a", "bool"), ("b", "int"), ("c", "float"), ("d", "string")]);
        assert_eq!(v[0]["domain"], "com.x");
        assert_eq!(v[0]["value"], "true");
        assert!(seed_entries(&json!(null), "x").is_empty());
    }
    #[test]
    fn locale_vars_layer_default_then_locale() {
        let t = json!({"localeVars": {"default": {"bible": "ASV", "x": "1"}, "de-DE": {"bible": "LUT1912"}}});
        let base = locale_vars(&t, None);
        assert!(base.contains(&("bible".into(), "ASV".into())));
        let de = locale_vars(&t, Some("de-DE"));
        assert!(de.contains(&("bible".into(), "LUT1912".into())) && de.contains(&("x".into(), "1".into())));
        assert!(!de.contains(&("bible".into(), "ASV".into())));
    }
    #[test]
    fn base_args_follow_the_template() {
        let v = locale_sets(&json!({"baseArgs": "-AppleLanguages ({lang}) -AppleLocale {locale}"}));
        assert_eq!(v[0].args, "-AppleLanguages (en) -AppleLocale en_US");
    }
    #[test]
    fn env_expansion_fills_and_refuses() {
        std::env::set_var("HANK_TEST_DEV", "sim:ABC");
        assert_eq!(expand_env(r#"{"device":"${HANK_TEST_DEV}"}"#).unwrap(), r#"{"device":"sim:ABC"}"#);
        assert!(expand_env("${HANK_TEST_NOT_SET_XYZ}").is_err());
        assert!(expand_env("${bad name}").is_err());
        assert_eq!(expand_env("plain $x").unwrap(), "plain $x");
    }
    #[test]
    fn keys_may_nest_but_not_climb() {
        let h = Hank::new();
        let out = std::env::temp_dir().join(format!("hank-shots-key-{}", std::process::id()));
        for bad in ["../x", "/abs", "a//b", ""] {
            let spec = json!({"targets":[{"key":bad,"device":"web:nonexistent","prepare":false}],"scenes":[{"name":"a","steps":[]}]});
            let (ok, m) = run(&h, &spec, &out).unwrap();
            assert!(!ok);
            assert_eq!(m["shots"][0]["scene"], "(key)", "{bad}");
        }
    }
    #[test]
    fn failing_scene_is_reported_not_hidden() {
        let h = Hank::new();
        let out = std::env::temp_dir().join(format!("hank-shots-test-{}", std::process::id()));
        let spec = json!({"targets":[{"key":"k","device":"web:nonexistent","prepare":false}],"scenes":[{"name":"a","steps":[]}]});
        let (ok, m) = run(&h, &spec, &out).unwrap();
        assert!(!ok);
        assert_eq!(m["shots"][0]["ok"], false);
        assert!(out.join("manifest.json").is_file());
    }
}
