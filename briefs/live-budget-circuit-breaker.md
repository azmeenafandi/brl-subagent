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
| F2 | `SessionState.getSessionTotalCost` in `src/state.ts` sums `r.cost ?? 0` over `getLogicalRunEntries(ctx)` (settled run records only). `SessionState.checkCostLimit` uses `getSessionTotalCost` and returns `false` when `sessionCostLimit === 0`. Run `cost` is recorded on settlement (`finalizeRunRecord` foreground; `recordSessionUsage` background). | codegraph_explore, `recon.sh src/state.ts` |
| F3 | `SessionState` in `src/state.ts` holds config, counters, `subagentSessions: Map<string, LiveSubagent>`, `activeSubagents`, and the concurrency queue. It has **no** live in-flight cost/token map and **no** active-run abort-callback registry; `LiveSubagent.usage` tracks only input/output token counts for the monitor. | codegraph_explore, `recon.sh src/state.ts` |
| F4 | Foreground `runSubagent` in `src/runner.ts` spawns a child process, receives an optional caller `AbortSignal` and `runId`, and drives `parseSubagentLine` per stdout line. `parseSubagentLine` calls `accumulateUsage(result.usage, msg.usage)` on every assistant `message_end`. `attachAbortHandler` (`src/runner.ts`) attaches to the caller signal, stamps `SUBAGENT_ABORTED_MESSAGE` / `errorCategory: "aborted"`, and escalates through `escalateKill` (`src/kill-escalation.ts`: SIGTERM → grace → SIGKILL). | codegraph_explore, `recon.sh parseSubagentLine`, `recon.sh attachAbortHandler` |
| F5 | Background `spawnBackgroundSession` in `src/session-manager.ts` creates an SDK `AgentSession` and calls `session.prompt(wrapTask(params.task))`. It never calls `session.subscribe(...)` (`rg subscribe src/session-manager.ts` → none). `recordSessionUsage` computes usage from `session.messages` only at settlement (`onSettled`, `onSettleFault`, `finalizeAbortedRun`, `markTerminalBestEffort` — per `recon.sh recordSessionUsage`). | `recon.sh recordSessionUsage`, `rg`, SDK types |
| F6 | The pi SDK exposes `AgentSession.subscribe(listener)` (`node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts`) returning an unsubscribe function; `AgentEvent` includes `{ type: "message_end"; message: AgentMessage }` (`node_modules/@earendil-works/pi-agent-core/dist/types.d.ts`). The same session type exposes `session.abort(): Promise<void>`, already used by the deadline handler and `stopAgent` in `src/session-manager.ts`. | SDK type inspection |
| F7 | `src/session-manager.ts` currently imports no `SessionState`; background spawns are reached through `createBackgroundPipeline` (`src/background-pipeline.ts`), which has `state` from its `RuntimeContext` and calls `spawnBackgroundSession` through its injected `loadSessionManager` loader in `startBackgroundAgent`. Foreground call sites (`src/delegate-handler.ts`, `src/mode-runners.ts`) also hold `state`. | codegraph_explore, source reads |
| F8 | `ErrorCategory` (`src/types.ts`) has no `budget_exceeded`. `classifyError` preserves `schema_violation` first, then classifies by stopReason/message/stderr; `isAbortedRun` treats `stopReason`/`errorCategory`/legacy `originalParams.errorCategory` = `"aborted"` as non-failure for SLA; `computeSLAMetrics` (`src/metrics.ts`) reads `errorCategoryBreakdown` from `run.originalParams?.errorCategory` (legacy field) and excludes `isAbortedRun` runs from the failure tally. | codegraph_explore, source reads |
| F9 | `isTransportFailure` (`src/transport-retry.ts`) requires `status === "failed"`, category `"exit_error"` (or legacy `originalParams.errorCategory`), and a transport signature; `schema_violation` is explicitly excluded. `isTransportRetryable` additionally requires `attempt ?? 1 === 1` and `originalParams.background === true`. A new non-`exit_error` category like `budget_exceeded` therefore does not auto-retry today, but the issue requires an explicit guarantee and a regression test. | codegraph_explore, source reads |
| F10 | `snapshotOriginalParams` (`src/params.ts`) writes a fixed field set typed by `SnapshotParams` (`src/types.ts`); `resolveRetryParams` (`src/history.ts`) rebuilds the retry parameter bag from explicit params over `run.originalParams`. Neither carries `maxRunCostUsd` / `maxTokens` (fields do not exist yet). ADR 0009 requires retry fidelity for declared execution-shape fields. | codegraph_explore, ADR 0009, source reads |
| F11 | `src/schema.ts` declares call-level params and shared per-unit fields (`STEP_TAIL_FIELDS`) for `chain[]`, `tasks[]`, `graph[]`; `KNOWN_DELEGATE_KEYS` (`src/params.ts`) is ratcheted against the schema by tests; `SubTaskParams` / `GraphTask` (`src/types.ts`), `MergedSubTaskParams` / `mergeSubTaskParams` (`src/unit-params.ts`), `SubagentPreset` (`src/types.ts`), `PRESET_FIELD_MAPPERS` and `validatePreset` (`src/presets.ts`) are the per-unit/preset seams. No `maxRunCostUsd` / `maxTokens` exists anywhere in the tree. | codegraph_explore (`maxRunCostUsd`: not in index), `rg`, `recon.sh` |
| F12 | Policy v1 (`src/policy-schema.ts`, ADR 0034 D3) is a strict flat schema (`version: 1`) that fails closed on unknown top-level keys; its cost ceiling is `maxCostUsd` (a session cap tightened onto `sessionCostLimit` by D7). Policy v2 is a separate schema bump (issue #739). | ADR 0034, codegraph_explore |
| F13 | `runWorkflowLoop` / `launchNode` (`src/workflow-runner.ts`) launch ready nodes while `!active.stopped` and capacity allows; `active.stopped` is the existing stop switch that prevents further launches, marks pending/running nodes `stopped`, and terminates the workflow as `stopped`. No budget-breach stop signal exists today. | codegraph_explore, source reads, `recon.sh src/workflow-runner.ts` |
| F14 | `src/__tests__/architecture-rules.test.ts` enforces runtime import rules (including allowed host module specifiers and no unbounded dependency edges); the issue's acceptance requires zero new runtime dependencies and the suite to stay green. `npm run docs:arch` regenerates the module map; AGENT.md and README.md are the documentation surfaces named by the issue. | source reads, `package.json` |

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| Assurance model | Fail-closed on budget breaches; zero new runtime dependencies | Preserves `architecture-rules.test.ts` and matches the existing fail-closed governance model |
| Session cap | Existing `sessionCostLimit` / Policy v1 `maxCostUsd`, summing **settled session spend + live in-flight spend** across all active foreground and background runs in the session | Closes the concurrent fan-out gap without a new knobs surface; uses the effective `min(config, policy)` limit |
| Per-run caps | New optional `maxRunCostUsd` (positive finite USD) and `maxTokens` (positive integer total tokens) on `delegate_task` params (`src/schema.ts`, per-unit `SubTask` overrides) and presets (`src/presets.ts`) | Lets a caller/preset bound one run independently; same validation standard as the session limit |
| Policy v2 deferral | Policy-file ceilings for `maxRunCostUsd` and `maxTokens` wait for the single Policy v2 schema bump (Issue 3/4); Policy v1 (`version: 1`, ADR 0034) stays frozen here | Keeps v1's strict unknown-key fail-closed schema unchanged; avoids two schema migrations |
| Foreground breach action | Clean hard abort on the turn that crosses the ceiling: internal per-run `AbortController` composed with the caller's `AbortSignal`, routed through `attachAbortHandler` / `src/kill-escalation.ts` (`SIGTERM → grace → SIGKILL`) | Same deterministic hard-abort contract as timeout/stop; no steering path for foreground subprocesses |
| Background breach action | Stamp terminal budget classification, persist status, and call `session.abort()` | Mirrors the existing background abort contract; persistence must precede the abort so the terminal record survives |
| Abort scope | Per-run breach (`maxRunCostUsd` / `maxTokens`) aborts **only the triggering run**. Session-cap breach (`sessionCostLimit` / policy `maxCostUsd`) aborts **all in-flight runs** in the session and halts remaining waves in durable background workflows (`src/workflow-runner.ts`) | A runaway single run must not kill healthy siblings; a session-wide ceiling is a session-wide stop |
| Terminal classification | Add dedicated `ErrorCategory` `"budget_exceeded"` in `src/types.ts`; `errorMessage` honestly names the tripped cap, observed spend/tokens, and limit | Consumers can distinguish budget aborts from user aborts/timeouts; no false `aborted` bucket |
| Retry rule | `src/transport-retry.ts` must **never** auto-retry `budget_exceeded`; `originalParams` retains declared `maxRunCostUsd` / `maxTokens` for explicit manual retry fidelity (ADR 0009) | Auto-retrying a budget breach would spend past the cap; a manual retry must keep the caller's declared caps |

## Contract (what the implementation must satisfy)

1. **Types, schema, presets, validation.**
   - Add `"budget_exceeded"` to `ErrorCategory` (`src/types.ts`) and handle it cleanly in terminal status, metrics, and SLA breakdown (failure, not aborted/success).
   - Add optional `maxRunCostUsd` and `maxTokens` to call-level `delegate_task` params, per-unit `SubTaskParams` / `GraphTask` overrides (`chain[]`, `tasks[]`, `graph[]`), `SubagentPreset` frontmatter mapping/validation, and all resolution/merge/snapshot seams (`src/schema.ts`, `src/types.ts`, `src/params.ts` incl. `KNOWN_DELEGATE_KEYS` and `snapshotOriginalParams`, `src/unit-params.ts`, `src/presets.ts`).
   - Fail-closed validation: `maxRunCostUsd` must be a positive finite number; `maxTokens` must be a positive integer; reject invalid values for call-level, per-unit, and preset inputs before any spawn. Update retry resolution (`resolveRetryParams`) so declared caps survive an explicit manual retry; update the `retryRunId` description if needed.
   - Policy v1 remains frozen: no new keys in `policy.json` / `PolicyDocument`; live session cap uses `effectiveSessionCostLimit(config, policy)`.

2. **Live in-flight accounting (`src/state.ts`).**
   - Track per-run live `cost` and `tokens` in `SessionState`, keyed by run ID, cleared once the run settles so settled run-record cost and live spend are never double-counted.
   - Expose a live session-spend check (`settled + sum(inFlight) > effectiveSessionLimit`) usable by both foreground and background runners.
   - Maintain a registry of active-run abort callbacks (per run ID) so a session-cap breach cleanly aborts every in-flight sibling run; registration/removal is idempotent and safe under concurrent settle.
   - Keep `getSessionTotalCost` and existing pre-spawn gate semantics intact when no live cap is configured; `sessionCostLimit === 0` with no policy `maxCostUsd` and no per-run caps must be a zero-behavior-change path.

3. **Foreground mid-run enforcement (`src/runner.ts` + its call sites).**
   - Wire an internal per-run `AbortController` composed with the caller's `AbortSignal`; register it with the session live-spend registry.
   - After every assistant `message_end` usage accumulation (`accumulateUsage`), update live spend and check per-run (`maxRunCostUsd` / `maxTokens`) and session caps.
   - On breach: stamp `errorCategory: "budget_exceeded"` with an `errorMessage` naming the tripped cap, observed value, and limit; invoke the abort through `attachAbortHandler` / `kill-escalation.ts`; ensure the abort handler and the `runSubagent` tail do not overwrite the budget stamp with `aborted`.
   - Settle accurate usage/cost; remove the run's live entry on every settlement/abort/crash path.

4. **Background mid-run enforcement (`src/session-manager.ts`, `src/background-pipeline.ts`).**
   - Subscribe to `session.subscribe(...)` on background SDK sessions to capture per-turn `message_end` usage live (and fix live monitor cost visibility); unsubscribe/dispose on settlement/abort.
   - On per-run or session-cap breach: stamp `"budget_exceeded"` with an honest message naming the tripped cap, observed value, and limit; persist terminal state before calling `session.abort()`; ensure `onSettled` preserves `"budget_exceeded"` rather than collapsing it to `aborted` (and the existing deadline/stop paths remain unchanged).
   - Pass the merged per-run caps and the effective session limit from the dispatch surfaces into `spawnBackgroundSession` (through `BackgroundAgentSpawnRequest` / `spawnBackgroundSession` params); clear the run's live entry on every settle path.

5. **Session-cap cross-run abort and workflow halt.**
   - A session-cap breach aborts **all** in-flight foreground and background runs in the session with `"budget_exceeded"` and prevents new spawns while tripped.
   - Per-run breach aborts only the triggering run; siblings continue.
   - In `src/workflow-runner.ts`, stop launching subsequent waves/nodes when a session-cap breach trips (using the existing stop mechanism or an equivalent deterministic halt); a per-run breach fails only the affected node and its dependents as today.

6. **Retry and fidelity.**
   - `src/transport-retry.ts` never auto-retries `budget_exceeded` (explicit guard + regression test).
   - `originalParams` retains declared `maxRunCostUsd` / `maxTokens`; an explicit manual retry restores them (ADR 0009); omitted caps stay omitted.

7. **Docs and tests.**
   - Cover every falsifier below with behavioral tests (foreground and background per-run USD/tokens, cross-run session cap, no double-counting, per-run isolation, workflow wave halt, no transport auto-retry, validation rejection, retry fidelity, zero-behavior-change path).
   - Update `AGENT.md`, `README.md`, and run `npm run docs:arch` if any new module is added.
   - `npm run typecheck`, `npx vitest run`, and `src/__tests__/architecture-rules.test.ts` pass with zero new runtime dependencies.

## Falsifiers (each must fail on the pre-fix tree and pass on the fix)

1. **Foreground per-run USD breach:** a foreground run whose cumulative assistant-turn cost crosses `maxRunCostUsd` is aborted immediately after that turn, settles `errorCategory: "budget_exceeded"` with accurate settled usage/cost, and its `errorMessage` names `maxRunCostUsd`, observed cost, and limit. (Pre-fix: run continues to completion.)
2. **Foreground per-run token breach:** same, crossing `maxTokens` on total tokens.
3. **Background per-run USD/token breach:** a background SDK run whose live subscribed `message_end` usage crosses `maxRunCostUsd` or `maxTokens` stamps/persists `"budget_exceeded"` before `session.abort()`, and `onSettled` preserves `"budget_exceeded"` (not `aborted`/generic failure).
4. **Concurrent session-cap breach:** two or more in-flight runs push `settledSessionCost + inFlightCost` above `sessionCostLimit` or Policy v1 `maxCostUsd`; **all** in-flight foreground/background runs abort with `"budget_exceeded"` and no subsequent spawn launches.
5. **Per-run isolation:** a per-run breach aborts only the triggering run; live siblings continue and settle normally.
6. **No double-count:** the live entry is removed on settlement, and `getSessionTotalCost` / the live session total count a settled run's cost exactly once (during settlement transition and afterward).
7. **Retry safety:** a background run settled `"budget_exceeded"` is not transport-auto-retried (`isTransportRetryable` false; no `scheduleTransportRetry` fired).
8. **Workflow wave halt:** a session-cap breach in a durable background workflow stops launching remaining ready/pending waves/nodes; no node beyond the breach spawns.
9. **Validation fail-closed:** `maxRunCostUsd` of `0`, negative, `NaN`, or `Infinity`; `maxTokens` of `0`, negative, fractional, `NaN`, or non-numeric → rejected pre-spawn at call level, per-unit override, and preset load, naming the field.
10. **Zero behavior change:** with `sessionCostLimit === 0`, no policy `maxCostUsd`, and neither `maxRunCostUsd` nor `maxTokens` set, the existing suite and dispatch behavior are unchanged.
11. **Retry fidelity:** `originalParams` records declared `maxRunCostUsd` / `maxTokens`; an explicit manual retry restores them; omitted values stay omitted.

**Mutation targets required at the PR:** remove the per-run check after `accumulateUsage` → F1/F2; remove the background `message_end` subscription → F3; remove the session-cap broadcast to siblings → F4; keep the live entry after settlement (or clear it before settled cost lands) → F6; let the abort handler overwrite the budget stamp → F3; remove the `budget_exceeded` transport guard → F7; ignore the workflow halt signal → F8; drop positivity/integrality validation → F9.

## Non-goals

- Graceful wind-down / steering-before-abort (foreground subprocesses cannot be steered; both execution paths share one deterministic hard-abort contract).
- Automatic model/thinking downgrade on budget pressure.
- Policy v2 schema bump (`maxRunCostUsd` / `maxTokens` in `policy.json` lands in Issue 3/4, #739).
- Any change to `sessionCostLimit` / `perTaskCostEstimate` configuration surfaces beyond the effective-limit calculation.
- Unrelated issues #738–#740.

confirmed: 2026-12-31 by azmeen
