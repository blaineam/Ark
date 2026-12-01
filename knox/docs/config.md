# 🦊 Knox config schema

A project config is an **ESM module** that default-exports a plain object. Being
code (not JSON), it can compute paths, read env, and stay comment-rich.

## Where it lives

Resolution order for `knox audit <name>`:

1. `--config <path>` — an explicit config file.
2. `<name>` as a **path** — a `knox.config.mjs` file, or a directory containing one.
3. A **registered** project — `prefs.projects[name]` (set via `knox init --root` or `registerProject`).
4. A **co-located** config under the fallback Apps root — `<AppsRoot>/<name>/knox.config.mjs`.
5. A bundled **profile** — `profiles/<name>.config.mjs`.

Knox is **not** bound to any particular repo layout: the fallback Apps-root scan
(4) is only a convenience default. `KNOX_APPS_ROOT` overrides that default root.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `project` | string | Display name. Defaults to the folder/profile name. |
| `root` | string | Repo root the audit reads. **Relative paths resolve against the config file's own directory** (so `'.'` = "the folder this config lives in"). Absolute paths are used as-is. |
| `scope` | string[] | Subsystems/paths to concentrate on, relative to `root`. Each entry may be a **directory** or a **single file**. Empty = whole repo. Overridden by `--scope a,b,c`. |
| `focusAreas` | string[] | Domains to weight heavily (`crypto`, `authz`, `key-management`, …). Free-form, but they map to the built-in methodology. Overridden by `--focus a,b`. |
| `threatModel` | string | Prose: attacker capabilities, trust boundaries, crown jewels. Anchors the model's reasoning. |
| `acceptedRisks` | array | Known + accepted design decisions. Knox **suppresses** findings matching these. Use `{ id, note }` objects; be specific. |
| `contextDocs` | string[] | Design docs (relative to `root`) inlined into the mission so the model audits the code **against** the intended design. Capped per doc. |
| `exclude` | string[] | Globs never read. Sensible defaults already exclude `target/`, `.build/`, `DerivedData/`, `node_modules/`, `.git/`. |

## Minimal example

```js
export default {
  project: 'MyApp',
  root: '.',
  scope: ['src/crypto', 'src/auth.rs'],
  focusAreas: ['crypto', 'authz'],
  threatModel: `Attacker: a malicious peer. Crown jewels: the session keys.`,
  acceptedRisks: [
    { id: 'accepted.debug-logs', note: 'Verbose logs are stripped in release builds.' },
  ],
  contextDocs: ['docs/SECURITY.md'],
};
```

## Trust

This file is code. See [Trust](../README.md#trust-configs-are-code-and-the-repo-is-a-suspect):
Knox imports it only from a registered project, a trusted folder or trusted contents.
`exclude` replaces the default globs; `*` stays within a directory, `**` crosses them, and a
pattern without a slash matches at any depth.

## Environment overrides

`KNOX_TRUST_CONFIG=1` runs a config without recording it (CI on your own code).
`KNOX_ARI_ALLOW_REMOTE=1` allows an `https` Ari URL on another host.

| Var | Effect |
|---|---|
| `KNOX_CONFIG_DIR` | Override `~/.knox` (prefs + credentials). A test seam. |
| `KNOX_APPS_ROOT` | Override the fallback co-located-config root. |
| `KNOX_AI_PROVIDER` | Force a provider (`claude-code` / `anthropic-api` / `ari` / `none`). |
| `ANTHROPIC_API_KEY` | Supply the API key via env (never persisted by Knox). |
| `KNOX_ARI_TOKEN` | Supply Ari's local-API token via env (never persisted by Knox). |
| `KNOX_ARI_URL` | Override Ari's endpoint (default `http://127.0.0.1:8765`). |
| `KNOX_ARI_KEYCHAIN_SERVICE` | Override the login-keychain service Ari publishes its token under (default `ari-local-api`). |
| `KNOX_ARI_ALLOW_DEGRADED` | `1` accepts a single-shot `ari` run when the model can't tool-call. The report is labelled **DEGRADED**. |
| `KNOX_AI_BIN` | Test seam: every real provider spawns `node $KNOX_AI_BIN` instead of a model/network. |
