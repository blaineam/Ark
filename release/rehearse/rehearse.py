#!/usr/bin/env python3
"""Rehearse a release: run an app's real workflows for a pretend tag and write down everything they would send out.

    rehearse.py <app repo> [--config .github/release-channels.yml] [-v]

For each kind of tag the app uses it plays a tester tag (vX.Y.Z-rc.1), a plain tag (vX.Y.Z), a mistyped tag and a
manual run from the main branch. Conditions, matrices, job outputs and shell steps are really evaluated and really run;
the tools that reach the outside (gh, git push, curl, fastlane, store scripts ...) are replaced by stand-ins that
only take notes, and the network is cut off. Every secret is pretended to be set, so nothing hides behind a missing
one. Building steps are skipped and counted as passed.

It fails when a tester tag reaches a public destination, when a plain tag misses one, and when anything reaches a
destination the config doesn't name. So a store added later can't slip past the rule unnoticed.
"""
import argparse, atexit, base64, fnmatch, itertools, json, os, re, shutil, subprocess, sys, tempfile, threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent))
from expr import ExprError, condition, evaluate, fill, to_str, truthy  # noqa: E402

HERE = Path(__file__).resolve().parent
RELEASE = HERE.parent
TOOLS = ("gh git curl wget ssh scp rsync ssh-keyscan xcrun altool bundle fastlane npx npm wrangler docker podman aws rclone "
         "winget msstore flatpak-builder makepkg cargo sudo apt-get brew node python python3 sleep apksigner").split()
SCRIPTS = r"(asc|play|msstore|store|submit|publish|autosubmit)[\w-]*\.(mjs|js|py|ts)\b"
# A step that decides something or sends something. Everything else is building, and is skipped.
DECIDES = re.compile(r"channel\.mjs|/\.\./(next\.sh|stamp\.mjs|cut\.mjs)|version\.mjs|GITHUB_OUTPUT|GITHUB_ENV|GITHUB_REF|\$\{?(REF|TAG)\b")
SENDS = re.compile(r"\bgh (release|api|workflow|pr|repo)\b|\bgit\b[^\n]*\b(push|clone)\b|\bcurl\b[^\n]*\s(-X|--request|-d|--data[\w-]*|--json|-F|--form|-T|--upload-file)\b|\baltool\b|\bwrangler\b|\bfastlane\b|\bsupply\b|\bssh\b|\bscp\b|"
                   r"\brsync\b|\bmsstore\b|\bnpm publish\b|\bcargo publish\b|\bdocker push\b|\baws\b|\brclone\b|" + SCRIPTS)
# A step whose whole job is to stop the run ("echo ...; exit 1" behind an if:) decides too.
STOPS = re.compile(r"\A(\s*echo [^\n|]*(\n|;))*\s*exit [1-9]\d*\s*\Z")
# Compilers and signing tools: a step that uses one, and sends nothing, only builds.
BUILDS = re.compile(r"\b(cargo (build|test|zigbuild|install|tauri|ndk)|rustup|xcodebuild|security (create|import|set)|hdiutil|codesign|gradlew|sdkmanager|makeappx|swift build|go build)\b")
# Actions that only prepare, build or keep files inside the run.
QUIET = re.compile(r"^(actions/(checkout|setup-[\w-]+|cache(/\w+)?|(upload|download)-artifact|attest[\w-]*|configure-pages|upload-pages-artifact)|dtolnay/rust-toolchain|Swatinem/rust-cache|"
                   r"android-actions/setup-android|docker/setup-[\w-]+|gradle/[\w/-]+|maxim-lobanov/setup-xcode|taiki-e/install-action|msys2/setup-msys2|flatpak/[\w/-]+|dorny/paths-filter|"
                   r"reactivecircus/android-emulator-runner|signpath/github-action-submit-signing-request|SignPath/[\w-]+|anchore/[\w-]+|sigstore/cosign-installer|ilammy/[\w-]+)@", re.I)


# A script of the repository's own that can reach the outside, whatever it is called.
REACHES = re.compile(SENDS.pattern + r"|\burllib\.request|\brequests\.(post|put|patch|delete)|\bfetch\(|\bhttps?\.request\(|\bhttpx?\.")


class Fake(dict):
    """Secrets: all of them exist, and all of them decode as base64."""
    def missing(self, k): return base64.b64encode(f"pretend {k}".encode()).decode()
    def __contains__(self, k): return dict.__contains__(self, k)


class Null(dict):
    """A context where a missing key is empty."""
    def missing(self, k): return None


def tag_glob(pattern, tag):
    """GitHub's filter patterns: * stops at a slash, ** doesn't, [..] and the +/? repeats."""
    out, i = "", 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i): out += ".*"; i += 2; continue
        if c == "*": out += "[^/]*"
        elif c in "+?": out += c
        elif c == "[":
            j = pattern.index("]", i); out += pattern[i:j + 1]; i = j
        elif c == "\\": i += 1; out += re.escape(pattern[i])
        else: out += re.escape(c)
        i += 1
    return re.fullmatch(out, tag) is not None


def triggered_by_tag(on, tag):
    if isinstance(on, str): return on in ("push", "create")
    if isinstance(on, list): return "push" in on or "create" in on
    if "create" in on: return True
    if "push" not in on: return False
    push = on["push"] or {}
    pats = push.get("tags")
    if pats is None:
        return "branches" not in push and "branches-ignore" not in push and "tags-ignore" not in push
    hit = False
    for p in [pats] if isinstance(pats, str) else pats:
        if str(p).startswith("!"): hit = hit and not tag_glob(str(p)[1:], tag)
        elif tag_glob(str(p), tag): hit = True
    return hit


