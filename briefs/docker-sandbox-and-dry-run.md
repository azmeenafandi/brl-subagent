# Brief: Docker Tier 2 Sandbox + Dry-Run Mode — Milestone 3 (#684)

Slug: `docker-sandbox-and-dry-run` · Issue: #684 (Milestone 3) · Risk class: C1 (multi-unit, backend + preview mode) · Audited base: `dev` (`21e440f`)

## Want

> "Let's go into discussion mode. The next milestone for issue #684 is Milestone 3. Please do a recon on the current codebase to get ground truth on how to implement Milestone 3. For areas where are genuinely more than one genuine design choice that requires maintainer decision, grill me on it. Present questions hierarchically where the highest level decisions should be asked first. If a subsequent question can be answered based on an earlier direction choice, do not ask it again. Only ask questions that are consequentially significant towards a solid happy path. You should continue grilling me until the frontier is clearly established."
> — the maintainer, 2026-12-21

> "Agree with the shared understanding. Proceed with the brief, also comment on issue #684 regarding this shared understanding so that external agents can refer to it."
> — the maintainer, 2026-12-21

Deliver Milestone 3 of epic #684: a Docker-backed Tier 2 execution sandbox (`sandbox: "docker"`) plus a `dryRun: true` preview mode that executes in a disposable worktree, captures a structured diff, and unconditionally discards it — resolving `.development/AUDIT.md` #19.

## Facts

