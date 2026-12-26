# 0036. Durable Background Workflows & Worktree Chaining

- **Status:** Accepted
- **Date:** 2026-12-26
- **Issues:** #705 (Milestone 2)

## Context

Milestone 1 (ADR 0035) introduced typed output contracts (`outputSchema` / `structuredOutput`). However, `chain` and `graph` remained foreground-only, in-memory, and excluded from `gitMode: "worktree"` and `dryRun: true` (deferred in ADR 0031 / ADR 0033). A conductor crash mid-pipeline lost all completed work, and running multi-step work sequentially via individual background dispatches burned conductor turns purely as glue code.

## Decision

- **D1. Explicit `background: true` for workflows.** Omitted `background` on `chain` and `graph` stays foreground so existing blocking callers keep 100% backward-compatible behavior. Explicit `background: true` launches a durable background workflow and returns a `workflowId` immediately.
- **D2. Four-tool public surface.** Keeps the existing four registered tools: `get_subagent_result` and `stop_subagent` accept optional `workflowId` (exact ID or unique 8+ hex prefix, failing closed on ambiguity) alongside optional `agent_id`; `delegate_task` gains `resumeWorkflowId` (mirroring `retryRunId`). Interrupted workflows also surface in the boot recovery notice and `/brl-subagent retry` with abandon support.
- **D3. Uniform per-node worktree chaining & deterministic multi-parent DAG joins.** Every node in a worktree-enabled `chain` or `graph` runs in its own ephemeral linked worktree branched from the upstream node's commit SHA (`baseRef`). For multi-parent DAG joins on the same `repoRoot`, the join worktree branches from the first parent (sorted deterministically by node ID) and runs hardened 3-way `git merge --no-edit` (`-c core.hooksPath=/dev/null -c core.fsmonitor=false`) of remaining parents in deterministic ID order, failing closed (`git merge --abort`, removing the empty join worktree/branch, leaving every parent branch intact) on any conflict.
- **D4. Intermediate branch pruning & `dryRun: true` on `chain`/`graph`.** Intermediate non-leaf nodes settle with `keep-branch` while the pipeline executes. Once terminal leaf(s) settle cleanly, intermediate non-leaf branches are pruned automatically; on failure, conflict, or stop, furthest completed/failed branches are preserved so no work is lost. `dryRun: true` is unlocked on `chain` and `graph`, unconditionally discarding all intermediate and leaf branches and worktrees on completion, failure, abort, stop, and crash-abandon while surfacing terminal leaf `diffFiles`.
- **D5. Structured output interpolation.** Bare `{previous}` / `{<id>}` substitutes pretty-printed `structuredOutput` JSON when present (falling back to final assistant text when absent). Dot-path interpolation (`{previous.verdict}`, `{<id>.findings.0.file}`) renders primitives raw and objects/arrays as JSON.
- **D6. Fail-closed missing dot-path.** A missing dot-path (or absent `structuredOutput`) fails the downstream node pre-spawn with an actionable error naming the missing path and available top-level keys — never passing literal placeholders to a subagent.
- **D7. Failure propagation & resume eligibility.** In `graph`, failing nodes mark transitive dependents `skipped` while allowing independent sibling branches to complete before emitting the single terminal conductor wake. `resumeWorkflowId` accepts both `interrupted` and `failed` workflows, skipping already-`completed` checkpoints and re-running failed/interrupted/skipped/pending nodes.
- **D8. Concurrency & live Policy-as-Code re-evaluation.** Wave execution throttles in-flight nodes to effective `maxConcurrency` (`min(policy.maxConcurrency, state.config.maxParallel)`) and refuses pre-spawn only when `activeSubagents >= maxConcurrency` leaves zero capacity to start wave 1. Every `resumeWorkflowId` re-evaluates live Policy-as-Code (ADR 0034) fresh for all remaining non-`completed` nodes. `shapeAllows` in `src/policy-eval.ts` lifts the `chain`/`graph` worktree exclusion so `requiredGitModeForWrites: "worktree"` now composes with `chain` and `graph`.

## Storage, Wake, and Recovery Contract

- **Durable checkpoint store (`src/workflow-store.ts`):** `WorkflowRecord` (v1) is written atomically at mode `0o600` via `writeFileAtomicSync` under `<scratch-root>/workflows/<workflowId>.json` (`WORKFLOWS_DIR = "workflows"` in `src/scratch-root.ts` / `src/scratch-spawn.ts`). Records persist dispatch snapshots, `ProcessOwner`, DAG topology, per-node status, `attempts`, `agentId`, `finalOutput`, `structuredOutput`, `workBranch`, `commitSha`, `repoRoot`, `gitDiff`, `diffFiles`, `worktreeOutcome`, error metadata, and `usage`.
- **Single terminal wake:** Background workflow children carry `workflowId`, causing `src/terminal-notifier.ts` to silence per-child completion wakes and individual transport retries. `src/workflow-runner.ts` advances waves internally and emits one `subagent-completion` wake when the workflow reaches a terminal state (`completed` / `failed` / `stopped`), honoring `completionNotify`.
- **Boot recovery & abandon (`src/boot-recovery.ts`, `src/recovery-surface.ts`, `src/tui.ts`):** On startup, `reconcileWorkflowsAtBoot` scans `<scratch-root>/workflows/*.json` for `status === "running"` records whose owner is provably dead (`classifyOwner` via `/proc`), marks in-flight nodes and the workflow `interrupted` while retaining completed checkpoints and work branches, and surfaces them in the boot recovery notice (byte-identical when no interrupted workflows exist). `abandonWorkflow` cleans up recorded worktrees, deletes all branches when `dispatch.dryRun === true` (preserving non-dry-run completed branches per ADR 0031), pre-claims wakes so no completion message fires, and marks the workflow `stopped`.

## Consequences

- Closes the ADR 0031 and ADR 0033 deferrals for `chain`/`graph` worktree isolation and `dryRun`.
- Adds `src/workflow-store.ts`, `src/workflow-interpolate.ts`, and `src/workflow-runner.ts`, keeping zero new runtime npm dependencies and preserving existing single/parallel/foreground autonomous behavior unchanged.
