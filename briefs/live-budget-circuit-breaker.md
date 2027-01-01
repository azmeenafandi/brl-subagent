# Brief — Live mid-run cost and token circuit breaker (#737)

**Risk class: C1** — state, concurrency, teardown, and persistence.
Ship shape: **one C1 PR** targeting `dev` (the runtime-governance series 1/4).

## Recon

Rule 13 artifact — `recon.sh` runs on the cockpit graph (2026-12-31, tree `6dfc823`). Graph gaps recorded:
`AbortController` is a host built-in, not an indexed project symbol (not a gap in project coverage);
`maxRunCostUsd` / `maxTokens` are absent from the index by design (new fields, not yet implemented).

### `recon.sh gateSessionCost --grep`

```
## Recon (Rule 13 — codegraph @ 0aef0ed)
- target: `gateSessionCost`
- callers(gateSessionCost):
  - 7 caller(s)
  - src/mode-prologue.ts:108 (runModePrologue)
  - src/delegate-handler.ts:1044 (prepareForeground)
  - src/background-pipeline.ts:1099 (spawnBackgroundRun)
  - src/background-pipeline.ts:268 (runBackgroundFanOut)
  - src/background-pipeline.ts:1 (background-pipeline.ts)
  - src/delegate-handler.ts:1 (delegate-handler.ts)
  - src/mode-prologue.ts:1 (mode-prologue.ts)
- impact(gateSessionCost, depth 2):
  - 23 affected symbols across 13 files
  - files: src/prelude.ts, src/mode-prologue.ts, src/__tests__/mode-prologue-unit.test.ts, src/mode-runners.ts, src/workflow-runner.ts, src/delegate-handler.ts, src/background-pipeline.ts, src/__tests__/background-pipeline-boundary.test.ts …
- grep delta: 13 raw hits for `gateSessionCost` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh parseSubagentLine --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `parseSubagentLine`
- callers(parseSubagentLine):
  - 4 caller(s)
  - src/runner.ts:1396 (runSubagent)
  - src/__tests__/runner.test.ts:1 (runner.test.ts)
  - src/__tests__/streaming-sentinel.test.ts:1 (streaming-sentinel.test.ts)
  - src/__tests__/runner.test.ts:295 (feed)
- impact(parseSubagentLine, depth 2):
  - 22 affected symbols across 11 files
  - files: src/runner.ts, src/__tests__/runner.test.ts, src/__tests__/streaming-sentinel.test.ts, src/__tests__/sandbox-wiring.test.ts, src/__tests__/output-contract-runner.test.ts, src/__tests__/engineering-bar.test.ts, src/mode-runners.ts, src/__tests__/scratch-spawn.test.ts …
- grep delta: 68 raw hits for `parseSubagentLine` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh recordSessionUsage --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `recordSessionUsage`
- callers(recordSessionUsage):
  - 4 caller(s)
  - src/session-manager.ts:3840 (onSettleFault)
  - src/session-manager.ts:3333 (markTerminalBestEffort)
  - src/session-manager.ts:3623 (onSettled)
  - src/session-manager.ts:3269 (finalizeAbortedRun)
- impact(recordSessionUsage, depth 2):
  - 6 affected symbols across 1 files
  - files: src/session-manager.ts
- grep delta: 6 raw hits for `recordSessionUsage` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh attachAbortHandler --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `attachAbortHandler`
- callers(attachAbortHandler):
  - 1 caller(s)
  - src/runner.ts:1396 (runSubagent)
- impact(attachAbortHandler, depth 2):
  - 21 affected symbols across 11 files
  - files: src/runner.ts, src/__tests__/runner.test.ts, src/__tests__/sandbox-wiring.test.ts, src/__tests__/streaming-sentinel.test.ts, src/__tests__/output-contract-runner.test.ts, src/__tests__/engineering-bar.test.ts, src/mode-runners.ts, src/__tests__/scratch-spawn.test.ts …
- grep delta: 4 raw hits for `attachAbortHandler` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/state.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0aef0ed)
- target: `src/state.ts` (file: src/state.ts)
- impact(state.ts, depth 2):
  - 106 affected symbols across 106 files
  - files: src/state.ts, src/__tests__/background-default.test.ts, src/__tests__/circuit.test.ts, src/__tests__/concurrency-drain.test.ts, src/__tests__/cost.test.ts, src/__tests__/dangling-row.test.ts, src/__tests__/dashboard-panels.test.ts, src/__tests__/dry-run.test.ts …
- affected(src/state.ts):
  - 103 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 2414 raw hits for `state` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/runner.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0aef0ed)
- target: `src/runner.ts` (file: src/runner.ts)
- impact(runner.ts, depth 2):
  - 77 affected symbols across 77 files
  - files: src/runner.ts, src/__tests__/empty-tools-442.test.ts, src/__tests__/empty-tools-child-442.test.ts, src/__tests__/empty-tools-propagation-442.test.ts, src/__tests__/engineering-bar.test.ts, src/__tests__/output-contract-runner.test.ts, src/__tests__/recovery.test.ts, src/__tests__/runner.test.ts …
- affected(src/runner.ts):
  - 80 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 298 raw hits for `runner` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/session-manager.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0aef0ed)
- target: `src/session-manager.ts` (file: src/session-manager.ts)
- impact(session-manager.ts, depth 2):
  - 67 affected symbols across 67 files
  - files: src/session-manager.ts, .development/investigations/repro/issue-449/repro.test.ts, src/__tests__/atomic-write.test.ts, src/__tests__/background-guard.test.ts, src/__tests__/background-session-persistence.test.ts, src/__tests__/branch-headstate-refusal.test.ts, src/__tests__/branch-lock-convoy.test.ts, src/__tests__/dry-run.test.ts …
- affected(src/session-manager.ts):
  - 67 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 239 raw hits for `session-manager` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/workflow-runner.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/workflow-runner.ts` (file: src/workflow-runner.ts)
