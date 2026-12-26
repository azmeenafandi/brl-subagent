# 0034. Declarative Policy-as-Code (Two-Tier Monotonic Pre-Spawn Governance)

- **Status:** Accepted
- **Date:** 2026-12-25
- **Issues:** #704

## Context

Operator and repository guardrails were scattered across fail-open `package.json` flags (`src/project-flags.ts`), session config (`src/state.ts`), and presets (`src/presets.ts`). A host operator could not mandate minimum isolation, forbid sandbox networking, or cap spend/timeouts/models in a way callers, presets, or cloned repositories could not weaken, and `package.json` flags were intentionally fail-open and Node-specific — the wrong trust boundary for security/governance policy.

Milestone 1 delivered the policy core and pre-spawn wiring; Milestone 2 delivered the inspection surface, falsifier tests, and documentation. The decisions below are authoritative for both milestones.

## Decision

### Milestone 1 — Policy core and pre-spawn wiring

- **D1. Discovery and freshness.** Policy is re-read fresh on every dispatch (no session cache). Host/operator tier: `<agentDir>/brl-subagent/policy.json` (respecting `PI_CODING_AGENT_DIR`). Repo tier: `<repoRoot>/.pi/brl-subagent/policy.json`, anchored at `getRepoRoot(targetCwd) ?? targetCwd` so subdirectories cannot bypass it and non-Node repositories are supported. Policy stays separate from fail-open `package.json` `project-flags.ts`.
- **D2. Filesystem trust checks.** Repo policy uses `O_NOFOLLOW`, requires a regular file resolving inside `repoRoot` (`0o644` allowed for git checkouts). Host policy allows dotfile symlinks (Nix/Stow) only when the resolved target is a regular file owned by the current UID or root with no group/world write bits. Absent file is unconstrained for that tier; present unreadable, untrusted, symlink-escaping, unknown-version, or schema-invalid file fails closed pre-spawn naming the tier and path.
- **D3. Strict v1 schema.** Require `"version": 1` and fail closed on any unknown top-level key (catching typos such as `"minSandox"`). Flat ceilings plus write-capability qualifiers: `minSandbox`, `minSandboxForWrites`, `allowSandboxNetwork`, `requiredGitModeForWrites`, `allowedGitModes`, `deniedGitModes`, `allowedModels`, `deniedModels`, `allowedTools`, `deniedTools`, `maxTimeoutMs`, `maxCostUsd`, `maxConcurrency`, `maxDepth`.
- **D4. Monotonic two-tier merge.** Host sets hard floors/ceilings; repo may only tighten: `max` sandbox tier (`none < os < docker`), `allowSandboxNetwork = host && repo`, `requiredGitModeForWrites` preferring `worktree`, `min` numeric ceilings, allowlist intersection, denylist union. Every effective rule retains `"host" | "repo"` provenance.
- **D5. Omitted vs. explicit boundary.** Call params and presets are explicit (a policy conflict is a hard refusal naming the tier and rule). `state.config` acts as session defaults that policy tightens/floors transparently without refusing.
- **D6. Tool ceilings and write-capability order.** When `tools` is omitted, policy narrows Pi's default toolset automatically; an explicit `tools` requesting a disallowed tool refuses pre-spawn. Evaluation narrows tools first, computes `hasWriteCapability` (`write`/`edit`/`bash` in the resolved effective toolset, matching `src/validate.ts`), then applies write-qualified floors (`minSandboxForWrites`, `requiredGitModeForWrites`).
- **D7. Model matching and resource cap mapping.** Models match case-insensitively by exact `provider/id` or `provider/*`. `maxCostUsd` tightens `sessionCostLimit`; `maxDepth` tightens `maxSubagentDepth`; `maxTimeoutMs` clamps omitted timeouts (including the 30-minute background default) and refuses explicit over-ceiling timeouts.
- **D8. Concurrency across foreground vs. background.** Foreground queues behind `min(config.maxParallel, policy.maxConcurrency)` (treating `0` as unlimited). Background refuses pre-spawn when `activeBackground + batchSize > maxConcurrency`.
- **D9. Retry fidelity.** Policy-tightened effective values are recorded on `SubagentRun.policy`; `originalParams` keeps the caller's declared params; live policy is re-evaluated on `retryRunId` and transport auto-retry.
- **Wiring.** Policy evaluates before sandbox and worktree preflight so adopted `sandbox`/`gitMode` values flow through full fail-closed preflight. Batch units evaluate against their own `unitCwd` policy/toolset/model in the pre-pass; any violation rejects the whole batch with zero spawns or artifacts. Enforcement covers foreground single, batch `tasks`/`chain`/`graph`, background single and fan-out, and retry/transport-retry. Zero behavior change when no policy files exist.

### Milestone 2 — Inspection surface, surfacing, and documentation

- **Inspection command and menu row.** `/brl-subagent policy` is added to the command completions/handler table and `RESERVED_COMMAND_NAMES`. It opens a read-only modal (`showLinesModal(ctx, "Effective Policy", …)`) backed by a pure formatter in `src/policy-snapshot.ts`, loading policy fresh from `ctx.cwd` and displaying both tier paths with presence, effective merged ceilings with `[host]`/`[repo]` provenance, or the exact fail-closed error, tier, and path when invalid. The config menu gains its 19th row, **View Effective Policy**, whose description is a live summary token (`None`, `Active (N rules)`, or `Invalid`).
- **No preflight change.** `preflightCheck()` in `src/preflight.ts` stays untouched; `loadDispatchPolicy` already runs earlier on every dispatch path.
- **Result and wake surfacing.** Applied policy rules surface in `get_subagent_result` (mirrored onto the persisted background agent record) and background completion wakes (`details.policyApplied` plus a `Policy applied: …` summary line) only when the run's policy has applied rules. No-policy and un-tightened payloads stay byte-identical, matching the `Sandbox: os`/`docker` precedent.
- **Documentation.** This ADR, `README.md`, `AGENT.md`, and `CHANGELOG.md` document the two-tier paths, v1 schema, monotonic ceilings, omitted-default adoption vs. explicit-conflict refusal, and `/brl-subagent policy`.

## Alternatives rejected

- **Reading policy from `package.json` / JS evaluation:** inherits the fail-open packaging boundary, excludes non-Node repositories, and widens the trust surface.
- **Allowing the repo tier to loosen host policy:** a cloned repository could weaken operator isolation; monotonic tightening is the security invariant.
- **Runtime per-`tool_call` rule matching or a scripting policy engine in v1:** adds open-ended attack surface and complexity; flat pre-spawn JSON ceilings cover v1.
- **Silently clamping explicit conflicts:** hides a caller/preset mismatch; explicit conflicts refuse loudly pre-spawn with tier + rule attribution, while omitted/session-default fields adopt transparently.

## Consequences

- Adds no runtime dependencies and no new `src/` module; `policy.ts` remains the public facade over schema, loader, merge, evaluator, and snapshot formatting. *(Update 2026-12-26: #704 actually added `src/policy.ts` plus `policy-schema.ts`, `policy-loader.ts`, `policy-merge.ts`, `policy-eval.ts`, and `policy-snapshot.ts`; the public facade is `policy.ts`.)*
- Fail-open `package.json` flags (`processChecks`, `backgroundGuard`, `worktreeShare`, `sandboxReadOnlyPaths`, `sandboxDockerImage`) remain unchanged.
- With neither policy file present, every dispatch, result, and wake payload remains byte-identical to prior behavior.
