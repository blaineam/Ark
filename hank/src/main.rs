use hank::flow;
use hank::mcp;
use hank::ops::{Hank, VERBS};
use hank::sched::require_class;
use hank::util::home;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Duration;

const HELP: &str = "hank: drive devices, simulators, emulators and browsers (Soren's arms)

  hank setup [--platforms a,b] [--plan] [--yes]           ask a few questions, show the plan, install what you need
  hank doctor [--json]                                    what is installed and ready on this host
  hank devices | status
  hank <verb> <device> [args...] [--out file] [--max N]   boot shutdown screenshot tree tap swipe type key
                                                          install launch terminate open_url logs prepare_shots
  hank run <flow.json> [--out dir] [--json]               replay a flow; exit 1 on the first failed step
  hank shots <scenes.json> [--out dir]                    capture store screenshots (Monkr layout + manifest)
  hank node [--listen ip:port] [--name n] [--label k=v]    serve this machine to a cluster (`hank node token` prints its token)
  hank cluster add|remove|status|devices|pick|run|batch    use several machines: `hank cluster run flow.json --needs sim`
  hank cluster exec --project P -- cmd args                sync this folder to a node and run a command there (node needs --allow-exec)
  hank runner --repo owner/name [--plan | --yes]           become an ephemeral GitHub Actions runner (private repos only)
  hank lease <class> [--wait secs] -- <cmd...>            run a command inside a capacity slot (builds, sims)
  hank mcp                                                MCP server on stdio for LLM agents

device = arm:id from `hank devices` (sim:<UDID>, android:emulator-5554, android:avd/Pixel_8, web:chrome)";

fn num_or_str(s: &str) -> Value {
    s.parse::<i64>().map(Value::from).unwrap_or_else(|_| Value::from(s))
}

fn main() -> ExitCode {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let Some(cmd) = argv.first().map(String::as_str) else {
        println!("{HELP}");
        return ExitCode::SUCCESS;
    };
    match cmd {
        "-h" | "--help" | "help" => {
            println!("{HELP}");
            ExitCode::SUCCESS
        }
        "--version" | "version" => {
            println!("hank {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        "mcp" => {
            mcp::serve();
            ExitCode::SUCCESS
        }
        "doctor" => {
            println!("{}", hank::setup::doctor(argv.iter().any(|a| a == "--json")));
            ExitCode::SUCCESS
        }
        "setup" => hank::setup::setup(&argv[1..]),
        "run" => run_flow(&argv[1..]),
        "shots" => shots_cmd(&argv[1..]),
        "runner" => hank::runner::runner_cmd(&argv[1..]),
        "node" => hank::cluster_cli::node_cmd(&argv[1..]),
        "cluster" => hank::cluster_cli::cluster_cmd(&argv[1..]),
        "lease" => lease(&argv[1..]),
        verb => verb_cmd(verb, &argv[1..]),
    }
}

fn flag(args: &mut Vec<String>, name: &str) -> Option<String> {
    let i = args.iter().position(|a| a == name)?;
    args.remove(i);
    (i < args.len()).then(|| args.remove(i))
}

fn verb_cmd(verb: &str, rest: &[String]) -> ExitCode {
    let Some(spec) = VERBS.iter().find(|v| v.name == verb) else {
        eprintln!("hank: unknown command `{verb}`\n\n{HELP}");
        return ExitCode::from(2);
    };
    let mut rest = rest.to_vec();
    let out = flag(&mut rest, "--out");
    let mut args = serde_json::Map::new();
    if let Some(m) = flag(&mut rest, "--max") {
        args.insert("max".into(), num_or_str(&m));
    }
    let names: Vec<&str> = spec.args.iter().map(|a| a.0).collect();
    // any argument can also be given by name: --desktop xfce, --cpus 4
    for n in &names {
        if let Some(v) = flag(&mut rest, &format!("--{n}")) {
            args.insert((*n).into(), num_or_str(&v));
        }
    }
    let mut pos = rest.into_iter();
    for (i, name) in names.iter().enumerate() {
        // `type` takes the whole remaining line as its text
        if (*name == "text" || *name == "command") && i + 1 == names.len() {
            let t: Vec<String> = pos.by_ref().collect();
            if !t.is_empty() {
                args.insert((*name).into(), Value::from(t.join(" ")));
            }
            break;
        }
        if args.contains_key(*name) {
            continue;
        }
        if let Some(v) = pos.next() {
            args.insert((*name).into(), num_or_str(&v));
        }
    }
    let h = Hank::new();
    match h.exec(verb, &Value::Object(args)) {
        Ok(r) => {
            if let Some(png) = r.png {
                let path = out.unwrap_or_else(|| "hank-shot.png".into());
                if let Err(e) = std::fs::write(&path, png) {
                    eprintln!("hank: cannot write {path}: {e}");
                    return ExitCode::FAILURE;
                }
                println!("{path}");
            } else if !r.text.is_empty() {
                println!("{}", r.text);
            }
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("hank: {e}");
            ExitCode::FAILURE
        }
    }
}

fn run_flow(rest: &[String]) -> ExitCode {
    let mut rest = rest.to_vec();
    let out = flag(&mut rest, "--out");
    let json_out = rest.iter().position(|a| a == "--json").map(|i| rest.remove(i)).is_some();
    let Some(file) = rest.first() else {
        eprintln!("hank run: needs a flow file");
        return ExitCode::from(2);
    };
    let flow = match std::fs::read_to_string(file).map_err(hank::util::Error::from).and_then(|t| flow::parse(&t)) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("hank run: {e}");
            return ExitCode::from(2);
        }
    };
    let dir = out.map(PathBuf::from).unwrap_or_else(|| {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        home().join(".hank/runs").join(format!("{stamp}-{}", std::process::id()))
    });
    match flow::run(&Hank::new(), &flow, &dir) {
        Ok(o) => {
            if json_out {
                println!("{}", json!({"ok": o.ok, "name": flow["name"], "artifacts": dir, "steps": o.steps}));
            } else {
                for s in &o.steps {
                    let mark = if s["ok"] == true { "ok  " } else { "FAIL" };
                    println!("{mark} {:>2} {} {}", s["step"], s["do"].as_str().unwrap_or(""), s["error"].as_str().or(s["detail"].as_str()).unwrap_or(""));
                }
                println!("artifacts: {}", dir.display());
            }
            if o.ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Err(e) => {
            eprintln!("hank run: {e}");
            ExitCode::FAILURE
        }
    }
}

