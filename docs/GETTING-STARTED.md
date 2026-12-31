# Getting started with Ark

How to come aboard: what each tool does, what it needs, and what to know before you let it near your store accounts.

Ark is a set of command-line tools for shipping apps when you are the whole
team: build and submit to the stores, run QA, audit code, localize, take
screenshots and watch what happens after release. Hank is a single Rust program.
Every other tool is a Node CLI with no npm dependencies and the same layout
(`<tool>.mjs`, `lib/`, `docs/`, a guided `setup`), so learning one is learning
all of them. Use one or all.

| Tool | | Role | What it does |
|---|---|---|---|
| [**Rocket**](../rocket/) | 🦝 | Ship | Builds, uploads and submits to the App Store, Google Play and the Microsoft Store; manages store metadata, pricing, territories and Game Center. |
| [**Soren**](../soren/) | 🦉 | QA | Runs each project's test suites (Xcode, cargo, Gradle, Node) and gates releases on green. |
| [**Hank**](../hank/) | 🐙 | Devices | Drives simulators, emulators, browsers and VMs from one CLI, MCP server or CI step, with guided setup and host-safe queuing. Soren's arms; also useful on its own. |
| [**Knox**](../knox/) | 🦊 | Security | AI-driven code audits with structured findings, dated reports and comparisons between runs. A first pass, not a substitute for an expert review. |
| [**Levi**](../levi/) | 🐆 | Language | Keeps String Catalogs, store metadata, Android and web strings translated, with drift tracking and audits. |
| [**Hopps**](../hopps/) | 🐰 | Awareness | A self-hosted dashboard for store analytics, ratings, reviews, crashes and a support inbox, with Claude-assisted fixes you start and approve. |
| [screenshots](../screenshots/) | 📸 | Capture | Simulator capture helpers and the App Store Connect screenshot uploader. |

Companion projects in their own repos: [Monkr](https://github.com/blaineam/Monkr)
(device-frame rendering) and [Tom](https://github.com/blaineam/Tom) (royalty-free music).

## Read this before you run it

Ark holds store credentials and runs code, so treat it that way:

- **A project you run Ark in is code you are running.** `.local-ci.conf` and
  `.local-screenshots.conf` are shell files that get sourced, their hook
  commands run, repo-local release scripts take precedence over Ark's, and
  `*.config.mjs` files are JavaScript that gets imported. Only use these tools
  on repositories you trust. (Knox is the exception built for reviewing other
  people's code: it asks before loading a config it doesn't know.)
- **Hopps fix jobs work from text strangers may have written** (a review, an
  email, a crash report). By default the agent can only edit files in a separate
  worktree: nothing is built or run until you've read the diff, and those jobs
  wait for you to start them. That limit is enforced by the Claude CLI, not the
  operating system. Turning on `jobs.execution: "host"` lets a job **run any code
  as you**, with no sandbox. Read [hopps/README.md](../hopps/README.md#fix-jobs-and-prompt-injection).
- **AI features send content to your AI provider.** Knox sends source code;
  Levi sends strings; Hopps sends emails, reviews and crash text.

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Requirements

- Node 18 or newer; **Hopps needs Node 22.13 or newer**.
- macOS with Xcode for anything that builds, captures or uploads Apple apps.
- The [`claude` CLI](https://claude.com/claude-code) or another supported
  provider for AI features. Each tool's README lists what it accepts.

## Getting started

```sh
git clone https://github.com/blaineam/ark.git
cd ark
node rocket/rocket.mjs setup      # each tool has its own `setup`
```

**Folder layout.** Put the checkout inside the folder that holds your app
projects; Rocket treats its parent folder as the apps root. Some docs call the
checkout `_shared` (`../_shared/duo-screenshots.sh`): use that name when cloning,
or read it as the path to your copy.

Credentials are read from environment variables, the macOS Keychain or
per-user config files outside the repo. Don't commit them.

## The pipeline

```
        build the feature/fix
              │
   🦉 soren run <App>          automated QA, all platforms
              │
   🦊 knox audit <App>         security pass, structured findings
              │
   🐵 rocket shots <App>       capture → Monkr frames → review
              │
   🐆 levi translate <App>     fill every localization gap, then `levi lint --ci`
              │
   🦝 rocket release <App> <v> draft → meta → build → shots, then `rocket submit`
              │
   🐰 hopps                    measure: stores, reviews, rankings, web, social, inbox
              │                → suggestions + one-tap Claude fixes, back to the top
```

Every stage is a plain CLI with meaningful exit codes, so the same pipeline runs three ways: **by hand** (each command, when you want it), **agentically** (Claude Code or Ari driving the tools end-to-end — they're built for it: deterministic flags, dry-runs, no mid-command prompts), and **in CI** (the verification halves — `soren ci`, `levi lint --ci`, `levi audit --ci` — are secret-free file checks that run anywhere; the shipping halves stay local-first by design).

**[docs/PIPELINE.md](PIPELINE.md)** is the wiring manual: per-app onboarding, the full local flow, agent recipes, CI templates, and the release checklist.
