# 0032. Swapped-operations Tier 1 OS execution sandbox (`sandbox: "os"`)

- **Status:** Accepted
- **Date:** 2026-12-20
- **Issues:** #684
- **Supersedes:** nothing. Builds on ADR 0031 (ephemeral git worktrees) and ADR 0029 (fail-closed `backgroundGuard` verification), introducing a pluggable `SandboxBackend` contract with Tier 1 OS containment across foreground and background runs.

## Context

Ephemeral git worktrees (ADR 0031) isolate repository checkouts, but a subagent with `bash` or file tools can still read host credentials (`~/.pi/agent/auth.json`, `~/.ssh`, `~/.aws`, `~/.config/gh`), write outside its workspace or through escaping symlinks, tamper with `<worktree>/.git` or `<repo>/.git/hooks` before host git teardown runs, or exfiltrate workspace contents over the network. In addition, background runs execute in-process via Pi's SDK (`createAgentSession`) and previously inherited host `process.env` directly without per-run `BRL_SCRATCH` isolation.

Milestone 2 of #684 introduces a pluggable `SandboxBackend` contract and a Tier 1 OS execution sandbox (`sandbox: "os"`) backed by Linux `bwrap` (bubblewrap) and macOS `sandbox-exec` (Seatbelt), enforced uniformly through swapped Pi tool operations across both foreground and background runs.

Signed brief: `briefs/os-execution-sandbox.md`.

## Decision

### D1. Public API, config default, presets, and menu surface

- Add call-level and preset fields `sandbox?: "none" | "os"` (default `"none"`), `sandboxNetwork?: boolean` (default `false`), and `sandboxReadOnlyPaths?: string[]` across all dispatch shapes (`single`, `tasks`, `chain`, `graph`).
- Add `sandbox: SandboxMode` to `SubagentState.config` (persisted/restored/reset, default `"none"`), expose `/brl-subagent sandbox` (reserved in `RESERVED_COMMAND_NAMES`), and add the 18th config menu row (`"Set Execution Sandbox"`, updating `menu-config-items.test.ts` and `tui-format.test.ts`).
- Precedence matches existing controls: explicit call param > preset > `state.config.sandbox` > `"none"`.

### D2. Read-only `.git` containment + hardened host git

- Block writes to `.git` (both linked-worktree `<worktree>/.git` pointer files and `<repo>/.git` directories) in swapped file operations (`src/sandbox-fs.ts`) and in OS sandbox profiles (`bwrap --ro-bind` overlays / Seatbelt `(deny file-write* ...)`). Subagents retain read-only git inspection (`git status`, `git diff`, `git log`); the host remains the sole commit owner.
- Prefix host `execGit` calls in `src/git.ts` with `GIT_HARDENED_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false"]` so host git teardown and inspection never execute repository-local hooks or fsmonitor helpers even if tampered with on an unsandboxed run.

### D3. Background `BRL_SCRATCH` and allowlisted env parity for all background runs

- Attach `createBackgroundEnvExtensionFactory` (`spawnHook`) to **all** unsandboxed (`sandbox: "none"`) background runs in `src/session-manager.ts`, replacing inherited `process.env` with `getSafeEnv({ BRL_SCRATCH })` plus safe `PI_*` session metadata without mutating host `process.env`. Sandboxed (`sandbox: "os"`) runs enforce the same allowlist inside `createOsSandboxBackend().createBashSpawnHook()` and `bwrap --clearenv`.

### D4. Extension and MCP isolation under `sandbox: "os"`

- Foreground `sandbox: "os"` passes `--no-extensions --no-mcp -e <pkg>/src/sandbox-extension.ts` (and `-e <resolvedGuardPath>` when `brl-subagent.backgroundGuard` is configured, maintaining guard parity per D9).
- Background `sandbox: "os"` passes `noExtensions: true`, `noSkills: true`, `disabledBuiltinExtensions: ["mcp"]`, and loads the internal sandbox extension in-memory via `DefaultResourceLoader({ extensionFactories })` (plus `additionalExtensionPaths: [guardPath]` when configured).

### D5. Worktree coupling, writable roots, and network policy

- `sandbox: "os"` composes orthogonally with any `gitMode` (`none`, `branch`, `worktree`).
- Writable roots are strictly `[effectiveCwd, runScratchDir]` (plus a private `--tmpfs /tmp` in `bwrap` and a run-private temp directory under Seatbelt).
- `worktreeShare` symlink targets are automatically admitted read-only; network egress is disabled by default (`--unshare-net` / `(deny network*)`) and controlled by boolean `sandboxNetwork`. Per-domain allowlist proxying is deferred to Milestone 3; ADR 0033 kept the policy boolean-only and Docker maps it to `--network=none` by default, so per-domain allowlist proxying remains deferred.

### D6. Fail-closed preflight boundary across all sources

- `probeOsSandbox()` locates the platform binary (`bwrap` on Linux, `/usr/bin/sandbox-exec` on macOS) and runs a cached live smoke probe. Unsupported platforms (Windows), missing binaries, or failed probes (e.g., disabled unprivileged user namespaces) fail closed pre-spawn for **every** source (`params.sandbox`, preset, and `state.config.sandbox`) before any run record, agent record, worktree, or scratch directory is created. Never silently downgrade to `"none"`.

