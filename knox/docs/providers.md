# 🦊 Knox AI providers & secret handling

Knox is provider-pluggable. It auto-detects the best available backend; `--provider`
forces one, `--model` sets the model (default `claude-opus-4-8`).

## The four providers

### 1. `claude-code` (deepest)
Shells out to the `claude` CLI in headless mode:

```
claude -p "<mission>" --output-format json --model <model>
```

run with the **target repo as cwd**, so the model uses its own agentic tools to
list, read, grep, and follow the whole codebase. Knox parses the JSON envelope's
`result` field. Detected by `which claude`. Best when the CLI is installed.

### 2. `anthropic-api` (no CLI needed)
Calls the Anthropic Messages API directly and runs a **tool loop Knox implements
itself** — `list_dir`, `read_file`, `grep`, and a `done` tool — all **sandboxed
to the repo root** (`safeResolve` rejects any path that escapes `root`). The
model drives the read; Knox executes the file access. Detected by an available
`ANTHROPIC_API_KEY` (env / keychain / file). Works anywhere with Node ≥ 18 and a
key.

### 3. `ari` (any model Ari can reach, including on-device)

Calls the **Ari app's loopback inference API** — an OpenAI-shaped,
token-authenticated endpoint bound to `127.0.0.1` (see
`Ari/LocalAPI/LocalInferenceServer.swift`). Because Ari already knows how to talk
to every provider the user has configured, this one provider reaches **all** of
them: OpenAI, Anthropic, Grok, Gemini, Ollama, AWS Bedrock, Apple Intelligence,
and on-device MLX models — the last of which are private and free.

Knox runs the **same** sandboxed `list_dir` / `read_file` / `grep` / `done` tool
loop it uses for `anthropic-api`.

Setup:

1. In Ari: **Settings → Local Inference API → Enable**. It is **off by default**.
2. Nothing else, usually — Knox reads the token straight from the login keychain
   (`ari-local-api`); approve the macOS prompt the first time. To store your own
   copy or point at a non-default endpoint, run `knox setup` and choose `ari`.
3. `knox audit <project> --provider ari --model "Grok::grok-4.20-0309-non-reasoning"`

Model ids are Ari catalog ids of the form `<Provider>::<model id>`; `knox doctor`
and Ari's `GET /v1/models` both enumerate them. Omit `--model` to let Ari choose.

Detected by an authenticated `GET /v1/health` returning 200.

#### Knox holds no provider credentials

Worth being explicit, because "point Knox at my AI app" could reasonably be read
as "hand Knox my API keys". It does not.

Knox sends a prompt to `127.0.0.1`; Ari looks up the model, pulls the matching
provider key **from its own keychain**, calls OpenAI/Anthropic/xAI/etc. itself,
and returns text. Provider keys are placed only into Ari's outbound
`Authorization` headers — never into a response body, an error, or a log — and
`Ari/LocalAPI/` contains no reference to them at all. Ari additionally scrubs
credential-shaped strings out of upstream error text before returning it.

The only secret Knox stores for this provider is **Ari's local endpoint token**.
Its blast radius is bounded: it authorizes *spending* your credits while the API
is enabled, not extracting your keys. Revocation is a toggle or a regenerate —
not rotating every provider key you own.

#### ⚠️ Tool-calling support varies by model — read this

Ari has **no native provider tool-calling anywhere**. Nothing in Ari ever sends a
`tools` array to an upstream API; instead tool schemas are rendered into the
system prompt and calls are parsed back out of the model's text (Ari reports this
as `tool_mode: "prompted"`).

That design is what makes *every* backend usable — including on-device MLX, which
has no function-calling API at all. But whether a **given** model can actually
follow the protocol is an empirical question.

Knox's audit quality depends entirely on the tool loop really running. So the
`ari` provider:

* **probes** the model with a trivial tool call before starting, and
* **refuses to run** if it fails — rather than silently returning a single-shot
  answer that would look exactly like a real audit while being far weaker.

Set `KNOX_ARI_ALLOW_DEGRADED=1` to accept a single-shot run anyway. It is labelled
**"DEGRADED RUN — NOT A FULL AUDIT"** at the top of the report, and the JSON
sidecar records `toolMode: "degraded-single-shot"`. Successful runs record
`toolMode: "prompted"` and the number of tool calls made.

##### Measured results (2026-07-18/19, auditing a small Swift repo)

Every provider Ari has configured is reachable — the model id is just
`<Provider>::<model id>` from `GET /v1/models`.