fn lease(rest: &[String]) -> ExitCode {
    let mut rest = rest.to_vec();
    let wait = flag(&mut rest, "--wait").and_then(|w| w.parse::<u64>().ok()).unwrap_or(3600);
    let Some(sep) = rest.iter().position(|a| a == "--") else {
        eprintln!("hank lease: usage: hank lease <class> [--wait secs] -- <cmd...>");
        return ExitCode::from(2);
    };
    let (class, cmd) = (rest.first().cloned().unwrap_or_default(), &rest[sep + 1..]);
    if cmd.is_empty() || require_class(&class).is_err() || sep != 1 {
        eprintln!("hank lease: usage: hank lease <class> [--wait secs] -- <cmd...>");
        return ExitCode::from(2);
    }
    let h = Hank::new();
    let gate = class == "build" || class == "boot";
    let _lease = match h.sched.acquire(&class, &cmd.join(" "), Duration::from_secs(wait), gate) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("hank lease: {e}");
            return ExitCode::from(75);
        }
    };
    match Command::new(&cmd[0]).args(&cmd[1..]).status() {
        Ok(s) => ExitCode::from(s.code().unwrap_or(1).clamp(0, 255) as u8),
        Err(e) => {
            eprintln!("hank lease: cannot run {}: {e}", cmd[0]);
            ExitCode::from(127)
        }
    }
}

fn shots_cmd(rest: &[String]) -> ExitCode {
    let mut rest = rest.to_vec();
    if let Some(i) = rest.iter().position(|a| a == "--allow-commands") {
        rest.remove(i);
        std::env::set_var("HANK_ALLOW_COMMANDS", "1");
    }
    let out = flag(&mut rest, "--out").unwrap_or_else(|| "screenshots".into());
    let Some(file) = rest.first() else {
        eprintln!("hank shots: needs a scenes file");
        return ExitCode::from(2);
    };
    let spec = match std::fs::read_to_string(file).map_err(hank::util::Error::from).and_then(|t| hank::shots::expand_env(&t)).and_then(|t| serde_json::from_str::<Value>(&t).map_err(Into::into)) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("hank shots: {e}");
            return ExitCode::from(2);
        }
    };
    match hank::shots::run(&Hank::new(), &spec, std::path::Path::new(&out)) {
        Ok((ok, m)) => {
            for r in m["shots"].as_array().into_iter().flatten() {
                if r["ok"] == true {
                    println!("ok   {}  {}x{}", r["file"].as_str().unwrap_or(""), r["width"], r["height"]);
                } else {
                    println!("FAIL {} / {}: {}", r["key"].as_str().unwrap_or(""), r["scene"].as_str().unwrap_or(""), r["error"].as_str().unwrap_or(""));
                }
            }
            let sub = m["locale"].as_str().map(|l| format!("{l}/")).unwrap_or_default();
            println!("manifest: {out}/{sub}manifest.json");
            if ok { ExitCode::SUCCESS } else { ExitCode::FAILURE }
        }
        Err(e) => {
            eprintln!("hank shots: {e}");
            ExitCode::FAILURE
        }
    }
}
