# Security policy

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on
this repository. Don't open a public issue. Include what you did, what happened
and which commit you tested. This is a one-maintainer project, so there is no
guaranteed response time.

Only the latest commit on the default branch is supported.

## What Ark is trusted with

App Store Connect, Google Play and Microsoft Store credentials, signing through
Xcode, AI provider keys, and for Hopps a support mailbox and a web dashboard
that can start builds and releases.

## Trust boundaries

Reports that cross one of these are especially wanted:

- In the default mode, a Hopps fix job reading or writing outside its worktree,
  or running a command.
- Anything a member of the public writes (email, review, crash text, social
  post) reaching a shell, or an AI agent with tools, without the owner starting it.
- Reaching the Hopps dashboard or `rocket qa` without the password, token or
  identity the docs say is required.
- Secrets appearing in logs, reports, process arguments or committed files.
- A file or folder *name*, or data returned by a store API, running as a command.

## Known limits (documented, not vulnerabilities)

- Project configuration is code. Running Ark inside a repository runs that
  repository's config files, hooks and scripts.
- With `jobs.execution: "host"` (off by default), Hopps fix jobs can run build and
  test commands, and therefore any code, as the user running Hopps. For real
  isolation, run it as a separate user or in a VM that holds nothing you can't
  afford to lose.
- In the default edit-only mode, the folder limit on the agent's file tools is
  enforced by the Claude CLI, not the operating system. A way around it is worth
  reporting. Code you approve runs when it is later built.
- A Hopps mesh token is effectively an administrator password. A compromised
  peer can start and approve jobs.
- Where loopback or Tailscale header trust is enabled, other local processes are
  trusted too.
- `rocket qa --lan` is plain HTTP; use it on networks you trust.
- Some Keychain helpers (Knox, Levi, and a Hopps fallback) may briefly pass a secret as a process
  argument, visible to other processes on the same machine.
