//! `hank node ...` and `hank cluster ...` command lines.

use crate::cluster::{self, NodeCfg};
use crate::flow;
use crate::util::{run_ok, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

fn take(args: &mut Vec<String>, name: &str) -> Option<String> {
    let i = args.iter().position(|a| a == name)?;
    args.remove(i);
    (i < args.len()).then(|| args.remove(i))
}
fn take_all(args: &mut Vec<String>, name: &str) -> Vec<String> {
    let mut v = Vec::new();
    while let Some(x) = take(args, name) {
        v.push(x);
    }
    v
}
fn take_bool(args: &mut Vec<String>, name: &str) -> bool {
    args.iter().position(|a| a == name).map(|i| args.remove(i)).is_some()
}

fn labels(args: &mut Vec<String>) -> std::result::Result<Vec<(String, String)>, String> {
    take_all(args, "--label").into_iter().map(|l| l.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())).ok_or_else(|| format!("--label wants key=value, got `{l}`"))).collect()
}

fn hostname() -> String {
    run_ok("hostname", &[], Duration::from_secs(5)).map(|h| h.trim().split('.').next().unwrap_or("node").to_string()).unwrap_or_else(|_| "node".into())
}

pub fn node_cmd(argv: &[String]) -> ExitCode {
    let mut args = argv.to_vec();
    if args.first().map(String::as_str) == Some("token") {
        return match cluster::ensure_token() {
            Ok(t) => {
                println!("{t}");
                ExitCode::SUCCESS
            }
            Err(e) => {
                eprintln!("hank node: {e}");
                ExitCode::FAILURE
            }
        };
    }
    let listen = take(&mut args, "--listen").unwrap_or_else(|| "127.0.0.1:7878".into());
    let name = take(&mut args, "--name").unwrap_or_else(hostname);
    let any = take_bool(&mut args, "--any-interface");
    let allow_exec = take_bool(&mut args, "--allow-exec");
    let ls = match labels(&mut args) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("hank node: {e}");
            return ExitCode::from(2);
        }
    };
    if !cluster::valid_node_name(&name) {
        eprintln!("hank node: bad --name");
        return ExitCode::from(2);
    }
    match cluster::serve(&listen, &name, ls.into_iter().collect::<BTreeMap<_, _>>(), any, allow_exec) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hank node: {e}");
            ExitCode::FAILURE
        }
    }
}

fn save_nodes(nodes: &[NodeCfg]) -> Result<()> {
    let v = json!({"nodes": nodes.iter().map(|n| json!({"name": n.name, "url": n.url, "token": n.token})).collect::<Vec<_>>()});
    let path = cluster::cluster_file();
    if let Some(p) = path.parent() {
        std::fs::create_dir_all(p)?;
    }
    let mut o = std::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    std::io::Write::write_all(&mut o.open(&path)?, serde_json::to_string_pretty(&v)?.as_bytes())?;
    Ok(())
}

fn status_table(nodes: &[NodeCfg]) -> (String, bool) {
    let rows: Vec<(String, Result<Value>)> = std::thread::scope(|s| {
        let hs: Vec<_> = nodes.iter().map(|n| s.spawn(move || (n.name.clone(), cluster::info(n)))).collect();
        hs.into_iter().filter_map(|h| h.join().ok()).collect()
    });
    let mut out = String::new();
    let mut all_up = true;
    for (name, r) in rows {
        match r {
            Ok(i) => {
                let free: Vec<String> = i["capacity"].as_object().into_iter().flatten().filter(|(k, _)| !["boot", "build"].contains(&k.as_str())).map(|(k, c)| format!("{k} {}/{}", i["free"][k].as_u64().unwrap_or(0), c)).collect();
                let arms: Vec<&str> = i["arms"].as_object().into_iter().flatten().filter(|(_, v)| !v.as_str().unwrap_or("").starts_with("unavailable")).map(|(k, _)| k.as_str()).collect();
                out.push_str(&format!("{:<14} {}/{}  load {:.1}/{:.0}  free [{}]  arms [{}]\n", name, i["labels"]["os"].as_str().unwrap_or("?"), i["labels"]["arch"].as_str().unwrap_or("?"), i["load"].as_f64().unwrap_or(0.0), i["max_load"].as_f64().unwrap_or(0.0), free.join(", "), arms.join(", ")));
            }
            Err(e) => {
                all_up = false;
                out.push_str(&format!("{name:<14} UNREACHABLE  {e}\n"));
            }
        }
    }
    (out, all_up)
}