TEMPLATES, TEMPLATE_LOCK, BIG = {}, threading.Lock(), 400_000


def template(repo):
    """A throwaway copy of the working tree, committed or not, as a repository of its own with no remote.
    Big files (pictures, archives) are cut short: no release decision reads them."""
    repo = Path(repo).resolve()
    with TEMPLATE_LOCK:
        if repo in TEMPLATES: return TEMPLATES[repo]
        root = Path(tempfile.mkdtemp(prefix="rehearse-tree-"))
        atexit.register(shutil.rmtree, root, ignore_errors=True)
        files = subprocess.run(["git", "-C", str(repo), "ls-files", "-z", "-co", "--exclude-standard"], capture_output=True, text=True, check=True).stdout.split("\0")
        for name in filter(None, files):
            src, dst = repo / name, root / name
            if src.is_dir() and not src.is_symlink() or not (src.exists() or src.is_symlink()): continue   # submodules, deleted files
            dst.parent.mkdir(parents=True, exist_ok=True)
            if not src.is_symlink() and src.stat().st_size > BIG: dst.write_bytes(src.open("rb").read(1024))
            else: shutil.copy2(src, dst, follow_symlinks=False)
        env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"}
        g = ["git", "-C", str(root), "-c", "user.name=x", "-c", "user.email=x@x", "-c", "commit.gpgsign=false"]
        for cmd in (["init", "-q", "-b", "main"], ["add", "-A", "-f"], ["commit", "-q", "--allow-empty", "-m", "rehearsal"], ["update-ref", "refs/remotes/origin/main", "HEAD"]):
            subprocess.run(g + cmd, check=True, env=env)
        TEMPLATES[repo] = root
        return root


