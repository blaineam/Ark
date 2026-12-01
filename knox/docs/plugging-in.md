# 🦊 Plugging in a new project

Knox audits any codebase — Rust, Swift, Kotlin, TS, Go, whatever — through a
per-project config. Onboarding is three steps.

## 1. Scaffold a config

```sh
# co-locate the config inside an existing project directory:
knox init MyApp --root /path/to/MyApp        # writes /path/to/MyApp/knox.config.mjs + registers it

# …or scaffold under the fallback Apps root (if Knox lives beside your apps):
knox init MyApp
```

This writes a commented `knox.config.mjs` you fill in.

## 2. Fill in scope + threat model

Edit the scaffold. The two highest-leverage fields:

- **`scope`** — point at the security-critical subsystems (crypto, auth,
  transport, key storage). The tighter the scope, the deeper the read. Entries
  can be directories or single files.
- **`threatModel`** — a few sentences: who the attacker is, what they can reach,
  what must never leak. This anchors every finding.

Then optionally:
- **`focusAreas`** — weight domains (e.g. `['crypto', 'authz']`).
- **`acceptedRisks`** — intentional design decisions Knox should not re-report.
- **`contextDocs`** — design docs to audit the code *against*.

See [config.md](config.md) for every field.

## 3. Audit

```sh
knox audit MyApp                              # full configured scope
knox audit MyApp --scope src/crypto --focus crypto   # narrow, deep pass
knox report MyApp                             # read the latest report
knox diff MyApp                               # compare to the previous audit
```

Reports land in `reports/<project>-<date>.md` (+ a `.json` sidecar) — gitignored
and confidential.

## Registering a project anywhere

Knox is not tied to any repo layout. `knox init --root <path>` registers the
project in `~/.knox/config.json` so `knox audit <name>` resolves it wherever it
lives. You can also skip registration entirely:

```sh
knox audit /path/to/project           # a dir containing knox.config.mjs
knox audit --config /path/to/knox.config.mjs
```

## Fallback profiles

For a repo that can't host its own config, drop one at
`profiles/<name>.config.mjs` in the Knox package. It resolves by name like any
co-located config (set `root` to an absolute path to the repo).

## Continuous use

Run `knox audit` on a cadence (pre-release, or scheduled) and watch `knox diff`:
a new critical/high finding exits non-zero, so it can gate a release the way a
red test would. Knox raises the security floor continuously — but remember the
honest limitation: it is a first-line audit, not a formal crypto certification.
