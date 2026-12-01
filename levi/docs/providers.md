# Providers

> Source of truth: `lib/ai.mjs`, `lib/secrets.mjs`. Mirrors Knox's provider architecture; differences are noted.

Levi's translation calls are **single-shot text completions** — no tool loop, no repo access. That makes every backend interchangeable and the cheapest viable one usually right.

| Provider | Transport | Auth | Default model |
|---|---|---|---|
| `claude-code` | `claude -p "<prompt>" --output-format json --tools "" --restricted --safe-mode --strict-mcp-config --append-system-prompt "<instructions>"`, run in an empty temporary directory | the CLI's own login — Levi never sees a key | the CLI's default (pass `--model` to pin) |
| `anthropic-api` | `POST api.anthropic.com/v1/messages` | `ANTHROPIC_API_KEY` → keychain `levi-anthropic-api` → keychain `knox-anthropic-api` (courtesy) → `~/.levi/credentials.json` | `claude-sonnet-5` |
| `ari` | `POST <url>/v1/chat/completions` (OpenAI shape), `Connection: close`, transport-only retries ×3 | `LEVI_ARI_TOKEN` → keychain `ari-local-api` (Ari's own item — expect a one-time consent prompt) → keychain `levi-ari-api` → credentials file | Ari's default (or `ai.ariModel`, ids like `Provider::model`) |
| `grok` | `POST api.x.ai/v1/chat/completions`, temperature 0.2 | `XAI_API_KEY` (or `GROK_API_KEY`) | `grok-4-1-fast-non-reasoning` (`LEVI_GROK_MODEL`) |

Resolution order: `--provider` → `LEVI_AI_PROVIDER` → `~/.levi/config.json` `ai.provider` → first available in the order above. `levi doctor` prints availability with an actionable reason per provider, never a bare boolean.

**Which one when.** `claude-code` is the local-first default — zero key handling, and the CLI's model quality is excellent for translation. `anthropic-api` is for CI and scripting (explicit key, explicit model). `ari` reaches any model Ari has configured, including local ones — good for cost experiments; verify quality on a small `--locale de-DE --dry-run`-then-real run before sweeping eight languages with it. `grok` is the budget bulk option for catalog strings.

> Rocket's `apple` on-device provider (Foundation Models shim) is deliberately not offered: it shipped damaged locales for store copy. On-device via `ari` is the supported path, because there you *choose* the model.

Because the text being translated is untrusted, `claude-code` gets no tools and loads no settings,
hooks, MCP servers or `CLAUDE.md`. You need a Claude Code version that has those flags; an older one
exits with an error. Since user settings are ignored, auth configured only there (such as
`apiKeyHelper` or provider variables under `env`) doesn't apply.

The Ari token is sent only to this machine. For another host the URL must be `https` and you must
set `LEVI_ARI_ALLOW_REMOTE=1`.

## The batch protocol (catalogs / android / web)

Units go to the model in batches (default 24, `--batch n`) as a JSON array of `{id, en, note?, plural?}`; the reply must be a JSON array of `{id, t}` covering every id. Parsing prefers a fenced block, then walks bracket depth from the first `[` — trailing prose can't break it.

Every returned string is validated before it's accepted:

- **format arguments** must match the source: every argument still read, and read as the same type (`%@`, `%lld`, `%1$@`, `%%`, `${var}`) — the one bug class that crashes at runtime. Reordering is allowed and expected, but a reordering that changes which argument a specifier reads must say so with numbered specifiers;
- no quote-wrapping the source didn't have, no markdown fences;
- Android: no markup the source doesn't have, tags balanced, `&` written as an entity;
- store fields: no `## field` heading lines (such a reply is never written);
- Android style: no unescaped apostrophes;
- glossary terms respected (checked at lint level).

Failures don't poison the batch: each failed item retries **once, individually**, with the exact failure reason appended to the prompt ("A previous attempt failed validation: format specifiers differ …"). Still failing → reported, counted, and the run exits 1 so automation notices. Accepted strings are written even when siblings fail — a re-run only chases the stragglers.

## Store copy: one field at a time

Marketing prose gets the opposite treatment — one request per field. Batching a 4000-char description with five other fields makes models "balance" the reply by summarizing, and one malformed delimiter loses everything. Store fields also get:

- **shorten-retries**: when a reply blows the cap, the retry states the exact overage ("93 characters — 63 too many") — restating the limit doesn't work, the arithmetic does;
- **stale-field anchoring**: retranslating a drifted field passes the previous translation as a terminology/voice anchor;
- **`--critique`**: an independent second pass ("You are a native speaker reviewing… VERDICT: ok | awkward | wrong") that catches stilted-but-grammatical output a self-review never flags. Advisory only.

## Secrets

The rules (same contract as Knox):

1. Never hardcoded, never committed, never logged; every echo is masked (`sk-a…••••…4f2`) and labeled with its *source*, not its value.
2. Resolution per secret: env var → macOS keychain → `~/.levi/credentials.json` (0600, mode re-enforced on every write, merge-written so multiple secrets coexist).
3. `~/.levi/config.json` holds identifiers only (provider, URLs). `levi doctor` audits the credential file's mode.
4. The declared set lives in one table (`SECRETS` in `lib/secrets.mjs`) so the layers can't drift.

Test seam: `LEVI_AI_BIN` stubs **every** provider (prompt on stdin, reply on stdout, 64 MB buffer) and makes detection report `stub` — paired with `LEVI_CONFIG_DIR`, the self-tests never touch your real config or the network.
