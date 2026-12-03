//! `hank runner`: turn this machine into a GitHub Actions self-hosted runner that takes ONE job and
//! is then removed ("ephemeral"), so no job ever sees another job's leftovers.
//!
//! Guard rails: private repositories only (a public repo's pull requests can run arbitrary code on
//! your machine), a short-lived registration token fetched with your own `gh` login and never
//! printed, and nothing happens without `--yes`; `--plan` shows every step first.

use crate::util::{fail, home, run_ok, Error, Result};
use std::path::PathBuf;
use std::process::{Command, ExitCode};
use std::time::Duration;

pub fn valid_repo(slug: &str) -> bool {
    let mut p = slug.split('/');
    let ok = |s: &str| !s.is_empty() && s != "." && s != ".." && s.len() < 100 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.');
    matches!((p.next(), p.next(), p.next()), (Some(a), Some(b), None) if ok(a) && ok(b))
}

/// Which release asset is this host's runner package?
pub fn pick_asset(names: &[String]) -> Option<String> {
    let os = if cfg!(target_os = "macos") { "osx" } else if cfg!(windows) { "win" } else { "linux" };
    let arch = if std::env::consts::ARCH == "aarch64" { "arm64" } else { "x64" };
    let ext = if cfg!(windows) { ".zip" } else { ".tar.gz" };
    names.iter().find(|n| n.starts_with(&format!("actions-runner-{os}-{arch}-")) && n.ends_with(ext)).cloned()
}

pub fn is_private(repo_json: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(repo_json).ok().map(|v| v["isPrivate"] == true).unwrap_or(false)
}

fn gh(args: &[&str]) -> Result<String> {
    run_ok("gh", args, Duration::from_secs(60)).map_err(|e| Error::Msg(format!("{e} (is `gh` installed and logged in?)")))
}

pub fn runner_cmd(argv: &[String]) -> ExitCode {
    let mut args = argv.to_vec();
    let take = |a: &mut Vec<String>, f: &str| a.iter().position(|x| x == f).and_then(|i| { a.remove(i); (i < a.len()).then(|| a.remove(i)) });
    let flag = |a: &mut Vec<String>, f: &str| a.iter().position(|x| x == f).map(|i| { a.remove(i); }).is_some();
    let repo = take(&mut args, "--repo");
    let labels = take(&mut args, "--labels").unwrap_or_else(|| "hank".into());
    let yes = flag(&mut args, "--yes");
    let plan = flag(&mut args, "--plan");
    let Some(repo) = repo.filter(|r| valid_repo(r)) else {
        eprintln!("usage: hank runner --repo owner/name [--labels hank,gpu] [--plan | --yes]");
        return ExitCode::from(2);
    };
    if !labels.chars().all(|c| c.is_ascii_alphanumeric() || c == ',' || c == '-' || c == '_' || c == '.') {
        eprintln!("hank runner: labels are letters, digits and , - _ .");
        return ExitCode::from(2);
    }
    let dir: PathBuf = home().join(".hank/runner").join(repo.replace('/', "__"));
    println!("Plan for {repo}:\n  1. confirm the repository is private (`gh repo view`)\n  2. download the latest actions/runner for this machine into {}\n  3. fetch a short-lived registration token with your `gh` login (never printed)\n  4. register an EPHEMERAL runner labelled `{labels}` and run exactly one job, then remove it", dir.display());
    if plan || !yes {
        println!("{}", if plan { "(plan only)" } else { "Nothing changed. Re-run with --yes to do this." });
        return ExitCode::SUCCESS;
    }
    match register_and_run(&repo, &labels, &dir) {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("hank runner: {e}");
            ExitCode::FAILURE
        }
    }
}

fn register_and_run(repo: &str, labels: &str, dir: &PathBuf) -> Result<()> {
    if !is_private(&gh(&["repo", "view", repo, "--json", "isPrivate"])?) {
        return fail(format!("{repo} is not private. Refusing: on a public repository anyone's pull request could run code on this machine."));
    }
    std::fs::create_dir_all(dir)?;
    if !dir.join(if cfg!(windows) { "config.cmd" } else { "config.sh" }).is_file() {
        let assets = gh(&["api", "repos/actions/runner/releases/latest", "--jq", ".assets[].name"])?;
        let names: Vec<String> = assets.lines().map(str::to_string).collect();
        let asset = pick_asset(&names).ok_or_else(|| Error::Msg("no runner package for this OS/CPU".into()))?;
        let url = gh(&["api", "repos/actions/runner/releases/latest", "--jq", &format!(".assets[] | select(.name==\"{asset}\") | .browser_download_url")])?;
        let pkg = dir.join(&asset);
        run_ok("curl", &["-fsSL", "-o", &pkg.to_string_lossy(), url.trim()], Duration::from_secs(900))?;
        run_ok("tar", &["-xf", &pkg.to_string_lossy(), "-C", &dir.to_string_lossy()], Duration::from_secs(300))?;
        let _ = std::fs::remove_file(&pkg);
    }
    let token = gh(&["api", "-X", "POST", &format!("repos/{repo}/actions/runners/registration-token"), "--jq", ".token"])?;
    let name = format!("hank-{}", run_ok("hostname", &[], Duration::from_secs(5)).unwrap_or_default().trim().split('.').next().unwrap_or("host"));
    let cfg = if cfg!(windows) { "config.cmd" } else { "./config.sh" };
    let ok = Command::new(cfg).current_dir(dir).args(["--unattended", "--ephemeral", "--replace", "--url", &format!("https://github.com/{repo}"), "--token", token.trim(), "--labels", labels, "--name", &name]).status()?.success();
    if !ok {
        return fail("runner registration failed");
    }
    let run = if cfg!(windows) { "run.cmd" } else { "./run.sh" };
    if !Command::new(run).current_dir(dir).status()?.success() {
        return fail("runner exited with an error");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn repo_slugs_are_strict() {
        assert!(valid_repo("blaineam/ark") && valid_repo("a-b/c_d.e"));
        for bad in ["", "a", "a/b/c", "a b/c", "a/b;rm", "../x", "/b"] {
            assert!(!valid_repo(bad), "{bad}");
        }
    }
    #[test]
    fn only_private_repos_pass() {
        assert!(is_private(r#"{"isPrivate":true}"#));
        assert!(!is_private(r#"{"isPrivate":false}"#));
        assert!(!is_private("not json"));
        assert!(!is_private("{}"));
    }
    #[test]
    fn picks_this_hosts_package() {
        let names: Vec<String> = ["actions-runner-linux-x64-2.330.0.tar.gz", "actions-runner-osx-arm64-2.330.0.tar.gz", "actions-runner-osx-x64-2.330.0.tar.gz", "actions-runner-win-x64-2.330.0.zip", "actions-runner-linux-arm64-2.330.0.tar.gz"].iter().map(|s| s.to_string()).collect();
        let got = pick_asset(&names).unwrap();
        assert!(got.contains(if cfg!(target_os = "macos") { "osx" } else if cfg!(windows) { "win" } else { "linux" }));
        assert!(got.contains(if std::env::consts::ARCH == "aarch64" { "arm64" } else { "x64" }));
    }
}
