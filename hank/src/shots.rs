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
        v.push(LocaleSet { code: None, args: String::new(), lang, loc });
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
    // `seed`: preferences written before the first scene, e.g. [{"domain":"com.x","key":"music","kind":"bool","value":"false"}]
    for sd in t["seed"].as_array().into_iter().flatten() {
        let a = json!({"device": dev, "domain": sd["domain"], "key": sd["key"], "kind": sd["kind"], "value": sd["value"].as_str().map(str::to_string).unwrap_or_else(|| sd["value"].to_string())});
        if let Err(e) = h.exec("defaults_write", &a) {
            rows.push(fail_row("(seed)", e.to_string()));
            return rows;
        }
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
    // `systemLanguage`: also switch the whole simulator (system sheets and alerts follow it, not the launch arguments)
    if t["systemLanguage"].as_bool() == Some(true) {
        if let Err(e) = h.exec("set_language", &json!({"device": dev, "lang": set.lang, "locale": set.loc})) {
            rows.push(json!({"key": key_l, "scene": "(language)", "ok": false, "error": e.to_string()}));
            continue;
        }
    }
    let scenes_l: Vec<Value> = scenes.iter().map(|sc| serde_json::from_str(&sc.to_string().replace("{locale_args}", &set.args)).unwrap_or_else(|_| sc.clone())).collect();
    for (i, sc) in scenes_l.iter().enumerate() {
        let name = sc["name"].as_str().unwrap_or("scene");
        if let Some(a) = sc["appearance"].as_str() {
            let _ = h.exec("prepare_shots", &json!({"device": dev, "appearance": a}));
        }
        let file = file_name(i, name);
        let steps: Vec<Value> = sc["steps"].as_array().cloned().unwrap_or_default();
        let settle = match &sc["settle"] {
            Value::Bool(true) => Some(guards::Settle::default()),
            Value::Object(_) => Some(guards::Settle::from_json(&sc["settle"])),
            _ => None,
        };
        let grab = || h.exec("screenshot", &json!({"device": dev, "max": 0})).and_then(|r| r.png.ok_or_else(|| crate::util::Error::Msg("no image".into())));
        let mut result: std::result::Result<Vec<u8>, String> = Err("no attempt".into());
        // A leak that survives a settled retake is re-staged (steps run again, which relaunches the app).
        for attempt in 0..3 {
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
            let frame = match &settle {
                Some(o) => guards::settle(grab, o),
                None => {
                    thread::sleep(std::time::Duration::from_millis(sc["settleMs"].as_u64().unwrap_or(0)));
                    grab()
                }
            };
            let mut png = match frame {
                Ok(p) => p,
                Err(e) => {
                    result = Err(e.to_string());
                    continue;
                }
            };
            if let Some(sb) = &guard {
                let mut verdict = guards::verify_statusbar(&png, sb);
                if matches!(&verdict, Err(crate::util::Error::Msg(_))) {
                    // transient states (an activity pill's counter, a not-yet-propagated override) clear in seconds
                    thread::sleep(std::time::Duration::from_secs(4));
                    if let Ok(p) = grab() {
                        png = p;
                        verdict = guards::verify_statusbar(&png, sb);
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
                        result = Err(format!("{e} (attempt {}/3)", attempt + 1));
                        continue;
                    }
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