pub fn cluster_cmd(argv: &[String]) -> ExitCode {
    let mut args = argv.to_vec();
    if args.is_empty() {
        eprintln!("usage: hank cluster add|remove|status|devices|pick|run|batch|exec ...");
        return ExitCode::from(2);
    }
    let sub = args.remove(0);
    let mut nodes = cluster::load_nodes();
    match sub.as_str() {
        "add" => {
            if args.len() < 2 || !cluster::valid_node_name(&args[0]) {
                eprintln!("usage: hank cluster add <name> <http://host:port>   (token from HANK_NODE_TOKEN or the first line of stdin)");
                return ExitCode::from(2);
            }
            let token = std::env::var("HANK_NODE_TOKEN").ok().or_else(|| {
                let mut l = String::new();
                std::io::stdin().read_line(&mut l).ok().map(|_| l.trim().to_string())
            });
            let Some(token) = token.filter(|t| t.len() >= 16) else {
                eprintln!("hank cluster add: need the node's token (run `hank node token` on that machine)");
                return ExitCode::from(2);
            };
            let new = NodeCfg { name: args[0].clone(), url: args[1].clone(), token };
            // only remember a node that answers with this token
            if let Err(e) = cluster::info(&new) {
                eprintln!("hank cluster add: not saved: {e}");
                return ExitCode::FAILURE;
            }
            nodes.retain(|n| n.name != new.name);
            nodes.push(new.clone());
            if let Err(e) = save_nodes(&nodes) {
                eprintln!("hank cluster add: {e}");
                return ExitCode::FAILURE;
            }
            print!("{}", status_table(&[new]).0);
            ExitCode::SUCCESS
        }
        "remove" => {
            let before = nodes.len();
            nodes.retain(|n| Some(&n.name) != args.first());
            if nodes.len() == before {
                eprintln!("hank cluster remove: no such node");
                return ExitCode::FAILURE;
            }
            match save_nodes(&nodes) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("{e}");
                    ExitCode::FAILURE
                }
            }
        }
        "status" => {
            let (t, up) = status_table(&nodes);
            print!("{}", if t.is_empty() { "no nodes configured (hank cluster add)\n".to_string() } else { t });
            if up { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        "devices" => {
            for n in &nodes {
                match cluster::call_verb(n, "devices", &json!({})) {
                    Ok(r) => r.text.lines().for_each(|l| println!("{}/{l}", n.name)),
                    Err(e) => eprintln!("{}: {e}", n.name),
                }
            }
            ExitCode::SUCCESS
        }
        "pick" => {
            let needs = take(&mut args, "--needs");
            let wait = take(&mut args, "--wait").and_then(|w| w.parse().ok()).unwrap_or(0);
            let ls = match labels(&mut args) {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("{e}");
                    return ExitCode::from(2);
                }
            };
            match cluster::pick(&nodes, needs.as_deref(), &ls, Duration::from_secs(wait)) {
                Ok((n, _)) => {
                    println!("{}", n.name);
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("hank cluster pick: {e}");
                    ExitCode::from(if matches!(e, crate::util::Error::Busy(_)) { 75 } else { 74 })
                }
            }
        }
        "exec" => exec_cmd(&nodes, args),
        "run" => run_cmd(&nodes, args),
        "batch" => batch_cmd(&nodes, args),
        other => {
            eprintln!("hank cluster: unknown subcommand `{other}`");
            ExitCode::from(2)
        }
    }
}

fn run_cmd(nodes: &[NodeCfg], mut args: Vec<String>) -> ExitCode {
    let needs = take(&mut args, "--needs");
    let out = PathBuf::from(take(&mut args, "--out").unwrap_or_else(|| "hank-cluster-out".into()));
    let wait = take(&mut args, "--wait").and_then(|w| w.parse().ok()).unwrap_or(1800);
    let json_out = take_bool(&mut args, "--json");
    let ls = match labels(&mut args) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    let Some(file) = args.first() else {
        eprintln!("usage: hank cluster run <flow.json> [--needs class] [--label k=v] [--out dir] [--wait secs]");
        return ExitCode::from(2);
    };
    let flow = match std::fs::read_to_string(file).map_err(crate::util::Error::from).and_then(|t| flow::parse(&t)) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("hank cluster run: {e}");
            return ExitCode::from(2);
        }
    };
    match cluster::run_somewhere(nodes, &flow, needs.as_deref(), &ls, &out, Duration::from_secs(wait)) {
        Ok((ok, rep)) => {
            if json_out {
                println!("{rep}");
            } else {
                println!("node: {}", rep["node"].as_str().unwrap_or("?"));
                for s in rep["steps"].as_array().into_iter().flatten() {
                    println!("{} {:>2} {} {}", if s["ok"] == true { "ok  " } else { "FAIL" }, s["step"], s["do"].as_str().unwrap_or(""), s["error"].as_str().or(s["detail"].as_str()).unwrap_or(""));
                }
                println!("artifacts: {}", out.display());
            }
            if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Err(e) => {
            eprintln!("hank cluster run: {e}");
            ExitCode::from(75)
        }
    }
}

