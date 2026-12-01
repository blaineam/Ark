# 🦊 Knox

> *"The henhouse sleeps easy when the fox works for the farmer."*

**Fort Knox for code.** Knox is a small, self-contained Node CLI — a watchful
fox — that runs an AI-driven, **code-level security audit** of any of your
codebases, on command. It reproduces, on demand and repeatably, what a manual
"audit my crypto / E2E / auth" request does today: a threat-model-first,
domain-by-domain read of the actual source, returning ranked, structured
findings you can act on and track over time.

Knox is a sibling of **Rocket** (ships your apps) and **Soren**. It is
**pluggable** for any project via a per-project config, and **provider-pluggable**
across AI backends. It lives on its own — never inside an app.

```
        /\   /\
       /  \_/  \      K N O X
      ( o   o )     a watchful fox guarding your code
       \  >  /      "the fox guards the henhouse — for the farmer"
        \___/
        /   \        🦊 security audits, on command
       "     "
```

---

## Honest limitation (read this first)

Knox is an AI-assisted **first-line**, continuous / on-demand audit. It is
excellent at catching **known vulnerability classes**, leaked secrets, injection,
authorization gaps, unsafe memory/FFI, dependency risk, and **posture regressions**
across a whole codebase.

It does **not** replace a human expert cryptographic audit for **novel**
cryptography (e.g. a custom TreeKEM-on-post-quantum construction). A green Knox
run is **not** a formal crypto certification. Knox is explicitly told to flag
novel-crypto areas as *"needs specialist review"* rather than certify them
correct — and this banner is baked into **every** report header.

Use Knox to raise the floor continuously; use a specialist to certify the crypto.

---

## Install

Knox is a zero-dependency ESM Node CLI (Node ≥ 18).

```sh
# run directly
node /path/to/knox/knox.mjs doctor

# or link it as `knox`
cd /path/to/knox && npm link      # → `knox doctor`
```

## Quickstart

```sh
knox setup                 # pick an AI provider + store your API key SAFELY (one-timer)
knox doctor                # confirm the backend + config + secrets are healthy
knox init MyApp            # scaffold a knox.config.mjs (edit scope + threat model)
knox audit MyApp           # run the audit → dated Markdown report + JSON sidecar
knox report MyApp          # show the latest report
knox diff MyApp            # latest vs previous — a posture-regression signal
```

Point Knox at a project any of three ways — it is **not** bound to any repo
layout:

```sh
knox audit MyApp                       # a registered / co-located project by name
knox audit ./path/to/project           # a directory containing knox.config.mjs
knox audit --config ./knox.config.mjs  # an explicit config file
```

---

## Trust: configs are code, and the repo is a suspect

A `knox.config.mjs` is JavaScript. Importing it **runs it with your full rights**, before any AI is
involved. So Knox imports a config only when you have trusted it:

- it belongs to a project in your registry (`knox init <project> --root <path>`), or is a bundled profile;
- you trusted its exact contents (`knox trust <file>`, answering the prompt on a terminal, or
  `--trust-config`). Knox remembers the SHA-256 and asks again when the file changes;
- it is under a folder you trusted: `knox trust --dir ~/my-repos`. Never clone other people's code there;
- `KNOX_TRUST_CONFIG=1`, for CI on your own code. Don't set it where outsiders can change the config.

**To audit code you don't trust**, skip its config:

```sh
knox audit --no-config --root ./someone-elses-repo
```

Reading hostile code is still reading hostile input: it can try to talk the model into hiding a
finding, so treat a clean report accordingly. What Knox limits is what the model can *do*:

- `claude-code` runs with `--restricted --safe-mode --strict-mcp-config --tools=Read,Grep,Glob`:
  no command tools, and none of the repo's settings, hooks, MCP servers or `CLAUDE.md`. You need a
  Claude Code version that has these flags; an older one exits with an error. With `--no-config`,
  a repo holding symlinks that point outside it is refused for this provider.
- `anthropic-api` and `ari` use Knox's own read-only tools, which follow symlinks and refuse any
  path that ends up outside the repo.
- `exclude` globs are enforced by Knox's tools, the manifest and `contextDocs`. For `claude-code`
  they are passed to the CLI as `Read(...)` deny rules, which the CLI enforces.

Reports have control characters, images and raw HTML neutralised.

