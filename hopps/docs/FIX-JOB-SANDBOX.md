# Isolating fix jobs: design

Status: approved 2026-11-30. `none` (the default) and `host` are **built**; `vm` is
**not built**, and setting it stops the job. `lib/live-containment.test.mjs`
checks the `none` folder limit against the real CLI. It passed on 2026-11-30 with
Claude Code 2.1.296: the CLI recorded refusing a `Read`, `Grep`, `Glob` and
`Write` aimed outside the folder, file tools worked inside it, and no command
ran (no shell is offered). That is one run of a few probes, not proof that no way
around it exists; run it again after upgrading Claude Code.

## The problem

A fix job is an AI agent whose prompt may come from text a stranger wrote. It can
run build and test commands, and a build runs whatever the repo (including the
agent's own edits) tells it to. Tool allow-lists don't limit what that code does
once it is running.

## What a macOS sandbox can and can't do

Tested on macOS 27.2 with Xcode 27.2, using `sandbox-exec`, a planted secret file,
a planted Keychain item and a small generated Swift package. "Strict" means
deny by default: system and toolchain files readable, only the job's folders
writable, loopback network only, no system services.

| Profile | git, node | swift build/test | xcodebuild | What stayed open |
|---|---|---|---|---|
| Allow by default, deny files and network | not tried | not tried | not tried | Clipboard readable; macOS accepted a request to open a planted script (it was not seen to run) |
| Strict | node yes; git failed in one of two runs | no | no | None of the probes |
| Strict + the account's shared temp and cache folders | yes | yes | no | Can plant files in caches your own builds and tools use |
| The same + all system services | yes | yes | yes | Planted cache files, and the clipboard is readable |

The planted secret file and Keychain item stayed unreadable in the strict and
widened profiles (the Keychain probe was confirmed to succeed without a sandbox).
The probes are a small set: passing them doesn't prove a profile is tight.

**Conclusion:** a same-user sandbox that can build Apple projects has to share
writable caches with you, so code from a job could affect a later unsandboxed
build. It is not a boundary worth advertising. `sandbox-exec` is also deprecated
by Apple. Claude Code's built-in Bash sandbox is built on the same mechanism,
reads most of the disk by default, and its docs don't cover Keychain or Xcode.

## Design: don't run a job's code as you by default

`jobs.execution` chooses where code from a fix job runs.

### `none` (new default)

The agent gets file tools only (`Read`, `Edit`, `Glob`, `Grep`), limited to the
job's worktree. No shell, so nothing it writes is executed during the job. Hopps
shows the diff, marked **not built or tested**; such a job is never "low risk".
You build it after reading it.

Limit: the path limits are enforced by the Claude CLI, not by the operating
system. And approved code still runs when you later build it, so read the diff.

### `vm` (for jobs that must build and test)

- The agent stays on the host with the same file tools, plus one Hopps-provided
  tool, `run_check`, that accepts a check *name* defined in your config (never a
  command from the model).
- `run_check` copies the worktree into a **dedicated disposable macOS VM**, runs
  the configured command there and returns text output.
- Nothing is copied back. The diff you approve is only what the agent edited on
  the host, so code running in the guest can't change it.
- The guest holds no Claude token, Keychain items, signing identities or push
  credentials, has no network by default, and is reset after each job.
- Hopps commits and pushes from the host, as it does now.
- If the VM is unavailable the job fails. It never falls back to the host.

Costs: a second VM (Soren's QA VM is persistent, so it shouldn't be reused),
tens of GB of disk, Xcode upkeep, cold builds, and dependencies must be baked
into the guest image. macOS allows two running macOS guests.

Residual: build output returns to the agent as text, so it must be treated as
untrusted; a hypervisor escape is out of scope.

### `host` (explicit opt-in)

Today's behaviour, labelled unsafe, for people who accept it.

## Not proposed

- **A separate macOS user:** needs admin setup, and a process started with `sudo`
  keeps the caller's system-service namespace unless it gets its own login session.
- **Containers:** can't build Apple projects. They could be a later runner for
  other projects behind the same `run_check` tool.

## Order of work

1. `none` and `host`, with `none` as the default. Testable with a stand-in
   `claude`, plus one real call to confirm the CLI enforces the path limits.
2. `vm`, which needs the disposable guest to exist before it can be verified.