- `SandboxTier` is currently `"os"` only (`src/sandbox-policy.ts:33`); the manifest validator hardcodes `v.tier === "os"` (`src/sandbox-policy.ts:438`).
- `SandboxPolicy` fields are `version`, `runId`, `tier`, `cwd`, `runScratchDir`, `writableRoots`, `readOnlyRoots`, `readOnlyGitPaths`, `deniedPaths`, `network`, `noBuiltinTools`, `env` (`src/sandbox-policy.ts:65-88`); `SandboxBackend` exposes `tier`, `policy`, `createRead/Write/Edit/Ls/Find/BashOperations()`, `createBashSpawnHook()`, `execBinary()`, `dispose?()` (`src/sandbox-policy.ts:90-108`).
- `resolveSandboxPolicy` takes `runId`, `tier`, `cwd`, `runScratchDir`, `repoRoot?`, `projectRoot?`, `sharedLinks?`, `explicitReadOnlyPaths?`, `projectReadOnlyPaths?`, `network?`, `noBuiltinTools?`, `envOverrides?`, `homeDir?`, `log?` and returns `{ ok: true, policy, warnings }` or `{ ok: false, error }` (`src/sandbox-policy.ts:270-293`, implementation `:330-402`).
- `createOsSandboxBackend` (`src/sandbox-os.ts:365-603`) reuses shared host-side `createSandbox*Operations` from `src/sandbox-fs.ts`, runs `/bin/sh -c` and `fd` through `execBinary`, and handles `bwrap`/`sandbox-exec` process launch; `grep` (`rg --json`) is wired outside the backend via `backend.execBinary` (`src/sandbox-extension.ts:85-223`).
- Foreground loads the backend inside the child from the `BRL_SANDBOX_POLICY` manifest (`src/sandbox-extension.ts:438-452` currently always calls `createOsSandboxBackend`); `runner.ts` resolves policy and writes the manifest (`src/runner.ts:1428`, `:1440-1498`, `:1560`).
- Background creates the backend in-process (`src/session-manager.ts:2140`) after loading a lazy inline extension and verifying it fail-closed (`src/session-manager.ts:2064-2100`, `:2123-2139`).
- Hardcoded `=== "os"` / `sandbox: "os" as const` handling exists across `runner.ts`, `session-manager.ts`, `delegate-handler.ts`, `background-pipeline.ts`, `mode-runners.ts`, `unit-run.ts`, `history.ts` (recon `m3-recon`, 2026-12-21).
- Public surface pins: `SANDBOX_MODES`/`isSandboxMode` (`src/types.ts:283-288`), schema union (`src/schema.ts:251-278`), preset mapper rejects any mode other than `"os"`/`"none"` (`src/presets.ts:145`), `KNOWN_DELEGATE_KEYS`/`snapshotOriginalParams` (`src/params.ts:61-62`, `:116-119`), `resolveSandboxMode` precedence (`src/params.ts:557-565`), preflight `invalidSandboxRejection` / `validateSandboxPreflight` (`src/prelude.ts:267-307`), TUI sandbox items/menu (`src/tui.ts:217-230`, `src/tui-format.ts:494-496`), command completion (`src/commands.ts:91`, `:107`), state default/persist/reset (`src/state.ts:290`, `:317`, `:394`, `:752`).
- Worktree lifecycle already has `prepareWorktreeRun` (`src/worktree-lifecycle.ts:289`), `prepareSettle` (`:533-619`), `finishNonMergeTeardown` (`:665-731`), `auto-merge` (`:733-809`), and `captureDiff`/`captureWorkingDiff`/`commitAll` (`src/git.ts:302-316`, `:568+`, `:529-566`). Worktree mode supports single, foreground parallel `tasks`, and background fan-out; `chain`/`graph` reject it (issue #684 M1 acceptance, ADR 0031).
- No `dryRun`/`dry_run` feature code exists anywhere in `src/`, presets, README, or AGENT.md (recon `m3-recon`, 2026-12-21); `.development/AUDIT.md:248-251` records weakness #19 (no dry-run/preview mode); `briefs/ephemeral-git-worktrees.md:38` noted `diff-and-discard` as M3's dry-run primitive but no `dryRun` flag exists.
- Host/dependency reality (recon `m3-recon`, 2026-12-21): `package.json` has no runtime `dependencies`; `node_modules/@earendil-works/` has no `gondolin`; `command -v docker` and `command -v podman` both fail; `/var/run/docker.sock`, `/run/docker.sock`, `/run/podman/podman.sock` do not exist; `bwrap` exists at `/usr/sbin/bwrap` (bubblewrap 0.12.0).
- Test/ratchet surface: `src/__tests__/sandbox-wiring.test.ts:547` currently asserts `invalidSandboxRejection("docker")` is invalid; `architecture-rules.test.ts:50-51` pins `PROCESS_EXECUTION_MODULES = {runner.ts, git.ts, sandbox-os.ts}`; `import-convention.test.ts:47` pins `SRC_FILE_COUNT = 72`; `registration-surface.test.ts` pins a byte-for-byte fixture; `retry-pins.test.ts`, `menu-config-items.test.ts`, `tui-format.test.ts`, `project-flags.test.ts:258-266` pin additional surfaces; next ADR number is `0033` (docs-decisions counts 32 ADRs).

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Tier 2 backend scope | Docker backend first; keep the generic `SandboxBackend` seam so gondolin can be added later without caller/preset changes | Neither runtime is installed here; Docker needs no new npm dependency and has the smaller, mockable protocol surface. Gondolin's package/API is unverified and unavailable in the dependency tree |
| Public API selection | Add `"docker"` to the `sandbox` enum: `sandbox: "none" \| "os" \| "docker"` across schema, presets, config, `/brl-subagent sandbox`, selector, preflight, records/retries | One explicit control per M2's design; existing `"none"`/`"os"` callers unchanged; preflight/policy/backend all key off one field |
| Container lifecycle | Ephemeral container per command (`docker run --rm`) for each `execBinary` call | Mirrors M2's fresh-sandbox-per-exec model; no long-lived container identity, leak cleanup, or persistent attack surface; crash leaves nothing running |
| Image source | Caller/config must name the image explicitly; no default image and no implicit pull; fail closed pre-spawn if config, daemon, or local image is unavailable | Avoids surprise network pulls and an implied toolchain; preflight can validate before any run/worktree/scratch artifact exists |
| Image configuration | `brl-subagent.sandboxDockerImage` in the project's `package.json`, overridable by `BRL_SANDBOX_DOCKER_IMAGE`; fail closed if neither is set | Operator-owned infrastructure rather than a model-chosen parameter; matches existing project-flags pattern (`backgroundGuard`, `worktreeShare`, `sandboxReadOnlyPaths`); env covers manifest-less directories/CI |
| Enforcement split | File tools (`read`/`write`/`edit`/`ls`) stay host-side via shared `sandbox-fs` realpath containment; `bash`, `find` (`fd`), and `grep` (`rg`) execute inside the container via `execBinary` | Reuses the tested cross-backend containment layer; containers cover the arbitrary-command/search-binary escape surface; avoids duplicating filesystem operations over exec |
| Container path layout | Bind mounts at identical absolute host paths for cwd/worktree, run scratch, read-only roots, and read-only `.git` paths; no path-translation layer | Keeps host-path file tools and container paths consistent; avoids brittle bidirectional translation of args, outputs, symlinks, `BRL_SCRATCH`, and `.git` pointer contents |
| `dryRun` vs sandbox | Orthogonal: `dryRun` does not imply or require a sandbox; it inherits the resolved `sandbox` setting (including `"none"`) | `sandbox` governs containment; `dryRun` governs preview/discard. Worktree isolation already keeps the host checkout/branches clean; avoids host-dependent implicit tiers |
| `dryRun` vs `gitMode` and dispatch shapes | `dryRun: true` resolves `gitMode: "worktree"` (overriding config default); explicit call-level `gitMode: "none" \| "branch"` is rejected pre-spawn; `chain`/`graph` remain rejected as unsupported worktree shapes | One-flag convenience without silently overriding an explicit caller conflict; preserves ADR 0031's deferred chain/graph worktree boundary |
| Dry-run diff surface | Reuse structured `FileDiff[]` (`parseDiff`) in the run's details/wake with existing worktree diff surfacing and bounded/truncated output; no new persisted artifact file | Machine-readable without a new artifact/retention convention; consistent with existing worktree diff surfacing and testable |
| Network policy | Boolean only: `sandboxNetwork: false` → `--network=none`, `true` → Docker default bridge; per-domain allowlist proxying stays deferred | Matches issue #684 Milestone 3 acceptance; avoids proxy/TLS/DNS subsystem inside this milestone; keeps OS and Docker semantics uniform |
| Container runtime defaults | Run as host uid:gid, `--tmpfs /tmp`, mount only policy roots (writable roots RW; read-only roots, `worktreeShare`, `sandboxReadOnlyPaths`, and `.git` paths RO); never mount credential denylist paths | Prevents root-owned artifacts breaking host teardown; preserves M2's `.git`/credential/RO policy semantics; keeps container exposure minimal |
| `dryRun` lifetime and failure behavior | Call-level only; overrides any `worktreePolicy` to unconditional discard; captures whatever diff exists and discards even on failure/abort | Preview must never leave a branch, worktree, or host change behind; a failed dry-run still yields useful captured changes |
| Testing and verification | Contract suite runs against a fake/mock Docker executor; a live Docker test is gated on Docker availability (skipped on this host, like live `bwrap`); fail-closed preflight tested without a daemon | Keeps CI deterministic where Docker is absent while preserving real-runtime verification where available |
| Documentation scope | Add ADR `0033` for Docker Tier 2 + dry-run; update README, AGENT.md, `.development/ARCHITECTURE.md`, CHANGELOG, and ADR 0032's network-allowlist deferral note | Repo gates require docs/ADR updates; keeps the deferred allowlist explicit |

## Implementation sketch

1. **Shared types/policy/config surface** — extend `SandboxTier` to `"os" | "docker"` (manifest validator/version as needed); add `dockerImage` resolution (`brl-subagent.sandboxDockerImage` + env override) and `sandbox: "docker"` across `types.ts`, `schema.ts`, `presets.ts`, `params.ts`, `state.ts`, `prelude.ts`, `commands.ts`, `tui.ts`, `tui-format.ts`, `mode-runners.ts`, `delegate-handler.ts`, `background-pipeline.ts`, `unit-run.ts`, `history.ts`, and dispatch preflight.
2. **Docker backend module (`src/sandbox-docker.ts`)** — `probeDockerSandbox()` fail-closed daemon/image/local checks and cached preflight; ephemeral `docker run --rm` argv builder (same-path binds, RO policy/`.git` mounts, credential deny enforcement, `--network=none`, `--tmpfs /tmp`, host uid:gid, allowlisted env); `createDockerSandboxBackend(policy)` implementing the existing `SandboxBackend` contract via `execBinary` + shared `sandbox-fs` operations; `dispose` no-op.
3. **Backend wiring** — select `createOsSandboxBackend` vs `createDockerSandboxBackend` from `policy.tier` in `sandbox-extension.ts` (foreground child) and `session-manager.ts` (background); update `PROCESS_EXECUTION_MODULES` for the new process-executing module; `prelude.ts` preflight dispatch by sandbox mode.
4. **`dryRun` feature** — call-level schema/param/validation threading, worktree-forcing resolution, explicit-conflict rejection, unconditional diff-and-discard teardown override, structured diff capture/details/wake/TUI surfacing, run record markers, retry snapshot/pins.
5. **Tests + falsifiers + docs** — contract suite generic over backends, fake docker executor tests, preflight fail-closed tests, dry-run worktree/discard/diff tests, updated fixtures/pins, ADR 0033, README/AGENT/ARCHITECTURE/CHANGELOG.

## Done / acceptance

- `sandbox: "docker"` with an explicit image runs `bash`/`find`/`grep` in an ephemeral `docker run --rm` container mounting only policy roots at identical host paths; file tools retain `sandbox-fs` containment; `.git` and credential paths remain protected; `sandboxNetwork` maps to `--network=none` by default.
- Missing config/daemon/image fails closed pre-spawn with no run record, worktree, or scratch artifact and never silently downgrades to `"none"`.
- `dryRun: true` selects a disposable worktree, captures a bounded structured diff in the result/wake, and unconditionally discards the worktree, branch, and changes — on success, failure, and abort — leaving the host repository/branches clean.
- `dryRun: true` rejects explicit `gitMode: "none" | "branch"` and `chain`/`graph` pre-spawn; it composes with `sandbox: "none" | "os" | "docker"`.
- All repo gates pass: `npm run typecheck`, `npm run check:imports`, docs guards, vocabulary, changelog, test budget, and `npx vitest run`.

## Falsifiers

1. **Silent downgrade:** `sandbox: "docker"` with missing `brl-subagent.sandboxDockerImage`/env, missing Docker binary/daemon, or missing local image executes unsandboxed or leaves a dangling `running` row instead of refusing pre-spawn.
2. **Sandbox escape:** Under `sandbox: "docker"`, a subagent via file tools or `bash` writes outside the mounted policy roots (directly or via symlink), modifies `.git`/host hooks, reads a host credential path, or completes an outbound connection with `sandboxNetwork: false`.
3. **Dry-run leak:** `dryRun: true` leaves any branch, worktree, commit, or tracked/untracked change on the host, or fails to return the captured structured diff.
4. **Lifecycle leak:** A crash, abort, or failed dry-run leaves a running container or an orphan worktree/branch behind.
5. **Tool-path divergence:** A path accepted by host-side file tools is not visible at the same path inside the container, or a container mount exposes a path outside the resolved policy roots.

confirmed: 2026-12-21 by azmeen