---

## The AI backend

Provider-pluggable, auto-detected, in priority order. `--provider` overrides;
`--model` overrides the model (default `claude-opus-4-8`).

| Provider | How it works | Detected by |
|---|---|---|
| **`claude-code`** | Shells out to the `claude` CLI in headless mode (`claude -p "<mission>" --output-format json`, restricted to read-only tools; see Trust above) with the **target repo as cwd**, so the model **agentically** reads / greps / follows the whole codebase itself. The deepest path. | `which claude` |
| **`anthropic-api`** | Direct Anthropic Messages API with a **file-read / grep / list tool loop that Knox implements itself** (sandboxed to the repo root), so a real code-level audit works without the CLI. | `ANTHROPIC_API_KEY` present (env / keychain / file) |
| **`ari`** | Calls the **Ari app's loopback inference API** (`127.0.0.1`, bearer-token auth), which dispatches to **any model Ari can reach** — cloud providers, Ollama, Bedrock, Apple Intelligence, and on-device MLX. Runs the same sandboxed tool loop as `anthropic-api`. See the caveat below. | authenticated `GET /v1/health` succeeds |
| **`none`** | No backend. Knox assembles the full mission + an in-scope file manifest and **prints it for manual paste** into any capable model. Graceful degradation. | always available |

> **Knox never holds your provider keys when using `ari`.** Knox sends a *prompt*
> to Ari and gets *text* back. Ari resolves the model, uses its own keychain-held
> credential, and makes the upstream call itself — no OpenAI/Anthropic/xAI key is
> ever returned to Knox, written to disk, or logged. The only secret Knox holds is
> Ari's **local endpoint token**, read from the macOS login keychain
> (`ari-local-api`). A leaked endpoint token lets someone *spend* your credits
> while Ari's API is on; it does not expose the keys themselves. Turning the
> toggle off or regenerating the token revokes it.

> **`ari` caveat — tool-calling support varies by model.** Ari has **no native
> provider tool-calling**: it renders tool schemas into the system prompt and
> parses calls back out of the model's text. That works on every backend, but
> whether a *given* model can actually follow the protocol is empirical. Knox
> **probes the model first and refuses to run** rather than silently producing a
> single-shot report that looks like a real audit. Strong cloud models work well;
> small on-device models generally do not (see `docs/providers.md` for measured
> results). `KNOX_ARI_ALLOW_DEGRADED=1` opts into a single-shot run, which is
> loudly labelled **DEGRADED** in the report.

`knox doctor` shows exactly what's available and what Knox resolved.

---

## Secret handling (exemplary by design)

Knox holds the most sensitive secret of all — an AI-provider API key — so it
treats keys with a strict hygiene contract (see [`lib/secrets.mjs`](lib/secrets.mjs)):

- A key is **never** hardcoded, **never** committed, **never** printed or logged.
  When shown to a human it is **masked** (`sk-a…••••••…1234`).
- A key comes **only** from, in priority order:
  1. the environment — `ANTHROPIC_API_KEY` (best for CI; Knox never persists it)
  2. the **OS keychain** (macOS `security`, opt-in) — most secure at rest
  3. a **`0600` credentials file** at `~/.knox/credentials.json` — user-only, gitignored
- The committed prefs file (`~/.knox/config.json`) **never** contains key material.
- `knox setup` walks you through choosing a backend and stores the key for you.

### Reports are sensitive

Audit reports may quote source that includes secrets or PII. Knox writes them to
`reports/` which is **gitignored by default** and marked confidential in every
report footer. Reports never embed the API key or any credential. To share a
report, export it deliberately — don't commit the directory.

The bundled [`.gitignore`](.gitignore) excludes local config, keys (`*.p8`,
`*.pem`, `*.key`, `.env*`, `credentials.json`), and `reports/`.

---

## Config schema

A project config is an ESM module that default-exports a plain object. It lives
either **with the project** at `<project>/knox.config.mjs` (preferred — the audit
surface travels with the code) or as a bundled fallback profile at
`profiles/<name>.config.mjs`.

