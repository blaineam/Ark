# Security Audit

- **Last audit:** 2026-12-09 (AI-assisted, Claude, iterative loop)
- **Audited commit:** d53f860 (full sha: see `git rev-parse d53f860`; HEAD after pass 1 fix)
- **Result:** clean with accepted risks, after 2 passes
- **Method:** see AUDIT-PROMPT.md template (checklist + fix-until-clean loop)

## Findings fixed
| # | Severity | Area | Summary | Fix commit |
|---|----------|------|---------|------------|
| 1 | Medium | Supply chain (hank) | `serde_json` 1.0.154 had RUSTSEC-2026-0650 (stack overflow parsing untrusted JSON, reachable from the node HTTP API), -0649 and -0659; `serde` 1.0.229 was yanked. Lockfile bumped to serde_json 1.0.157 / serde 1.0.230; `cargo audit` clean, 76 tests pass. | d53f860 |
| 2 | Info | Repo hygiene | Dependabot now also covers the hank crates and the Docker base images. | next commit |

## Accepted risks (do not re-raise)
- Hank SSH to throwaway local test VMs uses `StrictHostKeyChecking=no` / `UserKnownHostsFile=/dev/null` (guests are recreated each run, host-only networks).
- Hank cluster nodes speak plain HTTP behind a bearer token on a private (WireGuard/Tailscale) address; they refuse to bind every interface without `--any-interface`. Remote exec is off unless `--allow-exec`.
- The Hopps Docker image runs Chromium with `--no-sandbox` (documented in the Dockerfile; Docker's default seccomp blocks the sandbox).
- `local-ci-archive.sh` and `update-screenshots.sh` `eval` commands from the project's own config file (the owner's config, not remote input).
- The Android command-line tools in `hank/docker/android-emulator/Dockerfile` are fetched over HTTPS from Google without a checksum (build time, runs as an unprivileged user).
- The mesh token has no failed-attempt lockout; it is compared in constant time and a 32+ character random token is the control (a shorter one logs a warning).
- Dashboard links from collected store/social data rely on the strict CSP (`script-src 'self'`) rather than a scheme allowlist, so a `javascript:` link cannot execute.

## Owner action required
- None required. Optional: merge the open Dependabot branch bumping `actions/setup-node` to 7.2.0 (after CI is green; pin by SHA as the others are).
- Optional: pin `hopps/docker` and `hank/docker` base images by digest (Dependabot will now propose tag bumps).

## History
| Date | Commit | Passes | Result |
|------|--------|--------|--------|
| 2026-12-09 | d53f860 | 2 | clean with accepted risks |