fn batch_cmd(nodes: &[NodeCfg], mut args: Vec<String>) -> ExitCode {
    let out = PathBuf::from(take(&mut args, "--out").unwrap_or_else(|| "hank-cluster-out".into()));
    let wait = take(&mut args, "--wait").and_then(|w| w.parse().ok()).unwrap_or(3600);
    let jobs_n = take(&mut args, "--jobs").and_then(|w| w.parse().ok());
    let Some(file) = args.first() else {
        eprintln!("usage: hank cluster batch <jobs.json> [--jobs N] [--out dir] [--wait secs]");
        return ExitCode::from(2);
    };
    let spec: Value = match std::fs::read_to_string(file).map_err(crate::util::Error::from).and_then(|t| serde_json::from_str(&t).map_err(Into::into)) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("hank cluster batch: {e}");
            return ExitCode::from(2);
        }
    };
    let Some(jobs) = spec["jobs"].as_array() else {
        eprintln!("hank cluster batch: needs a `jobs` array");
        return ExitCode::from(2);
    };
    let conc = jobs_n.or(spec["concurrency"].as_u64().map(|c| c as usize)).unwrap_or(4);
    let rows = cluster::batch(nodes, jobs, &out, conc, Duration::from_secs(wait));
    let ok = rows.iter().all(|r| r["ok"] == true);
    for r in &rows {
        println!("{} {:<24} {}", if r["ok"] == true { "ok  " } else { "FAIL" }, r["name"].as_str().unwrap_or(""), r["node"].as_str().or(r["error"].as_str()).unwrap_or(""));
    }
    let _ = std::fs::create_dir_all(&out);
    let _ = std::fs::write(out.join("batch.json"), json!({"ok": ok, "jobs": rows}).to_string());
    if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
}

fn exec_cmd(nodes: &[NodeCfg], mut args: Vec<String>) -> ExitCode {
    use crate::execlane::{run_somewhere, valid_project, ExecSpec};
    const USAGE: &str = "usage: hank cluster exec --project NAME [--root DIR] [--label k=v] [--tool cargo] [--needs build] [--collect rel]... [--env K=V]... [--cwd rel] [--timeout S] [--exclude name]... [--include path]... [--max-file-kb 1024] [--out DIR] [--wait S] -- command args...";
    let Some(sep) = args.iter().position(|a| a == "--") else {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    };
    let argv: Vec<String> = args.split_off(sep).into_iter().skip(1).collect();
    let project = take(&mut args, "--project").unwrap_or_default();
    let root = PathBuf::from(take(&mut args, "--root").unwrap_or_else(|| ".".into()));
    let needs = take(&mut args, "--needs").unwrap_or_else(|| "build".into());
    let out = PathBuf::from(take(&mut args, "--out").unwrap_or_else(|| "hank-exec-out".into()));
    let wait: u64 = take(&mut args, "--wait").and_then(|w| w.parse().ok()).unwrap_or(3600);
    let timeout_s: u64 = take(&mut args, "--timeout").and_then(|w| w.parse().ok()).unwrap_or(1800);
    let cwd = take(&mut args, "--cwd").unwrap_or_default();
    let collect = take_all(&mut args, "--collect");
    let excludes = take_all(&mut args, "--exclude");
    let include = take_all(&mut args, "--include");
    let max_file_kb: u64 = take(&mut args, "--max-file-kb").and_then(|w| w.parse().ok()).unwrap_or(1024);
    let tools = take_all(&mut args, "--tool");
    let env: Vec<(String, String)> = take_all(&mut args, "--env").into_iter().filter_map(|e| e.split_once('=').map(|(k, v)| (k.to_string(), v.to_string()))).collect();
    let ls = match labels(&mut args) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("{e}");
            return ExitCode::from(2);
        }
    };
    if argv.is_empty() || !valid_project(&project) {
        eprintln!("{USAGE}");
        return ExitCode::from(2);
    }
    let spec = ExecSpec { project, root, argv, env, cwd, timeout_s, collect, needs: needs.clone(), excludes, include, max_file_kb };
    let want = cluster::Want { needs: Some(needs), labels: ls, tools, exec: true };
    match run_somewhere(nodes, &spec, &want, &out, Duration::from_secs(wait)) {
        Ok(r) => {
            print!("{}", r.output);
            eprintln!("[hank] ran on {} in {:.1}s, exit {}{}; synced {} file(s), {} collected into {}", r.node, r.ms as f64 / 1000.0, r.exit, if r.timed_out { " (timed out)" } else { "" }, r.synced, r.files.len(), out.display());
            if r.timed_out { ExitCode::from(124) } else if r.ok { ExitCode::SUCCESS } else { ExitCode::from(r.exit.clamp(1, 63) as u8) } // 64+ is reserved for Hank itself: 74 infrastructure, 75 busy, 124 timeout
        }
        Err(crate::util::Error::Busy(m)) => {
            eprintln!("hank cluster exec: busy: {m}");
            ExitCode::from(75)
        }
        Err(e) => {
            eprintln!("hank cluster exec: {e}");
            ExitCode::from(74)
        }
    }
}
