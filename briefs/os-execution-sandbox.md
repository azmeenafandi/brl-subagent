# Brief: Swapped-Operations OS Execution Sandbox — Milestone 2 (#684)

Slug: `os-execution-sandbox` · Issue: #684 (Milestone 2) · Risk class: C1 (multi-unit, 3 sequential PRs targeting `dev`) · Audited base: `dev` (`5fa911e`)

## Want

> "In this conversation you will be helping me plan and implement Milestone 2 in issue #684. Examine the codebase and pre-plan what's to be done. Once you have a clear implementation idea, identify areas that you need to grill me on for maintainer decisions. Structure the grilling questions to ask architecture decisions and key design decisions up front. Skip answers that you can infer having one solid answer based on the codebase. Continue grilling until the frontier is established."
> — the maintainer, 2026-12-20

Deliver Milestone 2 of epic #684: a pluggable `SandboxBackend` contract with a Tier 1 OS execution sandbox (`sandbox: "os"`, Linux `bwrap` and macOS `sandbox-exec` Seatbelt) enforced via swapped Pi tool operations across both foreground (`src/runner.ts`) and background (`src/session-manager.ts`) runs, closing `.git`/host-credential/network escape paths while also giving all background runs per-run allowlisted env and `BRL_SCRATCH` parity via `spawnHook`.

## Facts