| Model | Probe | Full audit | Notes |
|---|---|---|---|
| `Anthropic::claude-sonnet-4-6` | pass | **pass** — 104 tool calls, 13 findings | Findings spot-checked against source and accurate. |
| `Grok::grok-4.20-0309-non-reasoning` | pass | **pass** — 10 tool calls, 6 findings, 22s | Cheapest verified path. Top finding (a validate-then-use race) checked against source. |
| `OpenAI::gpt-5.5` | pass | not run | Emits tool calls correctly. |
| `Apple Intelligence::apple-intelligence` | pass | **fail** | Sustains a multi-turn loop but exhausts its context window: *"This conversation is too long for the on-device model."* |
| `Local::gemma-4-e4b-it-4bit` (MLX) | pass | **fail** | Emits one call, then narrates (*"I will start by listing…"*) instead of calling. Cannot produce schema-conforming JSON even single-shot. |

**Bottom line:** the `ari` provider is production-useful for cloud models today.
On-device models can be *reached* through it, but as of this writing none can
complete a Knox audit — the limits are context window and protocol adherence, not
the plumbing. Knox tells you this instead of pretending otherwise.

### 4. `none` (graceful degradation)
No backend. Knox assembles the full mission + an in-scope file manifest and
prints it, so you can paste it into any capable model with the repo open. No
report is written.

## The Ari URL

The Ari token is read automatically from the keychain, so it is sent only to this machine
(`127.0.0.1`, `localhost`, `[::1]`). For another host the URL must be `https` and you must set
`KNOX_ARI_ALLOW_REMOTE=1`. Automatic provider detection probes Ari only when nothing ahead of it
is available.

## Secret handling

Knox holds an AI-provider API key — the most sensitive secret of all — so it
follows a strict contract (implemented in [`lib/secrets.mjs`](../lib/secrets.mjs)):

- **Never** hardcoded, committed, printed, or logged. Shown masked only:
  `sk-a…••••••…1234`.
- Resolved **only** from, in priority order:
  1. `ANTHROPIC_API_KEY` (env) — ephemeral, best for CI; Knox never persists it.
  2. **OS keychain** (macOS `security`, opt-in) — most secure at rest.
  3. **`0600` credentials file** — `~/.knox/credentials.json`, user-only, gitignored.
- The prefs file (`~/.knox/config.json`) records your provider + `keySource`
  **but never the key**.

`knox setup` walks you through it; `knox doctor` reports the source + masked key
and warns if the credentials file isn't `0600`.

### Managing the stored key

```sh
knox setup      # choose keychain / file / env and store a key
knox doctor     # show which source is active (masked)
```

To rotate: re-run `knox setup`. To remove: delete the keychain item
(`security delete-generic-password -s knox-anthropic-api`) or the `0600` file.

### The Ari local-API token

The `ari` provider needs Ari's local-API token. It is **not** a provider API key
— it cannot be used against OpenAI/Anthropic/xAI — but it authorizes *spending*
through Ari, so it gets the same hygiene: masked on display, never written to
`config.json`, never logged.

Resolved in priority order:

1. `KNOX_ARI_TOKEN` (env) — ephemeral, best for CI.
2. **Ari's own login-keychain item** (`ari-local-api`) — the normal path; nothing
   to copy, and it tracks a regenerated token automatically.
3. Knox's own keychain copy (`knox-ari-api`), if you chose to store one.
4. Knox's `0600` credentials file (`ariApiToken` in `~/.knox/credentials.json`;
   writing one secret never clobbers the other).

Prefs record only `ariTokenSource` / `ariUrl` / `ariModel` — never the token.

**Token handoff — nothing on disk.** Ari publishes the token into the macOS
**login keychain** as a generic password under the service `ari-local-api`, so
Knox reads it with exactly the call it already uses for its own Anthropic key:

```sh
security find-generic-password -s ari-local-api -w
```

No plaintext file is ever written. Override the service name with
`KNOX_ARI_KEYCHAIN_SERVICE`.

**Expect a keychain prompt on first use.** Ari creates the item with the default
ACL, so only Ari is pre-trusted. The first time Knox reads it, macOS asks you to
allow access. That prompt is the point — it is an explicit, per-client consent
gate that a plaintext file could never provide. Choose **Always Allow** to
persist it. If Knox reports the token missing when you know it exists, the most
likely cause is that the dialog was dismissed.

To rotate: press **Regenerate token** in Ari, then re-run `knox setup`.

## Reports are confidential

Audit reports may quote source containing secrets or PII. They are written to
`reports/` (gitignored), never contain the API key, and are labeled confidential.
Share them deliberately — don't commit the directory.
