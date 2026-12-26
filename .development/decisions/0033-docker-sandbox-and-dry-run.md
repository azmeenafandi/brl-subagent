# 0033. Docker Tier 2 execution sandbox (`sandbox: "docker"`) and `dryRun` preview mode

- **Status:** Accepted
- **Date:** 2026-12-21
- **Issues:** #684
- **Supersedes:** nothing. Extends ADR 0032's `SandboxBackend` contract with a Tier 2 Docker adapter and ADR 0031's managed worktree lifecycle with a preview/discard mode.

## Context

Milestone 2 shipped the `SandboxBackend` contract and Tier 1 OS containment (`sandbox: "os"`). Milestone 3 adds a Tier 2 backend without changing callers/presets, plus a dry-run preview that captures a structured diff and leaves the host repository/branches clean. The host used for development has no Docker daemon or gondolin package, so the Docker backend's protocol is testable through an injected executor while the live test is gated on a real Docker installation.

Signed brief: `briefs/docker-sandbox-and-dry-run.md`.

## Decision

### D1. Public surface — one new `sandbox` tier, one call-level `dryRun` flag

- Widen `SandboxTier` / `SandboxMode` to `"none" | "os" | "docker"` across the schema, presets, state persistence, `/brl-subagent sandbox` selector/completions, TUI value tokens (`docker` → `Docker sandbox`), preflight, history/retry snapshots, and recorded run/agent markers.
- Add call-level `dryRun?: boolean` (default `false`) with `KNOWN_DELEGATE_KEYS`, schema, retry snapshot/restore, and run-record markers. It composes orthogonally with `sandbox` (`none`/`os`/`docker`); presets carry no `dryRun` field.
- Docker image configuration is explicit and operator-owned: `brl-subagent.sandboxDockerImage` in the project's `package.json`, overridden by `BRL_SANDBOX_DOCKER_IMAGE`. There is no default image and no implicit pull; `probeDockerSandbox()` fails closed with named codes (`image-config-missing`, `binary-missing`, `daemon-unavailable`, `image-missing`) before any run/worktree/scratch artifact exists. Image values are validated (no whitespace/NUL and no leading `-`, so a value cannot land in flag position), and the preflight is deliberately uncached so an external `docker pull` or image removal is observed on the next probe.

### D2. Docker backend — ephemeral per-command containers with host-side file tools

- `src/sandbox-docker.ts` implements `SandboxBackend`: file tools (`read`/`write`/`edit`/`ls`) stay host-side via the shared `src/sandbox-fs.ts` containment; `bash`, `find` (`fd`), and `grep` (`rg`) execute inside an ephemeral `docker run --rm --pull=never` container via `execBinary`. The image must provide `/bin/sh`, `fd`, and `rg`; a missing `fd` (or other fd failure) fails the find call with a named error instead of silently returning `[]`. Both tiers share `buildFdGlobArgs`/`parseFdGlobOutput`/`assertFdGlobSucceeded` from `sandbox-fs.ts`.
- Every `execBinary` call starts a fresh container: no long-lived container identity or partial state. Abort/timeout kills the Docker CLI child and best-effort `docker rm -f` removes the named container; `dispose()` is a no-op. Each container carries a `brl-sbx.owner=<pid>:<startToken>` label; boot recovery sweeps `brl-sbx-*` containers whose recorded owner is provably dead (best-effort, fail-safe — a live/unverifiable owner is never touched), covering the conductor-SIGKILL window where the detached `docker run` child outlives its parent.
- Bind mounts use identical absolute host paths for writable roots (`:rw`), read-only roots and `.git` paths (`:ro`); credential denylist paths are never binds and are masked after mounts (`--tmpfs` for dirs, `/dev/null` `:ro` for files) only when they fall inside a mounted root.
- Container defaults: host uid:gid, `--tmpfs /tmp`, `--network=none` by default (`--network=bridge` when `sandboxNetwork: true`), allowlisted `--env KEY=VAL` (never `BRL_SANDBOX_POLICY`, never host secrets), no host rootfs visibility, and no provider credentials inside the container (the host SDK/CLI keeps them).
- `BRL_SANDBOX_POLICY` manifests round-trip `dockerImage` for `tier: "docker"`; `isSandboxPolicy` validates the tier/image pairing.