- `@earendil-works/pi-coding-agent` (`^1.10.0`) exports `createReadToolDefinition`, `createWriteToolDefinition`, `createEditToolDefinition`, `createBashToolDefinition`, `createGrepToolDefinition`, `createFindToolDefinition`, `createLsToolDefinition`, `createLocalBashOperations`, and their `*Operations` + `BashSpawnHook` interfaces.
- `AgentSession._refreshToolRegistry` lets extension-registered tools (`pi.registerTool`) override built-in tools by name while respecting `tools` allowlists and `excludeTools`. Under `noTools: "builtin"` (`--no-builtin-tools`), Pi still activates extension tools (`includeAllExtensionTools: true`), so the sandbox extension must skip built-in overrides when `noBuiltinTools: true`.
- `DefaultResourceLoader` supports `noExtensions: true`, `disabledBuiltinExtensions: ["mcp"]`, `extensionFactories`, and `additionalExtensionPaths`; Pi CLI supports `--no-extensions`, `--no-mcp`, and `-e <path>`.
- `src/session-manager.ts:2061` notes that background SDK sessions currently inherit host `process.env` and lack per-run `BRL_SCRATCH`; `createBashToolDefinition(..., { spawnHook })` runs per-command before `operations.exec`, enabling race-free allowlisted env injection without mutating `process.env`.
- `src/runner.ts:1463-1480` already builds a filtered environment via `getSafeEnv` (`src/sanitize.ts`) and injects `BRL_SCRATCH` (`src/scratch-spawn.ts`).
- Linked git worktrees store a writable `<worktree>/.git` pointer file pointing to `<main-repo>/.git/worktrees/<id>`; if tampered inside a sandbox, host-side teardown (`src/git.ts`) could execute `core.hooksPath` or `core.fsmonitor` on the host unless `.git` is read-only and host git passes `-c core.hooksPath=/dev/null -c core.fsmonitor=false`.
- Enforced CI ratchets verified at `5fa911e`:
  - `src/__tests__/architecture-rules.test.ts:51` pins `PROCESS_EXECUTION_MODULES = new Set(["runner.ts", "git.ts"])` — adding `"sandbox-os.ts"` requires ADR 0032 justification.
  - `src/__tests__/import-convention.test.ts:47` pins `SRC_FILE_COUNT = 68`.
  - `src/__tests__/project-flags.test.ts` ratchets `PROCESS_CHECK_KEYS` in `src/project-flags.ts:40`.
  - `src/__tests__/menu-config-items.test.ts:38-56` pins the 17 config menu rows.
  - `src/index.ts` (`_ResolveInputCoverage`), `src/__tests__/per-step-model.test.ts` (`KNOWN_DELEGATE_KEYS`), `src/__tests__/retry-pins.test.ts` (`RESOLVE_KEYS`/`SEED`), and `fixtures/registration-surface-876bb5d.json` pin the schema/retry surface.
  - `scripts/docs-arch.mjs --check`, `scripts/docs-decisions.mjs --check`, `scripts/check-vocabulary.mjs`, `scripts/check-changelog.mjs --branch dev`, and `scripts/check-test-budget.mjs` (`120 + 2 × max(Δsource, 0)` flow rule and 90 s wall ceiling). Next ADR number is `0032`.

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Public API, config & menu surface (D1) | Add `sandbox: "none" \| "os"`, `sandboxNetwork?: boolean` (default `false`), and `sandboxReadOnlyPaths?: string[]` at call level and on `SubagentPreset`, plus `sandbox` on `SubagentState.config` (default `"none"`). Support all execution modes (`single`, `tasks`, `chain`, `graph`). Add `/brl-subagent sandbox` command and config menu row (`menu-config-items.test.ts` 17 → 18 rows) | Gives callers, presets, and session defaults a uniform sandbox surface across every mode while keeping M3 backends (`gondolin`/`docker`) additive |
| `.git` protection model (D2) | Read-only `.git` + hardened host git: block writes to `.git` (both `<worktree>/.git` pointer file and `<repo>/.git` dir) in file ops and OS sandbox (`bwrap --ro-bind` / Seatbelt `(deny file-write* ...)`), and prefix host-side `src/git.ts` commands with `-c core.hooksPath=/dev/null -c core.fsmonitor=false` | Keeps read-only `git status`/`diff`/`log` working inside sandboxed tasks while closing both `.git/hooks` writes and `.git` pointer-file hijacking of host teardown |
| Background env & `BRL_SCRATCH` scope (D3) | Apply allowlisted env (`getSafeEnv`) + per-run `BRL_SCRATCH` via `spawnHook` to **ALL** background runs (even when `sandbox: "none"`) | Restores parity with foreground `runner.ts`, eliminates background `process.env` secret leakage to `bash`, and resolves the background `BRL_SCRATCH` gap everywhere |
| Extension & MCP isolation boundary (D4) | Under `sandbox: "os"`, pass `--no-extensions --no-mcp -e <sandbox-ext>` in foreground and `disabledBuiltinExtensions: ["mcp"]` (with `noExtensions: true`) in background; continue loading `brl-subagent.backgroundGuard` when configured | Prevents arbitrary user/project extensions and host-side built-in MCP servers from bypassing swapped-operations tool sandboxing |
| Worktree coupling & network policy (D5) | Allow `sandbox: "os"` with any `gitMode` (`none`, `branch`, `worktree`); writable roots = `[effectiveCwd, runScratchDir]` (+ private `--tmpfs /tmp` in `bwrap`), auto-allowing `worktreeShare` targets read-only; expose boolean `sandboxNetwork` (default `false`; domain allowlist proxy deferred to M3) | Decouples OS sandboxing from git repositories, keeps `worktreeShare` dependencies readable without host write exposure, and matches kernel-level `bwrap --unshare-net` / Seatbelt network semantics |
| Fail-closed preflight for all sources (D6) | Fail closed pre-spawn for **all** sources (explicit call param, preset, and `SubagentState.config.sandbox`) whenever `bwrap`/`sandbox-exec` is absent, fails its live smoke probe, or on unsupported platforms (Windows) | Enforces the epic non-goal of never silently downgrading a requested security boundary |
| File-tool reads, `grep`/`find` & extra RO mounts (D7) | Strict `realpath`-verified file-tool read containment (`[effectiveCwd, runScratchDir]` + `worktreeShare` targets + `sandboxReadOnlyPaths`) with hard credential denylist always winning; execute `grep` (`rg`) and `find` (`fd`, with contained Node fallback when `fd` is absent) inside `bwrap`/Seatbelt; expose `sandboxReadOnlyPaths` on both call/preset params (fail-closed) and `package.json` `brl-subagent.sandboxReadOnlyPaths` (fail-open warn+skip, never admitting denied credentials) | Eliminates host read leaks through file tools and search binaries while preserving ergonomic read-only mounts for project/caller dependencies |
| Unified extension wiring (D8) | Share one `registerSandboxTools(pi, backend)` helper: background uses `DefaultResourceLoader` `extensionFactories` (in-memory, zero temp manifest, verified via `loader.getExtensions()`); foreground uses `-e <pkg>/src/sandbox-extension.ts` + a `0o600` per-run policy manifest at `<scratch-root>/sandbox/<runId>.json` (outside `<runScratchDir>`, passed via `BRL_SANDBOX_POLICY`, stripped before `bash`, unlinked on settle) | Guarantees identical tool override logic across both execution surfaces without temp-file races in background or manifest exposure inside `<runScratchDir>` |
| Guard parity, batch granularity & retry fidelity (D9) | Keep `sandbox`, `sandboxNetwork`, and `sandboxReadOnlyPaths` call-level only (like `gitMode`, applying uniformly to batch units); pass `-e <resolvedGuardPath>` in foreground `sandbox: "os"` when `brl-subagent.backgroundGuard` is configured; persist sandbox fields in `originalParams` for `retryRunId` and transport auto-retry fidelity (ADR 0009) | Preserves uniform security posture across batch units, aligns foreground/background guard enforcement, and honors retry fidelity |
| PR slicing & process confinement (D10) | Add `"sandbox-os.ts"` to `PROCESS_EXECUTION_MODULES` (ADR 0032); deliver via signed brief PR + 3 sequential PR units targeting `dev` | Keeps process spawning audited in one dedicated module and keeps every PR independently mergeable within test budget |