### D7. Strict read containment, contained `grep`/`find`, and `sandboxReadOnlyPaths`

- File tools (`read`, `write`, `edit`, `ls`, `find`, `grep`) canonicalize targets through `realpath` and permit reads only under `[effectiveCwd, runScratchDir]`, `worktreeShare` targets, and resolved `sandboxReadOnlyPaths`.
- A hard credential denylist (`~/.pi/agent/auth.json`, `~/.pi/agent/sessions`, `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.config/gcloud`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.docker`, `~/.kube`) **always** wins — both in file-tool checks and in OS sandbox overlays (`--tmpfs` for directories, `--ro-bind /dev/null` for files; Seatbelt `(deny file-read* ...)`).
- `grep` executes `rg` and `find` executes `fd` (with a strictly contained pure-Node fallback when `fd` is absent) inside `backend.execBinary(...)`.
- Call/preset `sandboxReadOnlyPaths` fail closed on missing or denied paths; project-manifest `package.json` `brl-subagent.sandboxReadOnlyPaths` warns and skips missing or denied entries fail-open while never admitting denied credentials.

### D8. Unified internal extension loading & manifest hygiene

- `src/sandbox-extension.ts` is shipped in `src/` but deliberately omitted from `package.json` `pi.extensions` so Pi never auto-discovers it.
- Background uses in-memory `extensionFactories` with fail-closed `verifySandboxExtensionLoaded(loader, expectToolOverrides)` executed **before** `prepareRunScratch` (preserving ADR 0029's F3 zero-artifact refusal invariant).
- Foreground writes a `0o600` JSON policy manifest at `<scratch-root>/sandbox/<runId>.json` (outside `<runScratchDir>` so the subagent cannot mutate its own policy), passes its path in `BRL_SANDBOX_POLICY`, strips `BRL_SANDBOX_POLICY` before child `bash` execution, and unlinks the manifest in `finally`.
- `registerSandboxTools` honors `noBuiltinTools: true` by skipping the 7 built-in tool overrides while keeping its `tool_call` verification marker.

### D9. Call-level batch granularity and retry fidelity

- `sandbox`, `sandboxNetwork`, and `sandboxReadOnlyPaths` are call-level parameters applying uniformly to all batch units (`tasks`, `chain`, `graph`).
- Sandbox fields are snapshotted in `originalParams`, restored in `resolveRetryParams`, and preserved on transport auto-retry (`terminal-notifier.ts` re-applies `run.sandbox === "os"` even for fan-out records).

### D10. Process-execution confinement and container `/tmp` mount allowlist

- Add `"sandbox-os.ts"` to `PROCESS_EXECUTION_MODULES` in `src/__tests__/architecture-rules.test.ts` (alongside `runner.ts` and `git.ts`), keeping all `node:child_process` usage confined to three audited modules.
- Record a narrow `ALLOWED_TMP_MOUNTS` exemption in `src/__tests__/no-temp-paths.test.ts` specifically for `src/sandbox-os.ts`'s `bwrap` container mount arguments (`"--tmpfs", "/tmp"`), which mask host `/tmp` inside the sandbox rather than writing host temp files.

## Alternatives rejected

- **Wrapping the entire child `pi` CLI process inside `bwrap --unshare-net`:** prevents Pi itself from reaching LLM provider APIs and reading `~/.pi/agent/auth.json` for authentication. Swapped tool operations let the model harness authenticate on the host while confining every tool call the subagent executes.
- **Allowing silent downgrade when `bwrap` / `sandbox-exec` is unavailable:** breaks security expectations when a caller or preset explicitly requests sandboxing; failing closed guarantees no run ever silently executes unsandboxed.
- **Exposing `sandbox` per item inside `tasks[]`/`chain[]`/`graph[]`:** complicates batch security guarantees and retry semantics without a clear use case; call-level posture keeps the security boundary uniform across a dispatch.
- **Permitting `.git` writes inside the sandbox:** allows a compromised subagent to plant `.git/hooks/*` or rewrite `<worktree>/.git` before host git teardown runs.

## Consequences

- Four new source modules land under `src/` (`sandbox-policy.ts`, `sandbox-fs.ts`, `sandbox-os.ts`, `sandbox-extension.ts`; `SRC_FILE_COUNT` 68 → 72).
- `sandbox: "os"` enforces kernel-level filesystem, `.git`, credential, env, and network containment across all modes on Linux (`bwrap`) and macOS (`sandbox-exec`), while failing closed on unsupported hosts.
- All background runs (including `sandbox: "none"`) gain per-run `BRL_SCRATCH` and allowlisted `getSafeEnv()` parity with foreground runs without racing on `process.env`.
- Completion wakes (`notify-completion.ts`) and `get_subagent_result` (`agent-tools.ts`) surface `Sandbox: os` only for sandboxed runs, leaving unsandboxed payloads byte-identical.
