//! Remote command lane: sync a project to a node, run a command there, bring results back.
//!
//! This is real remote code execution as the node's user, so it is OFF unless the node was started
//! with `--allow-exec`, and a node that allows it should run in a container (docker/Dockerfile.node)
//! with limited CPU, memory and writable paths. Within that: every project has one private
//! workspace, jobs get a scrubbed environment and a time limit, output is capped, and collected
//! files can only come from inside the workspace.

use crate::bundle::{self, clean_rel, Entry, Limits};
use crate::cluster::{self, NodeCfg};
use crate::http;
use crate::ops::Hank;
use crate::sys::{detach, kill_group};
use crate::util::{fail, home, Error, Result};
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const MAX_OUTPUT: usize = 8 << 20;
pub const MAX_SYNC_BODY: usize = 512 << 20;

pub fn valid_project(p: &str) -> bool {
    !p.is_empty() && p.len() <= 64 && p != "." && p != ".." && p.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn workspaces() -> PathBuf {
    home().join(".hank/workspaces")
}
fn job_home() -> PathBuf {
    home().join(".hank/jobhome")
}
fn lock_class(project: &str) -> String {
    format!("ws-{}", project.chars().map(|c| if c.is_ascii_alphanumeric() { c } else { '-' }).collect::<String>())
}

// ------------------------------------------------------------------ server side

/// Decide which files the node needs, and forget files the client has since deleted.
pub fn plan(req: &Value) -> Result<Value> {
    let project = req["project"].as_str().unwrap_or("");
    if !valid_project(project) {
        return fail("bad project name");
    }
    let entries: Vec<Entry> = req["entries"].as_array().ok_or_else(|| Error::Msg("entries missing".into()))?.iter().filter_map(Entry::from_json).collect();
    let ws = workspaces().join(project);
    fs::create_dir_all(&ws)?;
    let mut need = Vec::new();
    for e in &entries {
        let Some(rel) = clean_rel(&e.path) else { return fail(format!("unsafe path {:?}", e.path)) };
        let have = fs::symlink_metadata(ws.join(&rel)).ok().filter(|m| m.is_file()).map(|m| (m.len(), m.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(-1)));
        if have != Some((e.size, e.mtime_ms)) {
            need.push(rel);
        }
    }
    // delete only what an earlier sync put here and the client no longer has: job output (target/,
    // build/ ...) was never in the manifest and stays as a build cache
    let man_path = ws.join(".hank-manifest.json");
    let prev: Vec<String> = fs::read_to_string(&man_path).ok().and_then(|t| serde_json::from_str::<Vec<String>>(&t).ok()).unwrap_or_default();
    let now: std::collections::HashSet<&str> = entries.iter().map(|e| e.path.as_str()).collect();
    let mut deleted = 0;
    for old in prev.iter().filter(|p| !now.contains(p.as_str())) {
        if let Some(rel) = clean_rel(old) {
            if fs::symlink_metadata(ws.join(&rel)).map(|m| m.is_file()).unwrap_or(false) && fs::remove_file(ws.join(&rel)).is_ok() {
                deleted += 1;
            }
        }
    }
    fs::write(&man_path, serde_json::to_string(&entries.iter().map(|e| e.path.clone()).collect::<Vec<_>>())?)?;
    Ok(json!({"ok": true, "need": need, "deleted": deleted}))
}

pub fn put(project: &str, body: &[u8]) -> Result<Value> {
    if !valid_project(project) {
        return fail("bad project name");
    }
    let ws = workspaces().join(project);
    fs::create_dir_all(&ws)?;
    let n = bundle::read_bundle(body, &ws, &Limits::project())?;
    Ok(json!({"ok": true, "files": n}))
}

fn pump(mut r: impl Read + Send + 'static, sink: Arc<Mutex<(Vec<u8>, bool)>>) {
    thread::spawn(move || {
        let mut buf = [0u8; 16 * 1024];
        while let Ok(n) = r.read(&mut buf) {
            if n == 0 {
                break;
            }
            let mut g = sink.lock().unwrap();
            let room = MAX_OUTPUT.saturating_sub(g.0.len());
            g.0.extend_from_slice(&buf[..n.min(room)]);
            if n > room {
                g.1 = true;
            }
        }
    });
}

fn collect(ws: &Path, wanted: &[String], run_dir: &Path) -> Vec<Value> {
    let mut out = Vec::new();
    let mut count = 0;
    let mut total = 0u64;
    for rel in wanted.iter().take(64) {
        let Some(rel) = clean_rel(rel) else { continue };
        let mut stack = vec![(ws.join(&rel), rel.clone(), 0)];
        while let Some((p, r, depth)) = stack.pop() {
            let Ok(md) = fs::symlink_metadata(&p) else { continue };
            if md.is_dir() && depth < 12 {
                if let Ok(rd) = fs::read_dir(&p) {
                    for e in rd.flatten() {
                        stack.push((e.path(), format!("{r}/{}", e.file_name().to_string_lossy()), depth + 1));
                    }
                }
            } else if md.is_file() && md.len() <= 50 << 20 && count < 200 && total + md.len() <= 200 << 20 {
                let flat: String = r.replace('/', "__");
                let name = if flat.len() > 120 { flat[flat.len() - 120..].to_string() } else { flat };
                if fs::create_dir_all(run_dir).is_ok() && fs::copy(&p, run_dir.join(&name)).is_ok() {
                    count += 1;
                    total += md.len();
                    out.push(json!({"name": name, "rel": r}));
                }
            }
        }
    }
    out
}

/// Run a job. Never panics on bad input; problems come back as {"ok":false,"error":...}.
pub fn exec(h: &Hank, req: &Value, run_dir: &Path) -> Value {
    let err = |m: String| json!({"ok": false, "error": m});
    let project = req["project"].as_str().unwrap_or("");
    if !valid_project(project) {
        return err("bad project name".into());
    }
    let argv: Vec<String> = req["argv"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect()).unwrap_or_default();
    if argv.is_empty() || argv.len() > 256 || argv.iter().any(|a| a.contains('\0') || a.len() > 65_536) {
        return err("argv must be 1 to 256 strings".into());
    }
    let ws = workspaces().join(project);
    if !ws.is_dir() {
        return err("no workspace: sync the project first".into());
    }
    let cwd = match req["cwd"].as_str().filter(|c| !c.is_empty()) {
        Some(c) => match clean_rel(c) {
            Some(c) => ws.join(c),
            None => return err("cwd must stay inside the workspace".into()),
        },
        None => ws.clone(),
    };
    if !cwd.is_dir() {
        return err("cwd does not exist in the workspace".into());
    }
    let timeout = Duration::from_secs(req["timeout_s"].as_u64().unwrap_or(1800).clamp(1, 6 * 3600));
    // one job per workspace at a time (build caches live there), and one heavy lane per node
    let _ws_lock = match h.sched.acquire(&lock_class(project), "exec", Duration::ZERO, false) {
        Ok(l) => l,
        Err(e) => return err(e.to_string()),
    };
    let class = req["needs"].as_str().filter(|c| crate::sched::require_class(c).is_ok()).unwrap_or("build");
    let _slot = match h.sched.acquire(class, &format!("exec {project}"), Duration::ZERO, class == "build") {
        Ok(l) => l,
        Err(e) => return err(e.to_string()),
    };
    let _ = fs::create_dir_all(job_home());
    let mut cmd = Command::new(&argv[0]);
    cmd.args(&argv[1..]).current_dir(&cwd).env_clear().stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    for k in ["PATH", "LANG", "TMPDIR", "SYSTEMROOT", "TEMP", "RUSTUP_HOME", "CARGO_HOME"] {
        if let Some(v) = std::env::var_os(k) {
            cmd.env(k, v);
        }
    }
    cmd.env("HOME", job_home()).env("CI", "1").env("HANK_REMOTE", "1");
    for (k, v) in req["env"].as_object().into_iter().flatten() {
        if k.is_empty() || k.len() > 128 || !k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return err(format!("bad environment variable name {k:?}"));
        }
        if let Some(v) = v.as_str() {
            cmd.env(k, v);
        }
    }
    detach(&mut cmd);
    let started = Instant::now();
    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return err(format!("cannot start `{}`: {e}", argv[0])),
    };
    let sink = Arc::new(Mutex::new((Vec::new(), false)));
    pump(child.stdout.take().unwrap(), sink.clone());
    pump(child.stderr.take().unwrap(), sink.clone());
    let pid = child.id() as i32;
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st.code().unwrap_or(-1),
            Ok(None) if started.elapsed() > timeout => {
                timed_out = true;
                kill_group(pid);
                let _ = child.kill();
                let _ = child.wait();
                break 124;
            }
            Ok(None) => thread::sleep(Duration::from_millis(30)),
            Err(e) => return err(e.to_string()),
        }
    };
    thread::sleep(Duration::from_millis(100)); // let the readers drain
    let (bytes, truncated) = sink.lock().unwrap().clone();
    let files = collect(&ws, &req["collect"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_string)).collect::<Vec<_>>()).unwrap_or_default(), run_dir);
    json!({"ok": status == 0 && !timed_out, "exit": status, "timed_out": timed_out, "ms": started.elapsed().as_millis() as u64, "output": String::from_utf8_lossy(&bytes), "truncated": truncated, "files": files})
}