## Implementation units

1. **Unit 1 — Core `SandboxBackend`, Containment, OS Backend & Git Hardening (zero dispatch behavior change):**
   - `src/sandbox-policy.ts`: `SandboxBackend` / `SandboxPolicy` types, canonical credential denylist, policy resolver/validator, atomic `0o600` manifest writer/reader/cleaner under `<scratch-root>/sandbox/<runId>.json`.
   - `src/sandbox-fs.ts`: pure-`fs` `realpathSync` + `lstatSync` ancestor-walk containment validator, `.git` write blocker, `ReadOperations`/`WriteOperations`/`EditOperations`/`LsOperations`, and contained pure-Node `FindOperations.glob` fallback.
   - `src/sandbox-os.ts`: Tier 1 OS `SandboxBackend` — cached live smoke preflight (`bwrap` on Linux, `sandbox-exec` on macOS, fail-closed on unsupported OS), `buildBwrapArgs` (`--ro-bind / /`, `--bind` writable roots, `--ro-bind` `.git`, credential `--tmpfs`/`/dev/null` masks, `--unshare-net`, `--die-with-parent`, `--clearenv` + allowlisted `--setenv`), `buildSeatbeltProfile` (SBPL `(version 1)`), `BashOperations` + `spawnHook`, and `execSandboxedBinary` for `rg`/`fd`.
   - `src/project-flags.ts`: add `"sandboxReadOnlyPaths"` to `PROCESS_CHECK_KEYS` + `readSandboxReadOnlyPaths`.
   - `src/scratch-root.ts` + `src/scratch-spawn.ts`: `SANDBOX_DIR = "sandbox"`, `sandboxManifestPath`, `ensureSandboxManifestParent`, redirect-aware `prepareSandboxManifestParent`.
   - `src/git.ts`: harden host git commands with `-c core.hooksPath=/dev/null -c core.fsmonitor=false`.
   - Ratchets: `architecture-rules.test.ts` (`PROCESS_EXECUTION_MODULES` += `"sandbox-os.ts"`), `import-convention.test.ts` (`68 → 71`), `project-flags.test.ts`.
2. **Unit 2 — Internal Sandbox Extension, Background `spawnHook` Env Parity & Dispatch/Schema/Menu Wiring:**
   - `src/sandbox-extension.ts`: shared `registerSandboxTools(pi, backend)` (honoring `noBuiltinTools`), `createSandboxExtensionFactory`, foreground `-e` default export reading `BRL_SANDBOX_POLICY`, `createBackgroundEnvExtensionFactory` for `sandbox: "none"` background env/`BRL_SCRATCH` parity, and `verifySandboxExtensionLoaded`.
   - `src/types.ts`, `src/schema.ts`, `src/params.ts`, `src/state.ts`, `src/presets.ts`, `src/history.ts`, `src/index.ts`, `src/prelude.ts`, `src/commands.ts`, `src/tui.ts`: `SandboxMode`, `isSandboxMode`, `sandbox`/`sandboxNetwork`/`sandboxReadOnlyPaths` schema/params/presets/state/retry, fail-closed preflight across all modes & sources, `/brl-subagent sandbox` command & config menu row.
   - `src/session-manager.ts`, `src/background-pipeline.ts`: wire `spawnHook` allowlisted env + `BRL_SCRATCH` on all background runs; under `sandbox: "os"`, disable built-in MCP, attach `createSandboxExtensionFactory(backend)`, verify loaded pre-`createAgentSession`, auto-allow `worktreeShare` targets RO, carry through `scheduleTransportRetry`.
   - `src/runner.ts`, `src/delegate-handler.ts`, `src/mode-runners.ts`: under `sandbox: "os"`, write/clean `0o600` manifest, pass `--no-extensions --no-mcp -e <sandbox-extension.ts>` (+ `-e <guardPath>` when configured) and `BRL_SANDBOX_POLICY`, wire across single, `tasks`, `chain`, and `graph`.
   - Ratchets: `import-convention.test.ts` (`71 → 72`), `menu-config-items.test.ts` (17 → 18), `retry-pins.test.ts`, `per-step-model.test.ts`, `fixtures/registration-surface-876bb5d.json`.
