//! Multi-machine Hank. Every machine runs `hank node`; a client (CLI, MCP, Soren, CI) lists the
//! nodes in ~/.hank/cluster.json and either addresses one device (`mac-mini/sim:<UDID>`, routed by
//! `Hank::exec`) or hands a whole flow to whichever node has room (`hank cluster run`, `batch`).
//!
//! Security model: a node runs Hank verbs for whoever holds its bearer token, so it listens on
//! loopback unless told otherwise and should only ever be exposed on a private network (Tailscale or
//! WireGuard). There is no TLS here; the network is the encryption. The token file is private (0600).

use crate::flow;
use crate::http::{self, ct_eq};
use crate::ops::{Hank, Reply, VERBS};
use crate::sched::load1;
use crate::util::{base64, base64_decode, fail, home, Error, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime};

#[derive(Clone, Debug)]
pub struct NodeCfg {
    pub name: String,
    pub url: String,
    pub token: String,
}

pub fn cluster_file() -> PathBuf {
    home().join(".hank/cluster.json")
}
pub fn token_file() -> PathBuf {
    home().join(".hank/node-token")
}

pub fn load_nodes() -> Vec<NodeCfg> {
    let Ok(text) = fs::read_to_string(cluster_file()) else { return vec![] };
    let Ok(v) = serde_json::from_str::<Value>(&text) else { return vec![] };
    v["nodes"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|n| Some(NodeCfg { name: n["name"].as_str()?.to_string(), url: n["url"].as_str()?.to_string(), token: n["token"].as_str()?.to_string() }))
        .filter(|n| valid_node_name(&n.name))
        .collect()
}

pub fn valid_node_name(n: &str) -> bool {
    !n.is_empty() && n.len() <= 40 && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

/// Write a secret file that is never readable by anyone else, not even briefly (mode set at creation).
fn private_write(path: &Path, text: &str) -> Result<()> {
    use std::io::Write;
    if let Some(p) = path.parent() {
        fs::create_dir_all(p)?;
    }
    let mut o = fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(path)?;
    #[cfg(unix)]
    fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(0o600))?; // also fixes a pre-existing loose file
    f.write_all(text.as_bytes())?;
    Ok(())
}

fn random_hex(bytes: usize) -> Result<String> {
    #[cfg(unix)]
    {
        use std::io::Read;
        let mut b = vec![0u8; bytes];
        fs::File::open("/dev/urandom")?.read_exact(&mut b)?;
        Ok(b.iter().map(|x| format!("{x:02x}")).collect())
    }
    #[cfg(not(unix))]
    {
        let mut s = String::new();
        while s.len() < bytes * 2 {
            let o = crate::util::run_ok("powershell", &["-NoProfile", "-Command", "[guid]::NewGuid().ToString('N')"], Duration::from_secs(20))?;
            s.push_str(o.trim());
        }
        s.truncate(bytes * 2);
        Ok(s)
    }
}

/// The node's token, created on first use.
pub fn ensure_token() -> Result<String> {
    if let Ok(t) = fs::read_to_string(token_file()) {
        if t.trim().len() >= 32 {
            return Ok(t.trim().to_string());
        }
    }
    let t = random_hex(32)?;
    private_write(&token_file(), &t)?;
    Ok(t)
}

// ---------------------------------------------------------------- node

struct Node {
    h: Hank,
    token: String,
    name: String,
    labels: BTreeMap<String, String>,
    info_cache: Mutex<Option<(Instant, Value)>>,
    active: AtomicUsize,
    allow_exec: bool,
    tools: Vec<String>,
}

fn runs_dir() -> PathBuf {
    home().join(".hank/node-runs")
}

pub fn safe_part(s: &str) -> bool {
    !s.is_empty() && s.len() < 128 && !s.contains("..") && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
}