- impact(workflow-runner.ts, depth 2):
  - 37 affected symbols across 37 files
  - files: src/workflow-runner.ts, src/__tests__/workflow-runner.test.ts, src/delegate-handler.ts, src/__tests__/agent-guidance.test.ts, src/__tests__/s5-factories.test.ts, src/__tests__/s6-seams.test.ts, src/__tests__/s6-trace.test.ts, src/index.ts …
- affected(src/workflow-runner.ts):
  - 35 test file(s)
  - src/__tests__/recovery-boot-notice.test.ts …
- grep delta: 8 raw hits for `workflow-runner` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/transport-retry.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/transport-retry.ts` (file: src/transport-retry.ts)
- impact(transport-retry.ts, depth 2):
  - 46 affected symbols across 46 files
  - files: src/transport-retry.ts, src/__tests__/dispatch-preflight.test.ts, src/__tests__/session-manager.test.ts, src/__tests__/terminal-listener-lifecycle.test.ts, src/__tests__/thinking-level-443.test.ts, src/__tests__/transport-auto-retry.test.ts, src/__tests__/types.test.ts, src/notify-completion.ts …
- affected(src/transport-retry.ts):
  - 73 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 15 raw hits for `transport-retry` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/unit-params.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/unit-params.ts` (file: src/unit-params.ts)
- impact(unit-params.ts, depth 2):
  - 12 affected symbols across 12 files
  - files: src/unit-params.ts, src/__tests__/chain-parallel.test.ts, src/__tests__/output-contract-wiring.test.ts, src/__tests__/unit-params.test.ts, src/background-pipeline.ts, src/__tests__/background-pipeline-boundary.test.ts, src/delegate-handler.ts, src/index.ts …
- affected(src/unit-params.ts):
  - 39 test file(s)
  - src/__tests__/mode-runners-boundary.test.ts …
- grep delta: 12 raw hits for `unit-params` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/schema.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/schema.ts` (file: src/schema.ts)
- impact(schema.ts, depth 2):
  - 137 affected symbols across 137 files
  - files: src/schema.ts, src/__tests__/per-step-model.test.ts, src/__tests__/registration-surface.test.ts, src/__tests__/s5-factories.test.ts, src/__tests__/thinking-level-443.test.ts, src/delegate-handler.ts, src/__tests__/agent-guidance.test.ts, src/__tests__/s6-seams.test.ts …
- affected(src/schema.ts):
  - 138 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 332 raw hits for `schema` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/types.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/types.ts` (file: src/types.ts)
- impact(types.ts, depth 2):
  - 192 affected symbols across 192 files
  - files: src/types.ts, src/__tests__/background-default.test.ts, src/__tests__/background-pipeline-boundary.test.ts, … (139 test files)
- grep delta: 229 raw hits for `types` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/params.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/params.ts` (file: src/params.ts)
- impact(params.ts, depth 2):
  - 62 affected symbols across 62 files
  - files: src/params.ts, src/__tests__/background-default.test.ts, … (87 test files)
- grep delta: 903 raw hits for `params` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/policy-eval.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/policy-eval.ts` (file: src/policy-eval.ts)
- impact(policy-eval.ts, depth 2):
  - 15 affected symbols across 15 files
  - files: src/policy-eval.ts, src/policy.ts, src/__tests__/concurrency-drain.test.ts, src/__tests__/policy.test.ts, src/agent-tools.ts, src/background-pipeline.ts, src/concurrency.ts, src/delegate-handler.ts …
- affected(src/policy-eval.ts):
  - 138 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 4 raw hits for `policy-eval` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/presets.ts --grep`

```
## Recon (Rule 13 — codegraph @ 6dfc823)
- target: `src/presets.ts` (file: src/presets.ts)
- impact(presets.ts, depth 2):
  - 75 affected symbols across 75 files
  - files: src/presets.ts, src/__tests__/conductor-guardrails.test.ts, src/__tests__/loader.test.ts, src/__tests__/menu-preset-parity.test.ts, src/__tests__/menu-tier.test.ts, src/__tests__/output-contract-wiring.test.ts, src/__tests__/preset-model.test.ts, src/__tests__/presets-files.test.ts …
- affected(src/presets.ts):
  - 95 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts …
- grep delta: 205 raw hits for `presets` (incl. comments/strings) — record what grep added or the graph missed
```

## Want

> "Please get an implementer to work on issue #737."
> — the maintainer, 2026-12-31.

> "A runaway subagent (or concurrent fan-out) can therefore burn far past `sessionCostLimit` / `policy.maxCostUsd` before settling."
> — issue #737, Context / Evidence.

Issue #737 is the settled design; the brief records the facts the settled design depends on, the exact contract it must satisfy, and the falsifiers that prove it.

## Facts

Sources: `recon.sh` (Rule 13 artifact above, 2026-12-31), `codegraph_explore` (2026-12-31, `dev @ 6dfc823`), and targeted
source reads of the named symbols/modules. References are symbolic (symbol + module).

| # | Fact | Source |
|---|---|---|
| F1 | `gateSessionCost` in `src/prelude.ts` is the single pre-spawn cost gate: it estimates `perTaskEstimate × units` (fallback `$0.05`/unit when `state.config.perTaskCostEstimate` is unset/0), takes the tighter of `state.config.sessionCostLimit` and Policy v1 `maxCostUsd` via `effectiveSessionCostLimit` (`src/policy-eval.ts`), and rejects when `state.getSessionTotalCost(ctx) + estimate > limit`. Config `0` means unlimited. | codegraph_explore, `recon.sh gateSessionCost` |
| F2 | `SessionState.getSessionTotalCost` in `src/state.ts` sums `r.cost ?? 0` over `getLogicalRunEntries(ctx)`; `getLogicalRunEntries` calls `cleanupRuns(readRunEntries(ctx), maxHistoryEntries)`, so **settled spend is history-capped** (default `MAX_RUN_HISTORY_ENTRIES` = 500 plus the configured cap). `SessionState.checkCostLimit` uses `getSessionTotalCost` and returns `false` when `sessionCostLimit === 0`. Run `cost` is recorded on settlement (`finalizeRunRecord` foreground; `recordSessionUsage` background); `readRunEntries` holds the uncapped raw store. | codegraph_explore, probe of `getSessionTotalCost` (plan critique 2026-12-31), `recon.sh src/state.ts` |
| F3 | `SessionState` in `src/state.ts` holds config, counters, `subagentSessions: Map<string, LiveSubagent>`, `activeSubagents`, and the concurrency queue. It has **no** live in-flight cost/token map and **no** active-run abort-callback registry; `LiveSubagent.usage` tracks only input/output token counts for the monitor. `cleanupSessionState` (`src/index.ts`) and `SessionState.reset()` are the session lifecycle clears; the new maps/registry must join them. | codegraph_explore, source reads, `recon.sh src/state.ts` |
| F4 | Foreground `runSubagent` in `src/runner.ts` spawns a child process, receives an optional caller `AbortSignal` and `runId`, and drives `parseSubagentLine` per stdout line. `parseSubagentLine` calls `accumulateUsage(result.usage, msg.usage)` on assistant `message_end` and pushes every `message_end` / `tool_result_end` message into `result.messages`; **settled** foreground spend is derived from `usageGroupsFrom(result.messages)` at `state.persistSettledRun(...)`, which folds assistant **and `toolResult` usage** (`foldMessageUsage`). Live `accumulateUsage` therefore misses `toolResult` spend. `attachAbortHandler` (`src/runner.ts`) attaches to the caller signal, stamps `SUBAGENT_ABORTED_MESSAGE` / `errorCategory: "aborted"`, and escalates through `escalateKill` (`src/kill-escalation.ts`: SIGTERM → grace → SIGKILL). | codegraph_explore, source reads, `recon.sh parseSubagentLine`, `recon.sh attachAbortHandler` |
| F5 | Background `spawnBackgroundSession` in `src/session-manager.ts` creates an SDK `AgentSession` and calls `session.prompt(wrapTask(params.task))`. It never calls `session.subscribe(...)` (`rg subscribe src/session-manager.ts` → none). `recordSessionUsage` / `terminalUsageGroups` use `usageGroupsFromSession(session.messages, childEntries(), run.model)`, which folds **four** sources: assistant messages, `toolResult` usage, `type: "usage"` entries, and `compaction`/`branch_summary` usage — only at settlement (`onSettled`, `onSettleFault`, `finalizeAbortedRun`, `markTerminalBestEffort` — per `recon.sh recordSessionUsage`). Live assistant-only accounting would under-count tool/compaction spend. | `recon.sh recordSessionUsage`, `rg`, source reads |
| F6 | The pi SDK exposes `AgentSession.subscribe(listener)` (`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts`) returning an unsubscribe function; `AgentSessionEvent` includes `message_end` (assistant and toolResult messages), `entry_appended` (covers `type: "usage"` and compaction/branch-summary entries), `compaction_end`, and `agent_settled`. The same session type exposes `session.abort(): Promise<void>`, already used by the deadline handler and `stopAgent` in `src/session-manager.ts`. | SDK type inspection |
| F7 | `src/session-manager.ts` currently imports no `SessionState`; background spawns are reached through `createBackgroundPipeline` (`src/background-pipeline.ts`), which has `state` from its `RuntimeContext` and calls `spawnBackgroundSession` through its injected `loadSessionManager` loader in `startBackgroundAgent`. Foreground call sites (`src/delegate-handler.ts`, `src/mode-runners.ts`) also hold `state`. | codegraph_explore, source reads |
| F8 | `ErrorCategory` (`src/types.ts`) has no `budget_exceeded`. `classifyError` preserves `schema_violation` first, then classifies by stopReason/message/stderr; `isAbortedRun` treats `stopReason`/`errorCategory`/legacy `originalParams.errorCategory` = `"aborted"` as non-failure for SLA; `computeSLAMetrics` (`src/metrics.ts`) reads `errorCategoryBreakdown` from `run.originalParams?.errorCategory` (legacy field) and excludes `isAbortedRun` runs from the failure tally. The finalize paths stamp `originalParams.errorCategory`, so a budget category must reach both fields and stay out of the aborted bucket. | codegraph_explore, source reads |
| F9 | `isTransportFailure` (`src/transport-retry.ts`) requires `status === "failed"`, category `"exit_error"` (or legacy `originalParams.errorCategory`), and a transport signature; `schema_violation` is explicitly excluded. `isTransportRetryable` additionally requires `attempt ?? 1 === 1` and `originalParams.background === true`. A new non-`exit_error` category like `budget_exceeded` does not auto-retry today, but the issue requires an explicit guarantee and a regression test. | codegraph_explore, source reads |
| F10 | `snapshotOriginalParams` (`src/params.ts`) writes a fixed field set typed by `SnapshotParams` (`src/types.ts`); `resolveRetryParams` (`src/history.ts`) rebuilds the retry parameter bag from explicit params over `run.originalParams`. Neither carries `maxRunCostUsd` / `maxTokens` (fields do not exist yet). ADR 0009 requires retry fidelity for declared execution-shape fields. | codegraph_explore, ADR 0009, source reads |
| F11 | `src/schema.ts` declares call-level params and shared per-unit fields (`STEP_TAIL_FIELDS`) for `chain[]`, `tasks[]`, `graph[]`; `KNOWN_DELEGATE_KEYS` (`src/params.ts`) is ratcheted against the schema by tests; `SubTaskParams` / `GraphTask` (`src/types.ts`), `MergedSubTaskParams` / `mergeSubTaskParams` (`src/unit-params.ts`), `SubagentPreset` (`src/types.ts`), `PRESET_FIELD_MAPPERS` and `validatePreset` (`src/presets.ts`) are the per-unit/preset seams. No `maxRunCostUsd` exists anywhere; no `maxTokens` exists as a delegation/preset field (unrelated `maxTokens` literals exist in `src/__tests__/sdk-abort-contract.test.ts` and `src/__tests__/fixtures/tool-canary.ts`). | codegraph_explore (`maxRunCostUsd`: not in index), `rg`, `recon.sh` |
| F12 | Policy v1 (`src/policy-schema.ts`, ADR 0034 D3) is a strict flat schema (`version: 1`) that fails closed on unknown top-level keys; its cost ceiling is `maxCostUsd` (a session cap tightened onto `sessionCostLimit` by D7). Policy v2 is a separate schema bump (issue #739). | ADR 0034, codegraph_explore |
| F13 | `runWorkflowLoop` / `launchNode` (`src/workflow-runner.ts`) launch ready nodes while `!active.stopped` and capacity allows; `active.stopped` is the existing stop switch that prevents further launches, marks pending/running nodes `stopped`, and terminates the workflow as `stopped`. No budget-breach stop signal exists today. | codegraph_explore, source reads, `recon.sh src/workflow-runner.ts` |
| F14 | `src/__tests__/architecture-rules.test.ts` enforces runtime import rules (including allowed host module specifiers and no unbounded dependency edges); the issue's acceptance requires zero new runtime dependencies and the suite to stay green. `npm run docs:arch` regenerates the module map; AGENT.md and README.md are the documentation surfaces named by the issue. | source reads, `package.json` |
| F15 | Usage has provider-reported `totalTokens` (`node_modules/@earendil-works/pi-ai/dist/types.d.ts`), generally `input + output + cacheRead + cacheWrite` (e.g. `openai-completions`, `faux`). `accumulateUsage` currently sets `contextTokens` to the **latest** `totalTokens`, not a cumulative sum; `UsageStats` has no cumulative-total field. | SDK type/impl reads, source reads |
| F16 | The plan critic reported one existing targeted test failing during its run; the conductor reran `node scripts/require-executed.mjs -- src/__tests__/session-manager.test.ts -t 'aborts exactly once when the transcript write fails'` three times in the same worktree: `require-executed: 1 executed / 1 passed` each time (exit 0). Not reproduced; if it recurs during implementation, treat as a pre-existing flake to investigate (Rule 12). | conductor rerun 2026-12-31 |
| F17 | The SDK emits a `message_end` event for `toolResult` messages as well as assistant turns (agent-loop emits it; print mode forwards it), and `parseSubagentLine` already accepts any `message_end`. Foreground settlement currently derives the persisted footer groups via `usageGroupsFrom(result.messages)` (assistant + `toolResult`) but `finalizeRunRecord` sets `run.cost = result.usage.cost`, where `result.usage` was accumulated assistant-only. Foreground print mode also forwards subscribed entry/compaction events, while `parseSubagentLine` currently ignores them. | plan-critique probes 2026-12-31, source reads of `src/runner.ts` / `src/history.ts` |
| F18 | After compaction, the projected `session.messages` array drops older messages, while the raw session entries retain them. `usageGroupsFromSession` folds projected messages, `type: "usage"` entries and `compaction`/`branch_summary` entries, but ignores message entries in `childEntries()` — so both live and settled folds can undercount pre-compaction assistant spend. | plan-critique SDK SessionManager probe 2026-12-31, `src/runner.ts` source |
| F19 | Foreground `retryOnTimeout` re-enters `runSubagent` for a second attempt with the same `runId` and replaces `result` before terminal persistence (`delegate-handler`); a live entry cleared at the first attempt's end would lose attempt-1 spend. | plan-critique source check 2026-12-31, `src/delegate-handler.ts` |
| F20 | Policy is loaded per dispatch cwd (`loadDispatchPolicy(policyCwdForDispatch(...))`) and `effectiveSessionCostLimit(config, policy)` depends on that policy, so concurrent active runs in one session can carry different effective session limits. | plan-critique source check 2026-12-31, `src/prelude.ts` / `src/policy-eval.ts` |
| F21 | Background terminal snapshots (`finalizeRunEntry(..., { snapshot: true })`) carry `cost` and are later amended by the settle record; a frozen live entry plus a persisted snapshot would both contribute to a naive session total until amendment. | plan-critique source check 2026-12-31, `src/session-manager.ts` |

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| Assurance model | Fail-closed on budget breaches; zero new runtime dependencies | Preserves `architecture-rules.test.ts` and matches the existing fail-closed governance model |
| Session cap | Existing `sessionCostLimit` / Policy v1 `maxCostUsd`, summing **uncapped settled session spend + live in-flight spend** across all active foreground and background runs in the session, evaluated against the **tightest effective session limit across the current dispatch and every active in-flight run** | Closes the concurrent fan-out gap, the history-pruning gap, and the mixed-policy gap without a new knobs surface |
| Settled-spend accounting | The session-cap check sums the uncapped logical-run view (`readRunEntries` without the `maxHistoryEntries` display prune) plus the live in-flight map; `getSessionTotalCost` stays the settled read for existing consumers; a live entry is removed on settlement so a run's cost is counted once. For any run ID, the shared total counts **exactly one** representation: its live entry **or** its persisted terminal/logical run cost (not both). | A history cap must not hide an old settled run from a budget ceiling; display history and budget accounting stay separate; double-counting a snapshot and live entry would distort the cap |
| Per-run caps | New optional `maxRunCostUsd` (positive finite USD) and `maxTokens` (positive integer total tokens) on `delegate_task` params (`src/schema.ts`, per-unit `SubTask` overrides) and presets (`src/presets.ts`) | Lets a caller/preset bound one run independently; same validation standard as the session limit |
| Token accounting | `maxTokens` compares against **cumulative total tokens**: for every usage-bearing source the settled fold counts (assistant messages, `toolResult` usage, background `type: "usage"` entries, `compaction`/`branch_summary` usage), sum each record's finite non-negative `totalTokens` (fallback `input + output + cacheRead + cacheWrite` when `totalTokens` is absent/invalid). `contextTokens` stays the last-turn context size and is never the cap counter. | F15: `contextTokens` is last-turn only; cumulative `totalTokens` matches the provider's own total and the settled cost fold |
| Policy v2 deferral | Policy-file ceilings for `maxRunCostUsd` and `maxTokens` wait for the single Policy v2 schema bump (Issue 3/4); Policy v1 (`version: 1`, ADR 0034) stays frozen here | Keeps v1's strict unknown-key fail-closed schema unchanged; avoids two schema migrations |
| Live usage sources | Foreground recomputes/updates cumulative usage on **every usage-bearing `message_end`** (assistant **and `toolResult`**; the SDK emits `message_end` for tool results too) and on `tool_result_end`, folding all billed sources the foreground stream carries (assistant, `toolResult`, `type: "usage"` entries, `compaction`/`branch_summary`); background recomputes/updates cumulative usage from the same four-source fold on subscribed `message_end`, `entry_appended`, `compaction_end`, and `agent_settled`. Live totals must equal the settled fold by construction, never assistant-only. | F4/F5/F17: settled foreground includes `toolResult` spend; background folds four sources; assistant-only live accounting under-counts, and tool-only spend could go unchecked until a later assistant turn |
| Accounting source of truth | One unified usage fold serves live and settled accounting, including **raw session entries**: message spend retained in raw entries after compaction is counted, while the current projected `session.messages` array is not double-counted against those entries (dedupe by entry/message identity or fold entries exclusively when present, with the projection fallback only for legacy sessions that lack entry records). Any billed source the foreground event stream does not emit must be documented as an explicit limitation, never silently dropped. | F18: projected messages lose pre-compaction spend while raw entries retain it; live and settled totals must agree and not under-count |
| Foreground settlement & timeout-retry carryover | Foreground run cost/tokens are derived from the unified fold (not assistant-only `result.usage.cost`), so clearing the live entry at settlement cannot make session spend fall. A run's live entry persists across an internal `retryOnTimeout` re-entry with the same run ID — attempt-1 spend carries into attempt 2 and the terminal settlement — and is cleared only at terminal settlement (or session cleanup). | F17/F19: `finalizeRunRecord` currently records assistant-only cost, and a timeout retry replaces `result`; either would let spend vanish or bypass a cumulative cap |
| Foreground breach action | Clean hard abort on the usage event that crosses the ceiling: internal per-run `AbortController` composed with the caller's `AbortSignal`, routed through `attachAbortHandler` / `src/kill-escalation.ts` (`SIGTERM → grace → SIGKILL`) | Same deterministic hard-abort contract as timeout/stop; no steering path for foreground subprocesses |
| Background breach action | Stamp terminal budget classification and persist a snapshot carrying the **observed breach cost/tokens**, then call `session.abort()`; persistence and abort are **independently contained** — a persistence failure never suppresses the abort, and a synchronous throw or rejected abort promise is logged and contained. On a successful snapshot write the live entry is cleared (the snapshot is now the run's one representation); if the snapshot write fails the live entry stays frozen (fail-closed). A later settle amendment replaces the snapshot cost, never adds to it. | Mirrors the existing deadline path (`ORDERING IS THE CONTRACT`, abort independent of bookkeeping); F21: a snapshot plus a frozen live entry must not both count |
| Invalid/missing usage | Non-finite/negative usage components contribute 0 with a warning; missing usage adds 0; caps trip only on observed breaches; settled usage stays authoritative. If an SDK session aborts but never settles, the persisted budget snapshot (or, if persistence failed, the frozen live entry) stands as the run's single terminal contribution until settlement or session cleanup/reset. | Avoids crashing the host or falsely aborting runs whose provider omits optional usage fields; a never-settling aborted run cannot silently free budget |
| Abort scope | Per-run breach (`maxRunCostUsd` / `maxTokens`) aborts **only the triggering run**. Session-cap breach (`sessionCostLimit` / policy `maxCostUsd` under the reconciled limit) aborts **all in-flight runs** in the session and halts remaining waves in durable background workflows (`src/workflow-runner.ts`) | A runaway single run must not kill healthy siblings; a session-wide ceiling is a session-wide stop |
| Latch / recovery lifecycle | No permanent cross-session latch: the session-cap check is derived from live data. While a breach holds, new spawns are rejected fail-closed. The per-workflow halt uses `active.stopped` and is deterministic. After all in-flight runs settle, the uncapped settled total governs: raising the limit above settled spend (or resetting the session) permits new spawns; otherwise pre-spawn rejects. `cleanupSessionState` and `SessionState.reset()` clear the live-spend map and abort-callback registry | The cap must recover when the operator raises the limit and must not leak state across sessions; a frozen live entry keeps an unsettled breach fail-closed |
| Terminal classification | Add dedicated `ErrorCategory` `"budget_exceeded"` in `src/types.ts`; `errorMessage` honestly names the tripped cap, observed spend/tokens, and limit. Preserve it through `classifyError`, `coherentFailureReason`, and the settle paths even when the SDK reports `stopReason: "aborted"`; `isAbortedRun` must return false for `budget_exceeded` and SLA/metrics must count it as a failure in the breakdown | Consumers can distinguish budget aborts from user aborts/timeouts; an aborted-induced stopReason must not hide the budget failure |
| Retry rule | `src/transport-retry.ts` must **never** auto-retry `budget_exceeded`: the `exit_error` class gate keeps it out (optionally also an explicit exclusion); a deterministic test pins `isTransportFailure`/`isTransportRetryable` false for a `budget_exceeded` record carrying a transport signature. The measured mutant widens the class gate to admit `budget_exceeded` (a mutant removing only a redundant explicit guard is equivalent, not a behavioral kill). `originalParams` retains declared `maxRunCostUsd` / `maxTokens` for explicit manual retry fidelity (ADR 0009). | Auto-retrying a budget breach would spend past the cap; a manual retry must keep the caller's declared caps; the test must kill a reachable mutant |
| Policy limit reconciliation | The shared session-cap check uses the minimum finite effective session limit across the current dispatch and all active in-flight runs' recorded effective limits; when a run settles its limit drops out and the reconciled limit may relax to the remaining active limits plus config. New dispatches evaluate against the reconciled limit. | F20: concurrent runs can load different cwd-scoped policies; checking only the emitting run's limit can miss a tighter active ceiling |

## Contract (what the implementation must satisfy)

1. **Types, schema, presets, validation.**
   - Add `"budget_exceeded"` to `ErrorCategory` (`src/types.ts`). Preserve an already-stamped `budget_exceeded` through `classifyError`/`coherentFailureReason` and terminal settlement even when `stopReason === "aborted"`; ensure `isAbortedRun` returns false for `budget_exceeded`, and that `computeSLAMetrics` counts it as a failure and in `errorCategoryBreakdown` (top-level and legacy `originalParams.errorCategory` both carry it).
   - Add optional `maxRunCostUsd` and `maxTokens` to call-level `delegate_task` params, per-unit `SubTaskParams` / `GraphTask` overrides (`chain[]`, `tasks[]`, `graph[]`), `SubagentPreset` frontmatter mapping/validation, and all resolution/merge/snapshot seams (`src/schema.ts`, `src/types.ts`, `src/params.ts` incl. `KNOWN_DELEGATE_KEYS` and `snapshotOriginalParams`, `src/unit-params.ts`, `src/presets.ts`).
   - Fail-closed validation: `maxRunCostUsd` must be a positive finite number; `maxTokens` must be a positive integer; reject invalid values for call-level, per-unit, and preset inputs before any spawn, naming the field. Update `resolveRetryParams` so declared caps survive an explicit manual retry; update the `retryRunId` description if needed.
   - Policy v1 remains frozen: no new keys in `policy.json` / `PolicyDocument`; the session cap uses `effectiveSessionCostLimit(config, policy)`.

2. **Live in-flight accounting (`src/state.ts`).**
   - Track per-run live `cost` and cumulative `tokens` in `SessionState`, keyed by run ID; clear the entry when the run settles (the settled record's cost takes over — never double-count).
   - Expose a shared session-cap check: uncapped settled logical-run spend (`readRunEntries` without the `maxHistoryEntries` prune) + live in-flight spend > the **reconciled tightest effective session limit** across the current dispatch and all active in-flight runs' recorded effective limits. When a run settles its limit drops out and the reconciled limit may relax. `gateSessionCost` (pre-spawn, including its per-unit estimate) and both live runners use this shared check. `getSessionTotalCost` stays the settled read for existing consumers; a run's cost appears once in every total.
   - Enforce **one representation per run ID**: the shared total counts either the live entry or the persisted terminal/logical run cost, never both. During settlement the settled record wins and the live entry is removed; a persisted budget snapshot carries the observed breach cost and becomes the one representation (so a never-settling aborted run stays counted); if the snapshot write fails, the live entry stays frozen at the breach values until settlement or `cleanupSessionState` / `state.reset()`. A settle amendment replaces the snapshot cost, never adds to it.
   - Maintain a registry of active-run abort callbacks keyed by run ID so a session-cap breach cleanly aborts every in-flight sibling; registration/removal is idempotent and safe under concurrent settle. Each live entry records the run's effective session limit for reconciliation.
   - `sessionCostLimit === 0` with no policy `maxCostUsd` and no per-run caps must be a zero-behavior-change path.

3. **Foreground mid-run enforcement (`src/runner.ts` + its call sites).**
   - Wire an internal per-run `AbortController` composed with the caller's `AbortSignal`; register it with the session live-spend registry.
   - Check after **every usage-bearing `message_end`** — assistant **and `toolResult`** (the SDK emits `message_end` for tool results; do not wait for a later assistant turn) — and on `tool_result_end`. Fold usage from all billed sources the foreground stream carries (assistant, `toolResult`, `type: "usage"` entries, `compaction`/`branch_summary`), using raw session entries where they preserve pre-compaction message spend and deduping against the current projected `session.messages` so nothing is counted twice; if a billed source is not emitted by the foreground stream, document it as a limitation rather than silently dropping it. Update live cost and cumulative total tokens, and check per-run (`maxRunCostUsd` / `maxTokens`) and session caps.
   - Derive foreground settled `run.cost` / tokens from the same unified fold (not assistant-only `result.usage.cost`), so clearing the live entry at settlement cannot make session spend fall.
   - A run's live entry persists across an internal `retryOnTimeout` re-entry with the same run ID: attempt-1 spend carries into attempt 2 and the terminal settlement; clear only at terminal settlement (or session cleanup).
   - On breach: stamp `errorCategory: "budget_exceeded"` with an `errorMessage` naming the tripped cap, observed value, and limit; abort through `attachAbortHandler` / `kill-escalation.ts`; ensure neither `attachAbortHandler` nor the `runSubagent` tail/classifier overwrites the budget stamp with `aborted`.
   - Make the check callable for session-cap breaches triggered by sibling runs; clear the run's live entry on every terminal settlement/abort/crash path.

4. **Background mid-run enforcement (`src/session-manager.ts`, `src/background-pipeline.ts`).**
   - Subscribe to `session.subscribe(...)` on background SDK sessions; on `message_end`, `entry_appended` (covers `type: "usage"` and compaction/branch-summary entries), `compaction_end`, and `agent_settled`, recompute cumulative usage from the unified four-source fold over raw session entries + projected messages with dedupe (so pre-compaction message spend is counted and the projection is never double-counted), update live cost/tokens and the monitor, and check both caps. Unsubscribe on settlement/abort/dispose.
   - On per-run or session-cap breach: stamp `"budget_exceeded"` with an honest message naming the tripped cap, observed value, and limit; persist a terminal budget snapshot carrying the observed breach cost/tokens **before** calling `session.abort()`; keep persistence and abort independently contained (persistence failure never suppresses the abort; sync throw or rejected `session.abort()` promise is logged/contained); clear the live entry only after the snapshot write succeeds (otherwise leave it frozen, fail-closed). Ensure `onSettled`/settle paths preserve `"budget_exceeded"` rather than collapsing it to `aborted`/generic failure, while existing deadline/stop paths stay unchanged, and the settle amendment replaces (never adds to) the snapshot cost.
   - Thread the merged per-run caps and the effective session limit from the dispatch surfaces (`BackgroundAgentSpawnRequest` / `spawnBackgroundSession`) into the background session and record the limit on its live entry for reconciliation; clear the run's live entry on every settle path.

5. **Session-cap cross-run abort and workflow halt.**
   - A session-cap breach under the reconciled limit aborts **all** in-flight foreground and background runs in the session with `"budget_exceeded"` and rejects new spawns while the breach holds.
   - Per-run breach aborts only the triggering run; siblings continue.
   - In `src/workflow-runner.ts`, stop launching subsequent waves/nodes when a session-cap breach trips (set the existing stop switch or an equivalent deterministic halt); a per-run breach fails only the affected node and its dependents as today.
   - `cleanupSessionState` and `state.reset()` clear the live-spend map and abort-callback registry; the latch is derived, so raising the limit above settled spend or resetting the session recovers without a stale flag.

6. **Retry and fidelity.**
   - `src/transport-retry.ts` never auto-retries `budget_exceeded`: keep the `exit_error` class gate (an explicit exclusion is optional defense-in-depth), plus a deterministic test that `isTransportFailure`/`isTransportRetryable` are false for a `budget_exceeded` record carrying a transport signature and no `scheduleTransportRetry` fires. The measured mutant widens the class gate to admit `budget_exceeded`; removing only a redundant explicit guard is an equivalent mutant, not a behavioral kill.
   - `originalParams` retains declared `maxRunCostUsd` / `maxTokens`; an explicit manual retry restores them (ADR 0009); omitted caps stay omitted.

7. **Docs and tests.**
   - Cover every pre-fix falsifier and regression control below with behavioral tests; include the non-assistant-source breach, the history-cap bypass, the persistence-failure abort, and the cumulative-token multi-turn case.
   - Update `AGENT.md`, `README.md`, and run `npm run docs:arch` if any new module is added.
   - `npm run typecheck`, `npx vitest run`, and `src/__tests__/architecture-rules.test.ts` pass with zero new runtime dependencies.

## Falsifiers and regression controls

**Pre-fix falsifiers — each must FAIL on the pre-fix tree and PASS on the fix:**

1. **Foreground per-run USD breach:** a foreground run whose cumulative cost crosses `maxRunCostUsd` is aborted immediately after the crossing event, settles `errorCategory: "budget_exceeded"` with accurate settled usage/cost, and its `errorMessage` names `maxRunCostUsd`, observed cost, and limit. (Pre-fix: run continues to completion.)
2. **Foreground per-run token breach:** same, crossing `maxTokens` on **cumulative** total tokens across multiple turns where each individual turn is below the cap. (Pre-fix: no counter/enforcement.)
3. **Foreground tool-result `message_end` breach:** a foreground run whose assistant turns stay under the cap, with a `toolResult` `message_end` crossing the cap and **no subsequent assistant turn**, trips immediately on that `message_end` and aborts with `"budget_exceeded"`. (Pre-fix: no live enforcement — and a check that only fires on assistant `message_end` would also miss it.)
4. **Compaction / raw-entry accounting breach:** a run whose pre-compaction assistant spend plus later spend crosses the cap after a real compaction, where the projected `session.messages` has dropped the earlier message but raw session entries retain it, trips the cap and its live and settled totals both include the pre-compaction spend. (Pre-fix: no live enforcement; a projection-only fold under-counts.)
5. **Background per-run USD/token breach:** a background SDK run whose live subscribed usage — across assistant, `toolResult`, `type: "usage"`, and `compaction`/`branch_summary` sources — crosses `maxRunCostUsd` or `maxTokens` stamps/persists `"budget_exceeded"` before `session.abort()`, and `onSettled` preserves `"budget_exceeded"` (not `aborted`/generic failure); the settled record is a failure in SLA/metrics with `budget_exceeded` in the breakdown even when the SDK reports `stopReason: "aborted"`.
6. **Concurrent session-cap breach:** two or more in-flight runs push uncapped settled + in-flight spend above `sessionCostLimit` or Policy v1 `maxCostUsd`; **all** in-flight foreground/background runs abort with `"budget_exceeded"` and no subsequent spawn launches.
7. **Uncapped settled accounting:** three settled runs of $1 each with `maxHistoryEntries: 2` and a session limit of **$2.50** (default $0.05 per-unit estimate) still trip the shared session-cap check / reject a spawn (the pruned run counts). Fixture: pre-fix `getSessionTotalCost` + estimate = $2.05 ≤ $2.50 → observed allow; fix $3.05 > $2.50 → reject.
8. **Per-run isolation:** a per-run breach aborts only the triggering run; live siblings continue and settle normally.
9. **Settlement continuity and single contribution:** with tool-only spend, during the run the session total includes the live entry; on settlement the live entry is cleared, `run.cost` includes the full fold (assistant + `toolResult` + entries/compaction), and the session total neither drops nor doubles. A never-settling budget abort with a nonzero persisted snapshot contributes exactly once (snapshot, not snapshot + live); a settle amendment replaces the snapshot cost rather than adding to it. (Pre-fix: no live entry; assistant-only settled cost can make the total fall.)
10. **Timeout-retry carryover:** two foreground attempts of $0.70 each separated by a `retryOnTimeout` under the same run ID against a $1 `maxRunCostUsd` trip the cap at $1.40 and the settled total includes both attempts; a live entry cleared between attempts would let the second attempt pass at $0.70. (Pre-fix: no per-run enforcement.)
11. **Persistence-failure abort:** with a real transcript/record write failure during a background budget breach, `session.abort()` is still called exactly once and the budget classification is attempted/surfaces the persistence error; a synchronous abort throw or rejected abort promise is contained; the live entry stays frozen (fail-closed) when the snapshot write fails. (Pre-fix: no budget path.)
12. **Policy limit reconciliation:** a run whose cwd policy sets a tight session ceiling (e.g. $1) runs alongside a run with a looser ceiling ($10); a usage event that crosses $1 trips the session cap even when emitted by the looser-policy run. After the tighter run settles, the reconciled limit relaxes to the remaining active limits plus config. (Pre-fix: no live session-cap enforcement.)
13. **Workflow wave halt:** a session-cap breach in a durable background workflow stops launching remaining ready/pending waves/nodes; no node beyond the breach spawns.
14. **Validation fail-closed:** `maxRunCostUsd` of `0`, negative, `NaN`, or `Infinity`; `maxTokens` of `0`, negative, fractional, `NaN`, or non-numeric → rejected pre-spawn at call level, per-unit override, and preset load, naming the field. (Pre-fix: unknown fields are ignored.)
15. **Latch lifecycle:** a concurrent spawn during a breach is rejected fail-closed; after all in-flight runs settle, raising the limit above settled spend (or a session reset) permits a new spawn; a session reset/cleanup clears the live map and abort registry. (Pre-fix: no breach state.)
16. **Retry fidelity:** `originalParams` records declared `maxRunCostUsd` / `maxTokens`; an explicit manual retry restores them; omitted values stay omitted. (Pre-fix: fields absent.)

**Regression controls — must hold both before and after the change:**

- **Zero behavior change:** with `sessionCostLimit === 0`, no policy `maxCostUsd`, and neither `maxRunCostUsd` nor `maxTokens` set, the existing suite and dispatch behavior are unchanged.
- **No transport auto-retry of `budget_exceeded`:** `isTransportFailure`/`isTransportRetryable` are false for a `budget_exceeded` run even with a transport signature in its message and `attempt: 1`, and `scheduleTransportRetry` is not called. (Pre-fix this category cannot be produced, so it is an invariant guard, not a pre-fix falsifier; the measured mutant widens the class gate to admit `budget_exceeded` — removing only a redundant explicit guard is equivalent and not a behavioral kill.)

**Mutation targets required at the PR:** remove the per-run check after usage updates → F1/F2/F3; check assistant `message_end` only / skip `toolResult` `message_end` → F3; fold only projected messages / drop raw entry message spend → F4; remove the background subscription/usage fold → F5; remove the session-cap broadcast to siblings → F6; use the history-capped `getSessionTotalCost` in the shared check → F7; keep the live entry after settlement (or clear it before settled cost lands) or leave both snapshot and live counted → F9; clear the live entry between `retryOnTimeout` attempts or record assistant-only settled cost → F9/F10; let the abort handler/classifier overwrite the budget stamp → F5; drop persistence-failure containment or clear live on snapshot-write failure → F11; check only the emitting run's limit → F12; ignore the workflow halt signal → F13; drop positivity/integrality validation → F14; remove the live map/registry clear from cleanup/reset → F15; drop the `originalParams` fields or retry restoration → F16; widen `isTransportFailure`'s class gate to admit `budget_exceeded` → retry invariant.

## Non-goals

- Graceful wind-down / steering-before-abort (foreground subprocesses cannot be steered; both execution paths share one deterministic hard-abort contract).
- Automatic model/thinking downgrade on budget pressure.
- Policy v2 schema bump (`maxRunCostUsd` / `maxTokens` in `policy.json` lands in Issue 3/4, #739).
- Any change to `sessionCostLimit` / `perTaskCostEstimate` configuration surfaces beyond the effective-limit calculation.
- Unrelated issues #738–#740.

confirmed: 2026-12-31 by azmeen