3. **Unit 3 — Surfaces, Negative-Control Falsifiers, ADR `0032` & Docs:**
   - `src/notify-completion.ts`, `src/agent-tools.ts`, `src/tui.ts`, `src/tui-format.ts`: surface `sandbox` on run records, completion wakes, `get_subagent_result`, and TUI.
   - `src/__tests__/sandbox-falsifiers.test.ts`: F1–F4 negative-control escape & fail-closed falsifiers (real `bwrap` execution when functional on host or when `BRL_TEST_REQUIRE_BWRAP=1`, plus unconditional file-tool/manifest/argv/SBPL/preflight falsifiers).
   - `.development/decisions/0032-os-execution-sandbox.md`, `README.md`, `AGENT.md`, `.development/ARCHITECTURE.md` (`npm run docs:arch`, `npm run docs:decisions`), `CHANGELOG.md`.

## Done / acceptance

- `sandbox: "os"` enforces filesystem containment, `.git` write protection, masked host credentials, and disabled network egress (`sandboxNetwork: false` default) across both foreground (`src/runner.ts`) and background (`src/session-manager.ts`) runs across single, `tasks`, `chain`, and `graph` modes via the shared `SandboxBackend`.
- All background `bash` runs (both `sandbox: "none"` and `sandbox: "os"`) receive allowlisted env + per-run `BRL_SCRATCH` via `spawnHook` without mutating host `process.env`.
- `.git` (including `<worktree>/.git` and `<main-repo>/.git/hooks`) cannot be modified inside a sandboxed run, and host-side `src/git.ts` ignores `core.hooksPath` and `core.fsmonitor`.
- Missing or unusable OS sandbox binary (`bwrap`/`sandbox-exec`) or unsupported OS fails closed pre-spawn for explicit, preset, and config-default `sandbox: "os"` with zero dangling run rows.
- All repo gates pass across every PR: `npm run typecheck`, `npm run check:imports`, `node scripts/check-vocabulary.mjs`, `node scripts/docs-arch.mjs --check`, `node scripts/docs-decisions.mjs --check`, `npx vitest run`, and `node scripts/check-test-budget.mjs --flow`.

## Falsifiers

1. **Workspace & symlink escape:** Under `sandbox: "os"`, either file tools (`read`/`write`/`edit`/`ls`/`grep`/`find`) or `bash` writes outside `[effectiveCwd, runScratchDir]` (directly or through a symlink) or reads an unmounted host path outside allowed roots.
2. **`.git` & host teardown escape:** Under `sandbox: "os"`, a subagent modifies `<worktree>/.git` or `<main-repo>/.git/hooks/*`, or host teardown executes a repo-configured `core.hooksPath`/`core.fsmonitor`.
3. **Credential, env & network leak:** Under `sandbox: "os"`, a subagent reads host credential paths (`$HOME/.pi/agent/auth.json`, `$HOME/.ssh`, etc.) or completes an outbound TCP/HTTP connection with `sandboxNetwork: false`; or a background `bash` run (`sandbox: "none"` or `"os"`) lacks per-run `BRL_SCRATCH` or sees non-allowlisted host secrets.
4. **Silent downgrade:** Requesting `sandbox: "os"` (via call param, preset, or `SubagentState.config`) when `bwrap`/`sandbox-exec` is missing or fails its live smoke probe executes unsandboxed or leaves a dangling `running` row instead of refusing pre-spawn.

confirmed: 2026-12-20 by azmeen