fn prune_runs() {
    if let Ok(rd) = fs::read_dir(runs_dir()) {
        for e in rd.flatten() {
            let old = e.metadata().and_then(|m| m.modified()).ok().and_then(|t| SystemTime::now().duration_since(t).ok()).map(|d| d > Duration::from_secs(24 * 3600)).unwrap_or(false);
            if old {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
}

fn arm_for_class(class: &str) -> &'static str {
    match class {
        "sim" => "sim",
        "emu" => "android",
        "web" => "web",
        "vm" => "vm",
        _ => "",
    }
}

fn build_info(n: &Node) -> Value {
    let mut capacity = serde_json::Map::new();
    let mut free = serde_json::Map::new();
    let mut classes: Vec<_> = n.h.sched.capacity.keys().cloned().collect();
    classes.sort();
    for c in &classes {
        let cap = n.h.sched.cap(c);
        let occupied: usize = n.h.arms.iter().filter(|a| a.class() == c).map(|a| a.occupied().unwrap_or(0)).sum();
        let used = occupied.max(n.h.sched.used(c));
        capacity.insert(c.clone(), json!(cap));
        free.insert(c.clone(), json!(cap.saturating_sub(used)));
    }
    let mut arms = serde_json::Map::new();
    for a in &n.h.arms {
        arms.insert(a.name().into(), json!(a.available().unwrap_or_else(|e| format!("unavailable: {e}"))));
    }
    let mut labels = n.labels.clone();
    labels.insert("os".into(), std::env::consts::OS.into());
    labels.insert("arch".into(), std::env::consts::ARCH.into());
    labels.insert("name".into(), n.name.clone());
    json!({"name": n.name, "version": env!("CARGO_PKG_VERSION"), "labels": labels, "load": load1(), "max_load": n.h.sched.max_load, "exec": n.allow_exec, "tools": n.tools, "capacity": capacity, "free": free, "arms": arms})
}

fn info_cached(n: &Node) -> Value {
    let mut g = n.info_cache.lock().unwrap();
    if let Some((t, v)) = g.as_ref() {
        if t.elapsed() < Duration::from_secs(1) {
            return v.clone();
        }
    }
    let v = build_info(n);
    *g = Some((Instant::now(), v.clone()));
    v
}

fn verb_response(n: &Node, body: &[u8]) -> (u16, Vec<u8>) {
    let req: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return (400, json!({"ok": false, "error": "bad JSON"}).to_string().into_bytes()),
    };
    let verb = req["verb"].as_str().unwrap_or("");
    if !VERBS.iter().any(|v| v.name == verb) {
        return (400, json!({"ok": false, "error": format!("unknown verb `{verb}`")}).to_string().into_bytes());
    }
    let out = match n.h.exec(verb, &req["args"]) {
        Ok(r) => json!({"ok": true, "text": r.text, "png": r.png.as_deref().map(base64)}),
        Err(e) => {
            let kind = match &e {
                Error::Busy(_) => "busy",
                Error::Unsupported(_) => "unsupported",
                Error::Msg(_) => "error",
            };
            json!({"ok": false, "kind": kind, "error": e.to_string()})
        }
    };
    (200, out.to_string().into_bytes())
}

fn flow_response(n: &Node, body: &[u8]) -> (u16, Vec<u8>) {
    let req: Value = match serde_json::from_slice(body) {
        Ok(v) => v,
        Err(_) => return (400, json!({"ok": false, "error": "bad JSON"}).to_string().into_bytes()),
    };
    if flow::parse(&req["flow"].to_string()).is_err() {
        return (400, json!({"ok": false, "error": "flow needs a `steps` array"}).to_string().into_bytes());
    }
    // Hold a slot of the class this flow needs for its whole run, so the node reports itself busy
    // honestly (and clients queue) even for work that is not a booted device, like browsers.
    let _slot = match req["needs"].as_str().filter(|c| crate::sched::require_class(c).is_ok()) {
        Some(class) => match n.h.sched.acquire(class, "cluster flow", Duration::ZERO, false) {
            Ok(l) => Some(l),
            Err(e) => return (200, json!({"ok": false, "error": e.to_string(), "steps": [], "files": []}).to_string().into_bytes()),
        },
        None => None,
    };
    prune_runs();
    static SEQ: AtomicUsize = AtomicUsize::new(0);
    let id = format!("{:x}-{:x}", SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0), SEQ.fetch_add(1, Ordering::Relaxed));
    let dir = runs_dir().join(&id);
    let out = match flow::run(&n.h, &req["flow"], &dir) {
        Ok(o) => {
            let files: Vec<String> = fs::read_dir(&dir).map(|rd| rd.flatten().filter(|e| e.path().is_file()).map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
            json!({"ok": o.ok, "run": id, "steps": o.steps, "files": files})
        }
        Err(e) => json!({"ok": false, "run": id, "error": e.to_string(), "steps": [], "files": []}),
    };
    (200, out.to_string().into_bytes())
}

fn route(n: &Node, req: &http::Req) -> (u16, String, Vec<u8>) {
    let json_ct = "application/json".to_string();
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/info") => (200, json_ct, info_cached(n).to_string().into_bytes()),
        ("POST", "/v1/verb") => {
            let (c, b) = verb_response(n, &req.body);
            (c, json_ct, b)
        }
        ("POST", "/v1/flow") => {
            let (c, b) = flow_response(n, &req.body);
            (c, json_ct, b)
        }
        ("POST", "/v1/sync/plan") if n.allow_exec => match crate::execlane::plan(&serde_json::from_slice(&req.body).unwrap_or(Value::Null)) {
            Ok(v) => (200, json_ct, v.to_string().into_bytes()),
            Err(e) => (200, json_ct, json!({"ok": false, "error": e.to_string()}).to_string().into_bytes()),
        },
        ("POST", p) if p.starts_with("/v1/sync/put") && n.allow_exec => {
            let project = p.split_once("project=").map(|(_, v)| v.split('&').next().unwrap_or("")).unwrap_or("");
            match crate::execlane::put(project, &req.body) {
                Ok(v) => (200, json_ct, v.to_string().into_bytes()),
                Err(e) => (200, json_ct, json!({"ok": false, "error": e.to_string()}).to_string().into_bytes()),
            }
        }
        ("POST", "/v1/exec") if n.allow_exec => {
            prune_runs();
            static EXEC_SEQ: AtomicUsize = AtomicUsize::new(0);
            let id = format!("x{:x}-{:x}", SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0), EXEC_SEQ.fetch_add(1, Ordering::Relaxed));
            let mut out = crate::execlane::exec(&n.h, &serde_json::from_slice(&req.body).unwrap_or(Value::Null), &runs_dir().join(&id));
            out["run"] = json!(id);
            (200, json_ct, out.to_string().into_bytes())
        }
        ("POST", "/v1/sync/plan") | ("POST", "/v1/exec") => (403, json_ct, br#"{"ok":false,"error":"remote execution is disabled on this node"}"#.to_vec()),
        ("POST", p) if p.starts_with("/v1/sync/put") => (403, json_ct, br#"{"ok":false,"error":"remote execution is disabled on this node"}"#.to_vec()),
        ("GET", p) if p.starts_with("/v1/run/") => {
            let parts: Vec<&str> = p["/v1/run/".len()..].split('/').collect();
            if parts.len() == 2 && safe_part(parts[0]) && safe_part(parts[1]) {
                if let Ok(bytes) = fs::read(runs_dir().join(parts[0]).join(parts[1])) {
                    return (200, "application/octet-stream".into(), bytes);
                }
            }
            (404, json_ct, br#"{"ok":false,"error":"not found"}"#.to_vec())
        }
        _ => (404, json_ct, br#"{"ok":false,"error":"not found"}"#.to_vec()),
    }
}

fn handle(n: &Arc<Node>, mut s: TcpStream) {
    let bad = |s: &mut TcpStream, code: u16, m: &str| http::respond(s, code, "application/json", json!({"ok": false, "error": m}).to_string().as_bytes());
    let (mut req, len, extra) = match http::read_head(&mut s) {
        Ok(r) => r,
        Err(e) => return bad(&mut s, 400, &e.to_string()),
    };
    let supplied = req.headers.get("authorization").and_then(|h| h.strip_prefix("Bearer ")).unwrap_or("");
    if !ct_eq(supplied.as_bytes(), n.token.as_bytes()) {
        thread::sleep(Duration::from_millis(400)); // slows token guessing
        return bad(&mut s, 401, "unauthorized");
    }
    // only a caller that proved the token may make the node buffer a big body
    let max = if req.path.starts_with("/v1/sync/put") { crate::execlane::MAX_SYNC_BODY } else { 8 * 1024 * 1024 };
    req.body = match http::read_body(&mut s, extra, len, max) {
        Ok(b) => b,
        Err(e) => return bad(&mut s, 413, &e.to_string()),
    };
    // the request below can run for many minutes; do not let the client's idle timeout cut it
    let _ = s.set_read_timeout(None);
    let (code, ct, body) = route(n, &req);
    http::respond(&mut s, code, &ct, &body);
}

/// Refuse to listen on every interface unless explicitly allowed.
pub fn listen_is_acceptable(addr: &str, any_interface: bool) -> bool {
    let host = addr.rsplit_once(':').map(|(h, _)| h).unwrap_or(addr);
    any_interface || !(host == "0.0.0.0" || host == "[::]" || host == "::" || host.is_empty())
}

pub fn serve(listen: &str, name: &str, labels: BTreeMap<String, String>, any_interface: bool, allow_exec: bool) -> Result<()> {
    if !listen_is_acceptable(listen, any_interface) {
        return fail("refusing to listen on every interface: pass your Tailscale/WireGuard address (e.g. --listen 100.x.y.z:7878), or --any-interface if you really mean it");
    }
    let token = ensure_token()?;
    let l = TcpListener::bind(listen).map_err(|e| Error::Msg(format!("cannot listen on {listen}: {e}")))?;
    prune_runs();
    let node = Arc::new(Node { h: Hank::local(), token, name: name.to_string(), labels, info_cache: Mutex::new(None), active: AtomicUsize::new(0), allow_exec, tools: detect_tools() });
    eprintln!("hank node `{name}` listening on {listen} (token in {}){}", token_file().display(), if allow_exec { "; REMOTE EXECUTION ENABLED" } else { "" });
    for conn in l.incoming().flatten() {
        if node.active.load(Ordering::Relaxed) >= 64 {
            let mut c = conn;
            http::respond(&mut c, 503, "application/json", br#"{"ok":false,"error":"too many connections"}"#);
            continue;
        }
        let n = node.clone();
        n.active.fetch_add(1, Ordering::Relaxed);
        thread::spawn(move || {
            handle(&n, conn);
            n.active.fetch_sub(1, Ordering::Relaxed);
        });
    }
    Ok(())
}

/// Build tools present on this machine, so clients can ask for a node that can run their command.
pub fn detect_tools() -> Vec<String> {
    ["cargo", "rustc", "node", "npm", "python3", "git", "gradle", "java", "swift", "xcodebuild", "docker", "make", "cc"].iter().filter(|t| crate::util::which(t).is_some()).map(|t| t.to_string()).collect()
}

// ---------------------------------------------------------------- client

fn parse_reply(body: &[u8]) -> Result<Value> {
    serde_json::from_slice(body).map_err(|_| Error::Msg("node sent a malformed reply".into()))
}

fn check_status(code: u16, body: &[u8], node: &str) -> Result<()> {
    match code {
        200 => Ok(()),
        401 => fail(format!("node `{node}` rejected the token")),
        _ => fail(format!("node `{node}`: HTTP {code} {}", String::from_utf8_lossy(body).chars().take(200).collect::<String>())),
    }
}

pub fn info(n: &NodeCfg) -> Result<Value> {
    let (c, b) = http::request("GET", &n.url, "/v1/info", &n.token, None, Duration::from_secs(8))?;
    check_status(c, &b, &n.name)?;
    parse_reply(&b)
}

pub fn call_verb(n: &NodeCfg, verb: &str, args: &Value) -> Result<Reply> {
    let body = json!({"verb": verb, "args": args}).to_string();
    let (c, b) = http::request("POST", &n.url, "/v1/verb", &n.token, Some(body.as_bytes()), Duration::from_secs(900))?;
    check_status(c, &b, &n.name)?;
    let v = parse_reply(&b)?;
    if v["ok"] == true {
        Ok(Reply { text: v["text"].as_str().unwrap_or("").to_string(), png: v["png"].as_str().and_then(base64_decode) })
    } else {
        let msg = v["error"].as_str().unwrap_or("failed").to_string();
        Err(match v["kind"].as_str() {
            Some("busy") => Error::Busy(msg.trim_start_matches("busy: ").to_string()),
            Some("unsupported") => Error::Unsupported(msg.trim_start_matches("unsupported: ").to_string()),
            _ => Error::Msg(msg),
        })
    }
}

/// Run a flow on `n` and copy its artifacts into `out`. Returns (ok, report).
pub fn run_flow(n: &NodeCfg, flow: &Value, needs: Option<&str>, out: &Path) -> Result<(bool, Value)> {
    let body = json!({"flow": flow, "needs": needs}).to_string();
    let (c, b) = http::request("POST", &n.url, "/v1/flow", &n.token, Some(body.as_bytes()), Duration::from_secs(3 * 3600))?;
    check_status(c, &b, &n.name)?;
    let mut v = parse_reply(&b)?;
    fs::create_dir_all(out)?;
    let run = v["run"].as_str().unwrap_or("").to_string();
    let files: Vec<String> = v["files"].as_array().into_iter().flatten().filter_map(|f| f.as_str().map(str::to_string)).collect();
    for f in &files {
        if !safe_part(f) || !safe_part(&run) {
            continue; // never write a path the node chose
        }
        let (code, bytes) = http::request("GET", &n.url, &format!("/v1/run/{run}/{f}"), &n.token, None, Duration::from_secs(120))?;
        if code == 200 {
            fs::write(out.join(f), bytes)?;
        }
    }
    v["node"] = json!(n.name);
    Ok((v["ok"] == true, v))
}

fn class_arm_ok(info: &Value, class: &str) -> bool {
    let arm = arm_for_class(class);
    arm.is_empty() || info["arms"][arm].as_str().map(|s| !s.starts_with("unavailable")).unwrap_or(false)
}

pub fn matches(info: &Value, needs: Option<&str>, labels: &[(String, String)]) -> bool {
    labels.iter().all(|(k, v)| info["labels"][k].as_str() == Some(v.as_str()))
        && needs.map(|c| class_arm_ok(info, c) && info["free"][c].as_u64().unwrap_or(0) > 0).unwrap_or(true)
        && info["load"].as_f64().unwrap_or(0.0) <= info["max_load"].as_f64().unwrap_or(f64::MAX)
}

pub fn score(info: &Value, needs: Option<&str>) -> (u64, i64) {
    let free = needs.and_then(|c| info["free"][c].as_u64()).unwrap_or(0);
    // whole load units: two nodes sampled a moment apart must tie, not be ranked by noise
    (free, -(info["load"].as_f64().unwrap_or(0.0).round() as i64))
}

/// Jobs this process has started on each node and not finished: a burst of picks made from the same
/// stale snapshot must still spread out.
fn inflight() -> &'static Mutex<std::collections::HashMap<String, usize>> {
    static M: std::sync::OnceLock<Mutex<std::collections::HashMap<String, usize>>> = std::sync::OnceLock::new();
    M.get_or_init(|| Mutex::new(std::collections::HashMap::new()))
}

struct InFlight(String);
impl InFlight {
    fn new(name: &str) -> Self {
        *inflight().lock().unwrap().entry(name.to_string()).or_insert(0) += 1;
        InFlight(name.to_string())
    }
}
impl Drop for InFlight {
    fn drop(&mut self) {
        if let Some(c) = inflight().lock().unwrap().get_mut(&self.0) {
            *c = c.saturating_sub(1);
        }
    }
}

fn inflight_on(name: &str) -> u64 {
    inflight().lock().unwrap().get(name).copied().unwrap_or(0) as u64
}

/// Equal scores are broken randomly so a burst of jobs does not all pile onto the last node listed.
fn jitter(name: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    name.hash(&mut h);
    SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0).hash(&mut h);
    h.finish()
}

/// What a job needs from a node.
#[derive(Default, Clone)]
pub struct Want {
    pub needs: Option<String>,
    pub labels: Vec<(String, String)>,
    pub tools: Vec<String>,
    pub exec: bool,
}

pub fn matches_want(info: &Value, w: &Want) -> bool {
    matches(info, w.needs.as_deref(), &w.labels)
        && (!w.exec || info["exec"] == true)
        && w.tools.iter().all(|t| info["tools"].as_array().map(|a| a.iter().any(|x| x.as_str() == Some(t))).unwrap_or(false))
}

pub fn pick(nodes: &[NodeCfg], needs: Option<&str>, labels: &[(String, String)], wait: Duration) -> Result<(NodeCfg, Value)> {
    pick_want(nodes, &Want { needs: needs.map(str::to_string), labels: labels.to_vec(), ..Default::default() }, wait)
}

/// Poll every node, return the best match, waiting up to `wait` for capacity to appear (the queue).
pub fn pick_want(nodes: &[NodeCfg], w: &Want, wait: Duration) -> Result<(NodeCfg, Value)> {
    let needs = w.needs.as_deref();
    if nodes.is_empty() {
        return fail("no nodes configured (hank cluster add <name> <url>)");
    }
    let start = Instant::now();
    loop {
        let infos: Vec<(NodeCfg, Result<Value>)> = thread::scope(|s| {
            let hs: Vec<_> = nodes.iter().map(|n| s.spawn(move || (n.clone(), info(n)))).collect();
            hs.into_iter().filter_map(|h| h.join().ok()).collect()
        });
        let best = infos.iter().filter_map(|(n, r)| r.as_ref().ok().map(|i| (n, i))).filter(|(_, i)| matches_want(i, w)).max_by_key(|(n, i)| {
            let (free, load) = score(i, needs);
            ((free.saturating_sub(inflight_on(&n.name)), load), jitter(&n.name))
        });
        if let Some((n, i)) = best {
            return Ok((n.clone(), i.clone()));
        }
        // Every node unreachable is an infrastructure problem, not a queue: say so quickly (after a few
        // seconds, in case of a blip) so callers can fall back instead of waiting out the whole queue.
        if infos.iter().all(|(_, r)| r.is_err()) && start.elapsed() >= wait.min(Duration::from_secs(8)) {
            let why: Vec<String> = infos.iter().map(|(n, r)| format!("{}: {}", n.name, r.as_ref().err().map(|e| e.to_string()).unwrap_or_default())).collect();
            return fail(format!("no node reachable ({})", why.join("; ")));
        }
        if start.elapsed() >= wait {
            let why: Vec<String> = infos.iter().map(|(n, r)| match r {
                Ok(i) => format!("{}: no match (free {}, load {:.1})", n.name, needs.map(|c| i["free"][c].to_string()).unwrap_or("-".into()), i["load"].as_f64().unwrap_or(0.0)),
                Err(e) => format!("{}: unreachable ({e})", n.name),
            }).collect();
            return Err(Error::Busy(format!("no node available after {}s: {}", wait.as_secs(), why.join("; "))));
        }
        thread::sleep(Duration::from_secs(3));
    }
}

fn busy_failure(report: &Value) -> bool {
    report["error"].as_str().map(|e| e.starts_with("busy:")).unwrap_or(false)
        || report["steps"].as_array().and_then(|s| s.last()).and_then(|s| s["error"].as_str()).map(|e| e.starts_with("busy:")).unwrap_or(false)
}

/// Pick a node and run the flow there, retrying elsewhere if it turned out to be busy.
pub fn run_somewhere(nodes: &[NodeCfg], flow: &Value, needs: Option<&str>, labels: &[(String, String)], out: &Path, wait: Duration) -> Result<(bool, Value)> {
    let deadline = Instant::now() + wait;
    loop {
        let left = deadline.saturating_duration_since(Instant::now());
        let (node, _) = pick(nodes, needs, labels, left)?;
        let _busy = InFlight::new(&node.name);
        let (ok, report) = run_flow(&node, flow, needs, out)?;
        if !ok && busy_failure(&report) && Instant::now() < deadline {
            thread::sleep(Duration::from_secs(5));
            continue;
        }
        return Ok((ok, report));
    }
}

/// jobs: [{"name","flow","needs","labels":{k:v}}]; at most `concurrency` at a time.
pub fn batch(nodes: &[NodeCfg], jobs: &[Value], base_dir: &Path, concurrency: usize, wait: Duration) -> Vec<Value> {
    let next = AtomicUsize::new(0);
    let results = Mutex::new(Vec::new());
    thread::scope(|s| {
        for _ in 0..concurrency.max(1).min(jobs.len().max(1)) {
            s.spawn(|| loop {
                let i = next.fetch_add(1, Ordering::SeqCst);
                let Some(job) = jobs.get(i) else { break };
                let name = job["name"].as_str().map(str::to_string).unwrap_or_else(|| format!("job-{i}"));
                let res = (|| -> Result<(bool, Value)> {
                    let flow_path = job["flow"].as_str().ok_or_else(|| Error::Msg("job needs `flow`".into()))?;
                    let flow = flow::parse(&fs::read_to_string(flow_path)?)?;
                    let labels: Vec<(String, String)> = job["labels"].as_object().map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_string()))).collect()).unwrap_or_default();
                    run_somewhere(nodes, &flow, job["needs"].as_str(), &labels, &base_dir.join(&name), wait)
                })();
                let row = match res {
                    Ok((ok, rep)) => json!({"name": name, "ok": ok, "node": rep["node"], "steps": rep["steps"]}),
                    Err(e) => json!({"name": name, "ok": false, "error": e.to_string()}),
                };
                results.lock().unwrap().push((i, row));
            });
        }
    });
    let mut rows = results.into_inner().unwrap();
    rows.sort_by_key(|(i, _)| *i);
    rows.into_iter().map(|(_, r)| r).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn info(free_sim: u64, load: f64, os: &str) -> Value {
        json!({"labels": {"os": os, "arch": "aarch64"}, "free": {"sim": free_sim}, "load": load, "max_load": 10.0, "arms": {"sim": "xcrun simctl", "android": "unavailable: no adb"}})
    }
    #[test]
    fn matching_respects_labels_capacity_and_load() {
        let l = |k: &str, v: &str| vec![(k.to_string(), v.to_string())];
        assert!(matches(&info(1, 1.0, "macos"), Some("sim"), &l("os", "macos")));
        assert!(!matches(&info(1, 1.0, "linux"), Some("sim"), &l("os", "macos")));
        assert!(!matches(&info(0, 1.0, "macos"), Some("sim"), &[]));
        assert!(!matches(&info(1, 99.0, "macos"), Some("sim"), &[]), "an overloaded node must not take work");
        assert!(!matches(&info(1, 1.0, "macos"), Some("emu"), &[]), "emu needs the android arm");
        assert!(matches(&info(0, 1.0, "macos"), None, &[]));
    }
    #[test]
    fn more_free_capacity_scores_higher_then_lower_load() {
        assert!(score(&info(2, 5.0, "m"), Some("sim")) > score(&info(1, 0.1, "m"), Some("sim")));
        assert!(score(&info(1, 0.5, "m"), Some("sim")) > score(&info(1, 4.0, "m"), Some("sim")));
    }
    #[test]
    fn all_nodes_unreachable_is_an_error_not_a_queue() {
        let dead = NodeCfg { name: "dead".into(), url: "http://127.0.0.1:1".into(), token: "t".repeat(32) };
        let t = Instant::now();
        let e = pick(&[dead], Some("build"), &[], Duration::from_secs(1)).unwrap_err();
        assert!(matches!(e, Error::Msg(_)), "{e}");
        assert!(t.elapsed() < Duration::from_secs(20));
    }
    #[test]
    fn near_equal_load_ties() {
        assert_eq!(score(&info(1, 8.21, "m"), Some("sim")), score(&info(1, 8.19, "m"), Some("sim")));
    }
    #[test]
    fn inflight_counts_up_and_down() {
        {
            let _a = InFlight::new("t-node");
            let _b = InFlight::new("t-node");
            assert_eq!(inflight_on("t-node"), 2);
        }
        assert_eq!(inflight_on("t-node"), 0);
    }
    #[test]
    fn never_listens_on_every_interface_by_accident() {
        assert!(listen_is_acceptable("127.0.0.1:7878", false));
        assert!(listen_is_acceptable("100.64.0.5:7878", false));
        assert!(!listen_is_acceptable("0.0.0.0:7878", false));
        assert!(!listen_is_acceptable("[::]:7878", false));
        assert!(listen_is_acceptable("0.0.0.0:7878", true));
    }
    #[test]
    fn artifact_names_cannot_escape() {
        assert!(safe_part("01-home.png") && safe_part("a1b2-3"));
        assert!(!safe_part("../x") && !safe_part("a/b") && !safe_part("") && !safe_part(".."));
    }
    #[test]
    fn node_names_are_plain() {
        assert!(valid_node_name("mac-mini") && valid_node_name("nas.local"));
        assert!(!valid_node_name("a/b") && !valid_node_name(""));
    }
}