// ------------------------------------------------------------------ client

pub struct ExecSpec {
    pub project: String,
    pub root: PathBuf,
    pub argv: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: String,
    pub timeout_s: u64,
    pub collect: Vec<String>,
    pub needs: String,
    pub excludes: Vec<String>,
    pub include: Vec<String>,
    pub max_file_kb: u64,
}

pub struct ExecResult {
    pub ok: bool,
    pub exit: i64,
    pub timed_out: bool,
    pub ms: u64,
    pub output: String,
    pub node: String,
    pub files: Vec<String>,
    pub synced: usize,
}

fn post(n: &NodeCfg, path: &str, body: &[u8], timeout: Duration) -> Result<Value> {
    let (c, b) = http::request("POST", &n.url, path, &n.token, Some(body), timeout)?;
    match c {
        200 => serde_json::from_slice(&b).map_err(|_| Error::Msg("node sent a malformed reply".into())),
        401 => fail(format!("node `{}` rejected the token", n.name)),
        403 => fail(format!("node `{}` does not allow remote execution (start it with --allow-exec)", n.name)),
        other => fail(format!("node `{}`: HTTP {other} {}", n.name, String::from_utf8_lossy(&b).chars().take(200).collect::<String>())),
    }
}

/// Sync the project and run the command on `n`. Result files are written under `out`.
pub fn run_on(n: &NodeCfg, spec: &ExecSpec, out: &Path) -> Result<ExecResult> {
    let entries = bundle::scan(&spec.root, &bundle::ScanOpts { skip_over: Some(spec.max_file_kb * 1024), include: spec.include.clone(), excludes: spec.excludes.clone() }, &Limits::project())?;
    let plan = post(n, "/v1/sync/plan", json!({"project": spec.project, "entries": entries.iter().map(Entry::to_json).collect::<Vec<_>>()}).to_string().as_bytes(), Duration::from_secs(120))?;
    if plan["ok"] != true {
        return fail(plan["error"].as_str().unwrap_or("sync plan failed").to_string());
    }
    let need: std::collections::HashSet<&str> = plan["need"].as_array().into_iter().flatten().filter_map(|v| v.as_str()).collect();
    let send: Vec<Entry> = entries.iter().filter(|e| need.contains(e.path.as_str())).cloned().collect();
    if !send.is_empty() {
        let body = bundle::write_bundle(&spec.root, &send)?;
        let r = post(n, &format!("/v1/sync/put?project={}", spec.project), &body, Duration::from_secs(1800))?;
        if r["ok"] != true {
            return fail(r["error"].as_str().unwrap_or("sync failed").to_string());
        }
    }
    let req = json!({"project": spec.project, "argv": spec.argv, "env": spec.env.iter().cloned().collect::<std::collections::BTreeMap<_, _>>(), "cwd": spec.cwd, "timeout_s": spec.timeout_s, "collect": spec.collect, "needs": spec.needs});
    let r = post(n, "/v1/exec", req.to_string().as_bytes(), Duration::from_secs(spec.timeout_s + 600))?;
    if r["ok"].is_null() || (r["exit"].is_null() && r["ok"] == false) {
        let msg = r["error"].as_str().unwrap_or("exec failed").to_string();
        return Err(if msg.starts_with("busy:") { Error::Busy(msg.trim_start_matches("busy: ").into()) } else { Error::Msg(msg) });
    }
    let mut files = Vec::new();
    let run = r["run"].as_str().unwrap_or("").to_string();
    for f in r["files"].as_array().into_iter().flatten() {
        let (name, rel) = (f["name"].as_str().unwrap_or(""), f["rel"].as_str().unwrap_or(""));
        let Some(rel) = clean_rel(rel) else { continue }; // never write a path the node chose
        if !cluster::safe_part(name) || !cluster::safe_part(&run) {
            continue;
        }
        let (code, bytes) = http::request("GET", &n.url, &format!("/v1/run/{run}/{name}"), &n.token, None, Duration::from_secs(300))?;
        if code == 200 {
            let dest = out.join(&rel);
            if let Some(p) = dest.parent() {
                fs::create_dir_all(p)?;
            }
            fs::write(dest, bytes)?;
            files.push(rel);
        }
    }
    Ok(ExecResult { ok: r["ok"] == true, exit: r["exit"].as_i64().unwrap_or(-1), timed_out: r["timed_out"] == true, ms: r["ms"].as_u64().unwrap_or(0), output: r["output"].as_str().unwrap_or("").to_string(), node: n.name.clone(), files, synced: send.len() })
}

/// Pick a matching node (queueing for capacity) and run there.
pub fn run_somewhere(nodes: &[NodeCfg], spec: &ExecSpec, want: &cluster::Want, out: &Path, wait: Duration) -> Result<ExecResult> {
    let deadline = Instant::now() + wait;
    loop {
        let (node, _) = cluster::pick_want(nodes, want, deadline.saturating_duration_since(Instant::now()))?;
        match run_on(&node, spec, out) {
            Err(Error::Busy(_)) if Instant::now() < deadline => thread::sleep(Duration::from_secs(5)),
            other => return other,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_names_are_plain() {
        assert!(valid_project("Blip") && valid_project("a.b-c_d"));
        for bad in ["", ".", "..", "a/b", "a b", "a;b", &"x".repeat(65)] {
            assert!(!valid_project(bad), "{bad:?}");
        }
    }
    #[test]
    fn lock_class_names_are_valid_classes() {
        assert!(crate::sched::require_class(&lock_class("my.proj_1")).is_ok());
    }
}