### D3. `dryRun` — disposable worktree + unconditional discard + structured diff

- `dryRun: true` resolves `gitMode: "worktree"` (overriding config/preset defaults) and `worktreePolicy: "diff-and-discard"` (overriding any requested policy). Explicit call-level `gitMode: "none" | "branch"` and `chain`/`graph` shapes are rejected pre-spawn; single and `tasks` shapes compose with foreground and background execution. *(Update 2026-12-26: `chain`/`graph` `dryRun: true` unlocked by ADR 0036 / issue #705 Milestone 2.)*
- Every worktree settle path (success, failure, abort, crash-record cleanup) force-selects `diff-and-discard`: the worktree is removed and the branch deleted. Dry-run records carry `dryRun: true` in `.pi/worktree-state/<runId>.json`; crash/boot/abandon cleanup deletes the recorded branch for dry-run records (the one exception to ADR 0031's "never delete a work branch" invariant). Transport auto-retry does not retain a dry-run worktree.
- Structured diff capture reuses `parseDiff()` (`FileDiff[]`): dry-run results/subtask results/wake details carry `dryRun: true` and `diffFiles`; result text and completion wakes append a bounded human-readable summary (`formatStructuredDiffSummary`, 8 KB cap) alongside the existing `gitDiff` rendering. No new persisted artifact file is introduced.

### D4. Wiring, process-execution confinement, and verification

- Foreground `sandbox-extension.ts` selects the backend by manifest `policy.tier`; background `session-manager.ts` selects by `params.sandbox` after the shared preflight. All dispatch paths (`delegate-handler`, `background-pipeline`, `mode-prologue`, `runner`, `session-manager`) pass the resolved tier + project root for Docker preflight.
- Add `"sandbox-docker.ts"` to `PROCESS_EXECUTION_MODULES` in `src/__tests__/architecture-rules.test.ts` and a narrow `ALLOWED_TMP_MOUNTS` entry for its container `--tmpfs /tmp`; `SRC_FILE_COUNT` 72 → 73.
- Testing: Docker preflight (including leading-dash image rejection, uncached pull visibility, and the boot-time container sweep) + argv builder + `SandboxBackend` contract (including the missing-`fd` error) run against injected `spawnSync`/executor; dry-run lifecycle runs against real temp git repos across foreground single, foreground parallel, background single, rejection, failure, transport auto-retry (fresh attempt-2 worktree after attempt-1 discard), docker+dryRun composition, and crash cleanup; a live Docker test is gated on `BRL_DOCKER_LIVE_IMAGE` plus an available local Docker image.

## Alternatives rejected

- **Defaulting or implicitly pulling a Docker image:** hides toolchain assumptions and surprises networks/CI; explicit operator configuration keeps preflight deterministic and offline-safe.
- **Long-lived per-run containers:** adds identity, cleanup, and leak-recovery complexity for no benefit over ephemeral per-command containers.
- **Path-translation layer for container binds:** brittle across symlinks, `BRL_SCRATCH`, `.git` pointer contents, and tool output; identical absolute paths keep host-side file tools and container commands consistent.
- **Making `dryRun` imply a sandbox tier:** containment and preview are orthogonal; worktree isolation already keeps the host checkout clean while sandboxing remains an explicit security choice.
- **Supporting `dryRun` on `chain`/`graph`:** those shapes remain unsupported for worktrees (ADR 0031).

## Consequences

- One new source module lands under `src/` (`sandbox-docker.ts`, `SRC_FILE_COUNT` 72 → 73) and one new project flag (`brl-subagent.sandboxDockerImage`) joins `PROCESS_CHECK_KEYS`.
- `sandbox: "docker"` fails closed pre-spawn without explicit image configuration, a working Docker binary/daemon, and a locally present image; network policy remains boolean-only (per-domain allowlist proxying stays deferred from ADR 0032).
- `dryRun: true` returns a structured `FileDiff[]` preview and leaves no branch, worktree, or host change behind on success, failure, abort, or crash-record cleanup, while preserving `gitMode: "none" | "branch"` behavior for non-dry-run callers.