```js
export default {
  project: 'MyApp',            // display name (defaults to the folder/profile name)
  root: '.',                   // repo root the audit reads; relative → to THIS file's dir

  scope: [                     // subsystems/paths to concentrate on (relative to root).
    'src/crypto',              // may be a directory OR a single file.
    'src/auth.rs',
  ],

  focusAreas: [                // domains to weight heavily (free-form; map to methodology)
    'crypto', 'authz',
  ],

  threatModel: `               // prose: attacker, trust boundaries, crown jewels
    Attacker: ...
    Trust boundaries: ...
    Crown jewels: ...
  `,

  acceptedRisks: [             // Knox SUPPRESSES findings matching these (intentional design)
    { id: 'accepted.x', note: 'X is trusted by design because ...' },
  ],

  contextDocs: [               // design docs to read first; audit the code AGAINST them
    'docs/DESIGN.md',
  ],

  exclude: [                   // globs never read (sensible build/deps defaults already apply)
    '**/target/**',
  ],
};
```

CLI flags override config per run: `--scope a,b,c`, `--focus a,b`, `--root <path>`.

See [docs/config.md](docs/config.md) for the full field reference and
[docs/plugging-in.md](docs/plugging-in.md) for onboarding a new project.

---

## Methodology

Every audit works the **same fixed methodology** — threat model first, then
domain by domain — so runs are comparable and nothing is skipped:

1. **Threat model** — attacker capabilities, trust boundaries, crown jewels (first).
2. **Authentication** — identity proofs, sessions/tokens, replay + downgrade, recovery.
3. **Authorization** — access control at every boundary, escalation, IDOR, revocation.
4. **Cryptography & key management** — primitives/modes, nonce/IV, AEAD, KDF, forward secrecy + PCS, key lifecycle, constant-time, custom-crypto correctness.
5. **Input validation & injection** — SQL/command/path/template/deserialization, bounds, canonicalization.
6. **Secrets & credential handling** — hardcoded keys, secrets in logs/URLs, key material in memory.
7. **Data at rest** — encryption, keychain/keystore, file perms, backups, secure-erase.
8. **Data in transit** — TLS/pinning, E2E correctness, relay/proxy blindness, MITM/replay.
9. **Memory & serialization safety** — bounds, `unsafe`/FFI, overflow, unchecked deserialization, DoS.
10. **Dependency & supply chain** — vulnerable/unpinned deps, build-script trust, native boundaries.
11. **Platform-specific** — mobile keychain/permissions/IPC; web CSP/CORS/XSS; native FFI ownership.
12. **Business logic & abuse** — state-machine flaws, TOCTOU, absence-as-deletion data loss, spoofing, discovery integrity.

Full detail: [docs/methodology.md](docs/methodology.md).

### Structured findings

Knox drives the AI to return a single JSON object; it enforces the schema, ranks
by severity, and renders the report. Each finding:

```jsonc
{
  "severity": "crit|high|med|low|info",
  "title": "…",
  "cwe": "CWE-### (optional)",
  "location": "relative/path.ext:line",
  "description": "grounded in the code read",
  "exploit_scenario": "concrete attacker steps",
  "remediation": "specific, actionable fix",
  "confidence": "high|medium|low"
}
```

---

## Commands

| Command | What it does |
|---|---|
| `knox setup` | One-time: pick a provider + store the API key safely (keychain / 0600 file / env). |
| `knox doctor` | Provider availability + config + secrets health check. |
| `knox list` | Projects Knox can audit (registered / co-located / profiles) + last-audit date. |
| `knox init <project> [--root <path>]` | Scaffold a `knox.config.mjs`. |
| `knox trust <config> \| --dir <folder>` | Allow a config (it is code) to run. See Trust above. |
| `knox audit <project> [opts]` | Run the audit → dated report. `--scope --focus --provider --model --config --root --no-config --trust-config`. |
| `knox report <project> [--json]` | Show the latest report (Markdown, or the JSON sidecar). |
| `knox diff <project>` | Latest vs previous audit: new / fixed / persisting findings. Exit ≠ 0 on a crit/high regression. |

---

## Docs

- [docs/methodology.md](docs/methodology.md) — the full audit methodology, per domain.
- [docs/config.md](docs/config.md) — the config schema, every field.
- [docs/providers.md](docs/providers.md) — the AI backends, detection, and secret handling.
- [docs/plugging-in.md](docs/plugging-in.md) — onboard a new project in three steps.

## License

AGPL-3.0-only. See [LICENSE](../LICENSE).