class Rehearsal:
    def __init__(self, repo, cfg, ref, event, variables, verbose=False, inputs=None, stages="pass"):
        self.repo, self.cfg, self.ref, self.event, self.verbose = Path(repo), cfg, ref, event, verbose
        self.stages, self.gated, self.broken = stages, 0, []
        self.vars, self.inputs = Null(variables), inputs or {}
        self.effects, self.notes, self.failures = [], [], []
        self.tmp = Path(tempfile.mkdtemp(prefix="rehearse-"))
        self.work = self.tmp / "work"
        shutil.copytree(template(self.repo), self.work, symlinks=True)
        g = ["git", "-C", str(self.work)]
        m = re.search(r"(\d+\.\d+\.\d+(?:-(?:rc|beta)\.\d+)?)$", ref) if ref.startswith("refs/tags/") else None
        if cfg.get("set_version") and m:
            # Repos that keep the whole version, rc and all, in the tree: write it the way a release commit would.
            subprocess.run(OFFLINE + ["bash", "-ec", cfg["set_version"].replace("{version}", m.group(1))], cwd=self.work, check=True, capture_output=True)
            subprocess.run(g + ["-c", "user.name=x", "-c", "user.email=x@x", "-c", "commit.gpgsign=false", "commit", "-qam", "version", "--allow-empty"], check=True)
        if m: self.describe(m.group(1).split("-")[0], g)
        self.sha = subprocess.run(g + ["rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        if ref.startswith("refs/tags/"): subprocess.run(g + ["tag", ref[10:]], check=True)
        self.stubs = self.tmp / "stubs"; self.stubs.mkdir()
        for t in TOOLS + list(cfg.get("tools", [])): (self.stubs / t).symlink_to(HERE / "stub.sh")
        self.log = self.tmp / "log"; self.log.touch()

    def describe(self, version, g):
        """Give the pretend version its notes. Whether the real one has any is asked at the release, not on every push after the last one."""
        said = json.loads(f.read_text()) if (f := self.work / ".release.json").exists() else {}
        log = next((p for n in [said.get("changelog"), "CHANGELOG.md", "changelog.txt"] if n and (p := self.work / n).exists()), None)
        if not log: return
        md = log.suffix == ".md"; head = f"## {version}\n\n- Rehearsal.\n\n" if md else f"{version}\n----------\n* Rehearsal.\n\n"
        text = log.read_text()
        if re.search(rf"(?m)^(##? )?\[?v?{re.escape(version)}\b", text): return
        at = re.search(r"(?m)^## ", text) if md else re.search(r"(?m)^.+\n-{4,}$", text)
        log.write_text(text[:at.start()] + head + text[at.start():] if at else text.rstrip() + "\n\n" + head)
        subprocess.run(g + ["-c", "user.name=x", "-c", "user.email=x@x", "-c", "commit.gpgsign=false", "commit", "-qam", "notes"], check=True)

    def close(self): shutil.rmtree(self.tmp, ignore_errors=True)

    # ---- contexts
    def github(self, event):
        name = re.sub(r"^refs/(heads|tags)/", "", self.ref)
        return {"ref": self.ref, "ref_name": name, "ref_type": "tag" if self.ref.startswith("refs/tags/") else "branch", "event_name": event,
                "sha": self.sha, "repository": self.cfg.get("repository", "owner/app"), "repository_owner": "owner", "token": "fake-github-token", "run_id": "1000",
                "run_number": "77", "run_attempt": "1", "workspace": str(self.work), "actor": "owner", "workflow": "rehearsal", "server_url": "https://github.com",
                "job": "job", "action_path": "", "head_ref": "", "base_ref": "", "event": {"inputs": self.inputs, "repository": {"default_branch": "main", "fork": False}, "ref": self.ref}}

    # ---- workflows
    def workflow(self, path, event=None, inputs=None, secrets=None, depth=0, label=None):
        doc = yaml.safe_load((self.work / path).read_text())
        event = event or self.event
        label = label or Path(path).stem
        on = doc.get(True, doc.get("on")) or {}
        declared = {}
        if isinstance(on, dict):
            kind = "workflow_call" if depth else "workflow_dispatch"
            for k, v in (((on.get(kind) or {}).get("inputs")) or {}).items():
                declared[k] = v.get("default", False if v.get("type") == "boolean" else "")
        given = inputs if inputs is not None else {k: v for k, v in self.inputs.items() if k in declared}
        inp = Null({**declared, **given} if (depth or event == "workflow_dispatch") else {})
        base = {"github": self.github(event), "vars": self.vars, "secrets": secrets if secrets is not None else Fake(), "inputs": inp}
        if event == "workflow_dispatch": base["github"]["event"]["inputs"] = Null({k: to_str(v) for k, v in inp.items()})
        jobs, done = doc["jobs"], {}
        base["env"] = Null(fill(doc.get("env") or {}, {**base, "env": Null()}))

        def ancestors(j, seen=None):
            seen = set() if seen is None else seen
            n = jobs[j].get("needs") or []
            for x in [n] if isinstance(n, str) else n:
                if x not in seen: seen.add(x); ancestors(x, seen)
            return seen

        while len(done) < len(jobs):
            for name, job in jobs.items():
                n = job.get("needs") or []
                n = [n] if isinstance(n, str) else n
                if name in done or any(x not in done for x in n): continue
                anc = [done[x]["result"] for x in ancestors(name)]
                status = "failure" if "failure" in anc else "success" if all(r == "success" for r in anc) else "skipped"
                ctx = {**base, "needs": {x: done[x] for x in n}}
                done[name] = self.job(label, name, job, doc, ctx, status, depth)
        outs = {}
        if depth and isinstance(on, dict):
            for k, v in (((on.get("workflow_call") or {}).get("outputs")) or {}).items():
                outs[k] = to_str(fill(v["value"], {**base, "jobs": done}))
        results = [d["result"] for d in done.values()]
        return ("failure" if "failure" in results else "success"), outs

    def job(self, wf, name, job, doc, ctx, status, depth):
        where = f"{wf}/{name}"
        if not condition(job.get("if"), {**ctx, "strategy": Null(), "matrix": Null()}, status):
            self.notes.append(f"{where}: skipped"); return {"result": "skipped", "outputs": Null()}
        if where == self.stages: self.broken.append(where); return {"result": "failure", "outputs": Null()}
        strat = fill(job.get("strategy") or {}, {**ctx, "matrix": Null()})
        result, outputs = "success", Null()
        for m in self.matrix(strat.get("matrix")):
            c = {**ctx, "matrix": Null(m), "strategy": Null({"job-index": 0, "job-total": 1})}
            if "uses" in job: r, o = self.call(where, job, c, depth)
            else: r, o = self.steps(where, wf, name, job, doc, c, depth)
            if r == "failure":
                if truthy(fill(job.get("continue-on-error"), c)): r = "success"
                else: result = "failure"
            outputs.update({k: v for k, v in o.items() if to_str(v) != "" or k not in outputs})
        return {"result": result, "outputs": outputs}

    @staticmethod
    def matrix(m):
        if not m: return [{}]
        inc, exc = m.get("include") or [], m.get("exclude") or []
        axes = {k: v for k, v in m.items() if k not in ("include", "exclude")}
        rows = [dict(zip(axes, vals)) for vals in itertools.product(*axes.values())] if axes else []
        rows = [r for r in rows if not any(all(r.get(k) == v for k, v in e.items()) for e in exc)]
        base = [dict(r) for r in rows]
        for i in inc:
            hit = False
            for b, r in zip(base, rows):
                if all(b[k] == i[k] for k in i if k in b): r.update(i); hit = True
            if not hit: rows.append(dict(i))
        return rows or [{}]

    def call(self, where, job, ctx, depth):
        if m := re.match(r"(?i)^blaineam/ark/(\.github/workflows/[\w-]+\.yml)@", job["uses"]):
            # A pipeline shared by the apps: the copy that belongs to this rehearsal is played like one of the app's own.
            f = RELEASE.parent / m.group(1); sec = job.get("secrets")
            secrets = ctx["secrets"] if sec == "inherit" else Null({**fill(sec or {}, ctx), "GITHUB_TOKEN": "fake"})
            if not f.exists():
                # Pinned to an Ark commit that this copy doesn't have. Without the app's secrets it can't reach a store.
                if sec: self.effect(where, f"calls {job['uses']}"); return "success", {}
                self.notes.append(f"{where}: {f.name} is from another Ark commit and gets no secrets, counted as passed"); return "success", {}
            if not SENDS.search(re.sub(r"(?m)^\s*#.*$", "", f.read_text())): self.notes.append(f"{where}: {f.name} only tests or builds, counted as passed"); return "success", {}
            return self.workflow(f, inputs=fill(job.get("with") or {}, ctx), secrets=secrets, depth=depth + 1, label=where)
        uses = job["uses"].replace("$/", "./")
        if not uses.startswith("./"):
            self.effect(where, f"calls {uses}"); return "success", {}
        text = (self.work / uses).read_text()
        if Path(uses).name in self.cfg.get("skip", []) or not SENDS.search(text) and "uses: softprops" not in text and "/.github/actions/" not in text:
            self.notes.append(f"{where}: {uses} only builds, counted as passed")
            return "success", self.cfg.get("outputs", {}).get(where, {})
        inputs = fill(job.get("with") or {}, ctx)
        sec = job.get("secrets")
        secrets = ctx["secrets"] if sec == "inherit" else Null({**fill(sec or {}, ctx), "GITHUB_TOKEN": "fake"})
        return self.workflow(uses[2:], inputs=inputs, secrets=secrets, depth=depth + 1, label=where)

    # ---- steps
    def steps(self, where, wf, name, job, doc, ctx, depth):
        runs_on = to_str(fill(job.get("runs-on"), ctx)) if not isinstance(job.get("runs-on"), (list, dict)) else str(job["runs-on"])
        osname = "Windows" if "windows" in runs_on else "macOS" if "macos" in runs_on or "xcode" in runs_on else "Linux"
        temp = Path(tempfile.mkdtemp(dir=self.tmp))
        ctx = {**ctx, "runner": {"os": osname, "arch": "ARM64" if "arm" in runs_on else "X64", "temp": str(temp), "tool_cache": str(temp)}, "steps": {}, "job": Null({"status": "success"})}
        ctx["github"] = {**ctx["github"], "job": name}
        env = Null({**ctx["env"], **fill(job.get("env") or {}, ctx)}); ctx["env"] = env
        subprocess.run(["git", "-C", str(self.work), "checkout", "-q", "-f", self.sha], check=True)
        subprocess.run(["git", "-C", str(self.work), "clean", "-qfdx"], check=True)
        for pat, files in (self.cfg.get("files") or {}).items():
            if fnmatch.fnmatch(where, pat):
                for f in files:
                    p = self.work / to_str(fill(f, ctx)); p.parent.mkdir(parents=True, exist_ok=True); p.write_text("stub\n")
        for f in self.cfg.get("stand_ins", []):
            p = self.work / f; p.parent.mkdir(parents=True, exist_ok=True); p.unlink(missing_ok=True); p.symlink_to(HERE / "stub.sh")
        env_in = env.get("environment")
        shell0 = ((job.get("defaults") or {}).get("run") or (doc.get("defaults") or {}).get("run") or {})
        status = self.run_steps(where, job.get("steps") or [], ctx, env, temp, shell0, osname)
        outs = Null({k: to_str(fill(v, ctx)) for k, v in (job.get("outputs") or {}).items()})
        return status, outs

    def run_steps(self, where, steps, ctx, env, temp, shell0, osname, cwd=None):
        status = "success"
        for i, s in enumerate(steps):
            sid = s.get("id") or f"_{i}"
            title = to_str(fill(s.get("name") or s.get("uses", "").split("@")[0] or s.get("id") or f"step {i+1}", ctx))
            at = f"{where}: {title}"
            senv = Null({**env, **{k: to_str(v) for k, v in fill(s.get("env") or {}, {**ctx, "env": env}).items()}})
            sctx = {**ctx, "env": senv}
            if not condition(s.get("if"), sctx, status):
                ctx["steps"][sid] = {"outcome": "skipped", "conclusion": "skipped", "outputs": Null()}; continue
            canned = Null((self.cfg.get("outputs") or {}).get(f"{where}/{sid}") or {})
            if sid == "stages" and "stages.mjs" in s.get("run", ""): self.gated += 1; ok, outs = self.stages != "fail", {}
            elif "uses" in s: ok, outs = self.action(at, s, sctx, senv, temp)
            else: ok, outs = self.shell(at, s, sctx, senv, env, temp, shell0, osname, cwd)
            outs = Null({**outs, **{k: to_str(fill(v, sctx)) for k, v in canned.items()}})
            soft = truthy(fill(s.get("continue-on-error"), sctx))
            ctx["steps"][sid] = {"outcome": "success" if ok else "failure", "conclusion": "success" if ok or soft else "failure", "outputs": outs}
            if not ok and not soft: status = "failure"
        return status

    def action(self, at, s, ctx, env, temp):
        uses, given = s["uses"].replace("$/", "./"), fill(s.get("with") or {}, ctx)
        if m := re.match(r"(?i)^(?:blaineam/ark|\$)/release((?:/[\w-]+)*)(@|$)", s["uses"]): return self.composite(at, RELEASE / m.group(1).strip("/") / "action.yml", given, ctx, env, temp)
        if uses.startswith("./"):
            p = self.work / uses
            f = next((p / n for n in ("action.yml", "action.yaml") if (p / n).exists()), None)
            if not f: self.effect(at, f"uses {uses} (missing)"); return True, {}
            body = f.read_text()
            if SENDS.search(body) or "uses:" in body and re.search(r"store|publish|release|submit|deploy", str(uses)):
                self.effect(at, f"uses {uses} " + " ".join(f"{k}={to_str(v)}" for k, v in given.items() if not re.search(r"token|secret|key|json", k, re.I)))
            return True, {}
        if not QUIET.match(uses + ("" if "@" in uses else "@")):
            self.effect(at, f"uses {uses.split('@')[0]} " + " ".join(f"{k}={to_str(v)[:80]!r}" if " " in to_str(v) else f"{k}={to_str(v)}" for k, v in given.items()
                                                                       if k not in ("body", "github_token", "token") and not re.search(r"secret|json$|key", k, re.I)))
        return True, {}

    def composite(self, at, path, given, ctx, env, temp):
        doc = yaml.safe_load(Path(path).read_text())
        inp = Null({k: to_str(given[k]) if k in given else to_str(fill(v.get("default", ""), {**ctx, "inputs": Null()})) for k, v in (doc.get("inputs") or {}).items()})
        c = {**ctx, "inputs": inp, "steps": {}, "github": {**ctx["github"], "action_path": str(Path(path).parent)}}
        st = self.run_steps(at, doc["runs"]["steps"], c, Null({**env, "GITHUB_ACTION_PATH": str(Path(path).parent)}), temp, {}, "Linux")
        return st == "success", {k: to_str(fill(v["value"], c)) for k, v in (doc.get("outputs") or {}).items()}

    def reaches_out(self, code, wd):
        """Does this step start a file of the repository, or an npm script, that can send something?"""
        for name in re.findall(r"npm run (?:-\S+ )*([\w:-]+)", code):
            f = wd / "package.json"
            if f.exists() and (cmd := json.loads(f.read_text()).get("scripts", {}).get(name)) and (SENDS.search(cmd) or self.reaches_out(cmd, wd)): return True
        for word in set(re.findall(r"[\w./-]+", code)):
            f = next((p for p in (wd / word, self.work / word) if "/" in word or "." in word if p.is_file()), None)
            if f and f.suffix in ("", ".sh", ".py", ".mjs", ".js", ".cjs", ".ts", ".rb"):
                text = f.read_text(errors="ignore")
                if REACHES.search(re.sub(r"(?m)^\s*(#|//).*$", "", text)): return True
        return False

    def shell(self, at, s, ctx, senv, jobenv, temp, shell0, osname, cwd):
        script = to_str(fill(s["run"], ctx))
        sh = to_str(fill(s.get("shell") or shell0.get("shell") or ("pwsh" if osname == "Windows" else "bash"), ctx))
        bash = sh.split()[0] in ("bash", "sh")
        step_name = to_str(s.get("name") or s.get("id"))
        quiet = any(fnmatch.fnmatch(at, p) for p in self.cfg.get("build_steps", []))
        code = re.sub(r"\\\n\s*", " ", re.sub(r"(?m)^\s*#.*$", "", script))
        if quiet: return True, {}
        wd = to_str(fill(s.get("working-directory") or shell0.get("working-directory") or "", ctx))
        if not SENDS.search(code) and not self.reaches_out(code, Path(cwd or self.work) / wd) and (BUILDS.search(code) or not (DECIDES.search(code) or STOPS.search(code) or s.get("id"))): return True, {}
        if not bash:
            # Not run here, but whatever it would send still counts.
            for line in code.splitlines():
                if SENDS.search(line):
                    line = re.sub(r"\$(?:env:)?\{?([A-Z][A-Z0-9_]*)\}?", lambda m: to_str(senv.get(m.group(1)) or self.std(ctx).get(m.group(1)) or m.group(0)), line)
                    self.effect(at, f"({sh}) {line.strip()}")
            return True, {}
        files = {k: temp / f"{k}-{len(self.effects)}-{os.urandom(3).hex()}" for k in ("GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STEP_SUMMARY")}
        for f in files.values(): f.touch()
        self.log.write_text("")
        e = {"HOME": str(temp), "LANG": "C.UTF-8", "TERM": "dumb", "RUNNER_TEMP": str(temp), "RUNNER_OS": osname, "CI": "true", "GITHUB_ACTIONS": "true",
             "GIT_CONFIG_GLOBAL": str(temp / "gitconfig"), "GIT_CONFIG_NOSYSTEM": "1", "GIT_AUTHOR_NAME": "x", "GIT_AUTHOR_EMAIL": "x@x", "GIT_COMMITTER_NAME": "x", "GIT_COMMITTER_EMAIL": "x@x",
             **self.std(ctx), **{k: to_str(v) for k, v in jobenv.items()}, **{k: to_str(v) for k, v in senv.items()}, **{k: str(v) for k, v in files.items()},
             "PATH": f"{self.stubs}:{os.environ['PATH']}", "REHEARSE_REAL_PATH": os.environ["PATH"], "REHEARSE_STUBS": str(self.stubs), "REHEARSE_LOG": str(self.log),
             "REHEARSE_SCRIPTS": self.cfg.get("scripts", SCRIPTS).replace(r"\b", "").replace(r"[\w-]", "[A-Za-z0-9_-]"),
             **{f"REHEARSE_{k.upper()}": to_str(v) for k, v in (self.cfg.get("answers") or {}).items()},
             "HTTP_PROXY": "http://127.0.0.1:9", "HTTPS_PROXY": "http://127.0.0.1:9", "http_proxy": "http://127.0.0.1:9", "https_proxy": "http://127.0.0.1:9"}
        wd = Path(cwd or self.work) / wd; wd.mkdir(parents=True, exist_ok=True)
        flags = ["bash", "--noprofile", "--norc", "-e"] + (["-o", "pipefail"] if s.get("shell") or shell0.get("shell") else [])
        f = temp / "step.sh"; f.write_text(script)
        try: r = subprocess.run(OFFLINE + flags + [str(f)], cwd=wd, env=e, capture_output=True, text=True, timeout=30, stdin=subprocess.DEVNULL)
        except subprocess.TimeoutExpired: r = subprocess.CompletedProcess([], 124, "", "took longer than 30 seconds; name it under build_steps if it only builds")
        for line in self.log.read_text().splitlines():
            argv = json.loads(line); self.effect(at, " ".join(argv), argv)
        outs = self.kv(files["GITHUB_OUTPUT"].read_text()); jobenv.update(self.kv(files["GITHUB_ENV"].read_text()))
        if r.returncode:
            self.failures.append(f"{at}: exit {r.returncode}: " + (r.stdout + r.stderr).strip()[-600:])
        elif self.verbose: self.notes.append(f"{at}: ran")
        return r.returncode == 0, outs

    def std(self, ctx):
        g = ctx["github"]
        return {f"GITHUB_{k.upper()}": to_str(g[k]) for k in ("ref", "ref_name", "ref_type", "event_name", "sha", "repository", "run_id", "run_number", "workspace", "actor", "server_url")}

    @staticmethod
    def kv(text):
        out, lines, i = {}, text.splitlines(), 0
        while i < len(lines):
            m = re.match(r"^([^=\s]+)<<(\S+)$", lines[i])
            if m:
                i += 1; buf = []
                while i < len(lines) and lines[i] != m.group(2): buf.append(lines[i]); i += 1
                out[m.group(1)] = "\n".join(buf)
            elif "=" in lines[i]:
                k, v = lines[i].split("=", 1); out[k] = v
            i += 1
        return out

    def effect(self, at, text, argv=None): self.effects.append((at, " ".join(text.split())))


def offline_prefix():
    """No network at all where the machine allows it; the stand-ins and a dead proxy cover the rest."""
    for p in (["unshare", "-n"], ["unshare", "-rn"]):
        try:
            if subprocess.run(p + ["true"], capture_output=True).returncode == 0: return p
        except OSError: pass
    return []


OFFLINE = offline_prefix()


def project_version(repo, spec):
    if spec is None: return "9.9.9"
    if isinstance(spec, str): return spec
    m = re.search(spec["match"], (Path(repo) / spec["file"]).read_text(), re.M)
    if not m: raise SystemExit(f"no version found in {spec['file']}")
    return m.group(1)


def play(repo, cfg, ref, event="push", workflows=None, variables=None, verbose=False, inputs=None, stages="pass"):
    r = Rehearsal(repo, cfg, ref, event, variables or {}, verbose, inputs, stages)
    try:
        ran = []
        for p in sorted((r.work / ".github/workflows").glob("*.y*ml")):
            on = yaml.safe_load(p.read_text()); on = on.get(True, on.get("on"))
            hit = p.name in workflows if workflows is not None else ref.startswith("refs/tags/") and triggered_by_tag(on, ref[10:])
            if not hit: continue
            ran.append(p.name)
            r.workflow(p.relative_to(r.work))
        return ran, r
    finally:
        r.close()


def classify(effects, dests, ignore):
    """Name every outside call. Order matters: the first match wins."""
    got, unknown = {}, []
    for at, text in effects:
        d = next((d for d in dests if re.search(d["match"], text) and ("at" not in d or re.search(d["at"], at))), None)
        if d: got.setdefault(d["name"], []).append((at, text))
        elif not any(re.search(p, text) for p in ignore): unknown.append((at, text))
    return got, unknown


IGNORE = [r"^\S*/apple/(\w+/../)?submit\.mjs (check|number)\b", r"^gh release (view|list|download)\b", r"^gh api (?!.*(-X|--method) ?(POST|PATCH|PUT|DELETE))(?!.* -[fF] )", r"^gh (run|attestation) ", r"^(apt-get|brew|sudo|npm (ci|install)|cargo|bundle (install|config)|docker (run|build))\b",
          r"^(curl|wget)\b(?!.*(-X ?(POST|PUT|PATCH|DELETE)|--request|--data|-d |-F |--form|-T |--upload-file))", r"^python3? -m pip\b", r"^git clone\b", r"^apksigner verify\b", r"^npx --yes [\w@./-]+ --version\b",
          r"^npm audit\b", r"^xcrun simctl\b", r"^(node )?--check \S+$"]


STAGES = ["lint", "build", "unit", "qa", "e2e", "cross-device"]


def stages_of(repo, cfg, prefix):
    """The stages of one product. "pipeline" stands for the app's own .github/pipeline.json; None while it has none."""
    stages = {**cfg, **cfg.get("products", {}).get(prefix, {})}.get("stages") or {}
    if stages != "pipeline": return stages
    p = Path(repo) / ".github/pipeline.json"
    if not p.exists(): return None
    said = json.loads(p.read_text())
    of = lambda st: said.get("builds" if st == "build" else st)
    return {st: of(st) if isinstance(of(st), str) else [{"workflow": "pipeline.yml", "jobs": f"* / {st} / *"}] if of(st) else None for st in STAGES}


def check_stages(repo, prefix):
    """.release.json names a real, startable workflow for each stage, or says why there is none."""
    f = Path(repo) / ".release.json"
    if not f.exists(): return ["there is no .release.json, so nothing says which stages must pass before a release"]
    stages = stages_of(repo, json.loads(f.read_text()), prefix)
    if stages is None: print(f"· {prefix}: no test pipeline yet (.github/pipeline.json), so no tag can release anything until it is there"); return []
    bad = [f".release.json: unknown stage {s}" for s in stages if s not in STAGES] + [f".release.json says nothing about {s}" for s in STAGES if not stages.get(s)]
    for stage, checks in stages.items():
        for c in checks if isinstance(checks, list) else []:
            if "inside" in c: continue
            w = Path(repo) / ".github/workflows" / c["workflow"]
            if not w.exists(): bad.append(f"{stage}: there is no workflow {c['workflow']}"); continue
            doc = yaml.safe_load(w.read_text()); on = doc.get(True, doc.get("on"))
            if not (isinstance(on, dict) and "workflow_dispatch" in on): bad.append(f"{stage}: {c['workflow']} can't be started for a tag (add workflow_dispatch)"); continue
            if any(triggered_by_tag(on, f"{prefix}1.2.3{x}") for x in ("", "-rc.1", "-1")): bad.append(f"{stage}: {c['workflow']} itself releases {prefix} tags, so it can't be what they wait for")
            if not c.get("always"):
                if "inputs" not in c and "scope" not in ((on["workflow_dispatch"] or {}).get("inputs") or {}): bad.append(f"{stage}: {c['workflow']} has no scope input")
                if "Full run" not in str(doc.get("run-name", "")): bad.append(f"{stage}: {c['workflow']} doesn't say Full run in its run-name")
            names = [str(j.get("name", k)) for k, j in doc["jobs"].items()]
            pat = c.get("jobs", "*").lower()
            # A name with an expression, or a called workflow ("job / its job"), is only known when it runs.
            def like(x, job):
                x = re.sub(r"\$\{\{.*?\}\}", "*", x.lower())
                if "uses" in job:
                    if fnmatch.fnmatchcase(x, pat.split(" / ")[0]) and " / " in pat: return True
                    x += " / *"
                return fnmatch.fnmatchcase(x, pat) or fnmatch.fnmatchcase(pat, x) or "*" in x and x.split("*")[0] and pat.split("*")[0].startswith(x.split("*")[0])
            if not any(like(x, j) for x, j in zip(names, doc["jobs"].values())): bad.append(f"{stage}: no job in {c['workflow']} is called {c.get('jobs', '*')}")
    return bad


def check(repo, cfg, verbose=False):
    ignore, bad, rows = IGNORE + cfg.get("ignore", []), [], []
    for fam in cfg["tags"]:
        prefix, dests = fam["prefix"], fam["destinations"]
        version = project_version(repo, fam.get("version") or cfg.get("version"))
        suffix = "-1" if fam.get("counter") else ""
        public = [d for d in dests if d["who"] == "everyone"]
        testers = [d for d in dests if d["who"] == "testers"]
        unused = {d["name"] for d in dests if d.get("optional")}
        sets = fam.get("variables") or cfg.get("variables") or [{}]
        cases = []
        for v in sets:
            tagv = f"{prefix}{version}{suffix}"
            cases += [("rc", f"refs/tags/{tagv}-rc.1", "push", None, v), ("plain", f"refs/tags/{tagv}", "push", None, v)]
            if fam.get("beta"): cases.append(("rc", f"refs/tags/{tagv}-beta.1", "push", None, v))
        v = sets[0]
        cases += [("typo", f"refs/tags/{prefix}{version}{suffix}{t}", "push", None, v) for t in ("-rc1", "-finish.1")]
        cases += [("red", f"refs/tags/{prefix}{version}{suffix}{t}", "push", None, v) for t in ("-rc.1", "")]
        bad += check_stages(repo, prefix)
        with ThreadPoolExecutor(8) as pool: plays = list(pool.map(lambda c: play(repo, cfg, c[1], c[2], c[3], c[4], verbose, stages="fail" if c[0] == "red" else "pass"), cases))
        for (kind, ref, event, wfs, variables), (ran, r) in zip(cases, plays):
            got, unknown = classify(r.effects, dests, ignore)
            hit_pub = [d["name"] for d in public if d["name"] in got]
            title = ref.split("/", 2)[2] + (" with a failed stage" if kind == "red" else "") + (f"  {variables}" if len(sets) > 1 else "")
            problems = [f"{title}: sent somewhere the config doesn't name: {at} → {t}" for at, t in unknown]
            if kind == "rc":
                problems += [f"{title}: a tester tag reached {n}: {got[n][0][0]} → {got[n][0][1]}" for n in hit_pub]
                problems += [f"{title}: testers don't get {d['name']}" for d in testers if d["name"] not in got and d["name"] not in unused]
            elif kind == "plain":
                problems += [f"{title}: everyone doesn't get {d['name']}" for d in public if d["name"] not in got and d["name"] not in unused]
            elif kind == "red":
                problems += [f"{title}: still reached {n}: {got[n][0][0]}" for n in got]
                if not r.gated: problems.append(f"{title}: nothing waits for the stages")
            else:
                problems += [f"{title}: a mistyped tag reached {n}: {got[n][0][0]}" for n in got]
            if kind in ("rc", "plain"): problems += [f"{title}: failed: {f}" for f in r.failures]
            if kind in ("rc", "plain") and not ran: problems.append(f"{title}: no workflow runs on this tag")
            rows.append((title, kind, ran, sorted(got), problems))
            bad += problems
            if verbose:
                print(f"\n### {title} ({', '.join(ran) or 'nothing runs'})")
                for at, t in r.effects: print(f"  {at}\n      → {t[:300]}")
                for n in r.notes: print(f"  · {n}")
                for f in r.failures: print(f"  ! {f}")
        # The test workflows, started in full at the tag, only test.
        rel = json.loads(f.read_text()) if (f := Path(repo) / ".release.json").exists() else {}
        stages = stages_of(repo, rel, prefix) or {}
        # A stage that runs inside the release itself: break its job, and nothing may go out.
        for where in sorted({c["inside"] for v2 in stages.values() if isinstance(v2, list) for c in v2 if "inside" in c}):
            for t in ("-rc.1", ""):
                title = f"{prefix}{version}{suffix}{t} with {where} failed"
                _, r = play(repo, cfg, f"refs/tags/{prefix}{version}{suffix}{t}", variables=v, verbose=verbose, stages=where)
                got, _ = classify(r.effects, dests, ignore)
                p = [f"{title}: still reached {n}: {got[n][0][0]}" for n in got] + ([] if r.broken else [f"{title}: no such job ran"])
                rows.append((title, "red", [], sorted(got), p)); bad += p
        tests = sorted({c["workflow"] for v2 in stages.values() if isinstance(v2, list) for c in v2 if "workflow" in c and (Path(repo) / ".github/workflows" / c["workflow"]).exists()})
        if tests:
            _, r = play(repo, cfg, f"refs/tags/{prefix}{version}{suffix}", "workflow_dispatch", tests, v, verbose, {"scope": "full"})
            got, unknown = classify(r.effects, dests, ignore)
            p = [f"the tests at {prefix}{version}{suffix} reached {n}: {got[n][0][0]}" for n in got] + [f"the tests at {prefix}{version}{suffix}: sent somewhere: {at} → {t}" for at, t in unknown]
            rows.append((f"tests at {prefix}{version}{suffix}", "tests", tests, sorted(got), p)); bad += p
        # The cut-release button starts the workflows .release.json names, by hand at the tag. They must do what the tag itself does.
        if flows := {**rel, **rel.get("products", {}).get(prefix, {})}.get("workflows"):
            for t in ("-rc.1", ""):
                tag = f"{prefix}{version}{suffix}{t}"
                names = [w if isinstance(w, str) else w["workflow"] for w in flows]; given = {k: x for w in flows if isinstance(w, dict) for k, x in w.get("inputs", {}).items()}
                _, pushed = play(repo, cfg, f"refs/tags/{tag}", variables=v); _, r = play(repo, cfg, f"refs/tags/{tag}", "workflow_dispatch", names, v, verbose, given)
                want, got = set(classify(pushed.effects, dests, ignore)[0]), set(classify(r.effects, dests, ignore)[0])
                p = [f"{tag} from the cut-release button: misses {n}" for n in sorted(want - got)] + [f"{tag} from the cut-release button: also reached {n}" for n in sorted(got - want)] + [f"{tag} from the cut-release button: failed: {f}" for f in r.failures]
                rows.append((f"{tag} from the cut-release button", "cut", names, sorted(got), p)); bad += p
        # The same workflows by hand: at each tag (that is how "cut a release" buttons start them) and from the main branch.
        ran, _ = play(repo, cfg, f"refs/tags/{prefix}{version}{suffix}", variables=v)
        manual = [w for w in ran if (lambda on: isinstance(on, dict) and "workflow_dispatch" in on)((lambda d: d.get(True, d.get("on")))(yaml.safe_load((Path(repo) / ".github/workflows" / w).read_text())))]
        if manual:
            for kind, ref in (("rc", f"refs/tags/{prefix}{version}{suffix}-rc.1"), ("main", "refs/heads/main")):
                _, r = play(repo, cfg, ref, "workflow_dispatch", manual, v, verbose)
                got, unknown = classify(r.effects, dests, ignore)
                allowed = set(fam.get("by_hand", []))
                p = [f"by hand at {ref.split('/', 2)[2]}: reached {d['name']}: {got[d['name']][0][0]} → {got[d['name']][0][1]}" for d in public if d["name"] in got and not (kind == "main" and d["name"] in allowed)]
                p += [f"by hand at {ref.split('/', 2)[2]}: sent somewhere the config doesn't name: {at} → {t}" for at, t in unknown]
                rows.append((f"{ref.split('/', 2)[2]} by hand", kind, manual, sorted(got), p)); bad += p
                if verbose:
                    print(f"\n### by hand at {ref}")
                    for at, t in r.effects: print(f"  {at}\n      → {t[:300]}")
                    for f in r.failures: print(f"  ! {f}")
    return rows, bad


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("repo", nargs="?", default=".")
    ap.add_argument("--config", default=".github/release-channels.yml")
    ap.add_argument("--tags", help="only this tag prefix")
    ap.add_argument("-v", "--verbose", action="store_true")
    a = ap.parse_args()
    cfg = yaml.safe_load((Path(a.repo) / a.config).read_text())
    if a.tags: cfg["tags"] = [t for t in cfg["tags"] if t["prefix"] == a.tags]
    rows, bad = check(a.repo, cfg, a.verbose)
    lines = ["| Tag | Reaches | Result |", "|---|---|---|"]
    lines += [f"| `{t}` | {', '.join(g) or 'nothing'} | {'ok' if not p else 'WRONG'} |" for t, _, _, g, p in rows]
    print("\n".join(lines))
    if os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as f: f.write("## Release rehearsal\n\n" + "\n".join(lines + [""] + [f"- {b}" for b in bad]) + "\n")
    for b in bad: print(("::error title=Release rehearsal::" if os.environ.get("GITHUB_ACTIONS") else "✗ ") + b.replace("\n", " "))
    if not OFFLINE: print("(network not cut off on this machine; stand-ins and a dead proxy only)")
    print("Rehearsal passed." if not bad else f"{len(bad)} problem(s).")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
