# Brief — Zero-dependency OpenTelemetry (OTel GenAI) OTLP/HTTP export and W3C traceparent propagation (#740)

**Risk class: C1** — security (secret/env isolation, untrusted repo policy fail-closed), concurrency (concurrent background trace isolation), teardown (bounded shutdown flush), persistence (durable workflow trace continuity + OTLP file sink).
Ship shape: **one C1 PR** targeting `dev` (runtime-governance series 4/4).

## Recon

Rule 13 artifact — `recon.sh` runs on the cockpit graph (2027-01-01, tree `0542e55`). Minor drift: the handoff was verified at `53d2e7c`; HEAD adds only the handoff docs commit `0542e55`, so every source claim below was re-verified at `0542e55`.

### `recon.sh src/runner.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/runner.ts` (file: src/runner.ts)
- impact(runner.ts, depth 2):
  - 84 affected symbols across 84 files
  - files: src/runner.ts, src/__tests__/audit-wiring-foreground.test.ts, src/__tests__/budget-live-foreground.test.ts, src/__tests__/empty-tools-442.test.ts, src/__tests__/empty-tools-child-442.test.ts, src/__tests__/empty-tools-propagation-442.test.ts, src/__tests__/engineering-bar.test.ts, src/__tests__/output-contract-runner.test.ts …
- affected(src/runner.ts):
  - 88 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts
  - src/__tests__/boot-recovery-import-failure-546.test.ts
  - src/__tests__/mode-runners-boundary.test.ts
  - src/__tests__/output-contract-runner.test.ts
  - src/__tests__/recovery-boot-notice.test.ts
  - src/__tests__/recovery-retry-after-boot.test.ts
  - src/__tests__/recovery-surface.test.ts
  - src/__tests__/recovery-visibility-bridge.test.ts
  - src/__tests__/recovery.test.ts
  - src/__tests__/run-registry.test.ts
- grep delta: 335 raw hits for `runner` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/policy-schema.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/policy-schema.ts` (file: src/policy-schema.ts)
- impact(policy-schema.ts, depth 2):
  - 22 affected symbols across 22 files
  - files: src/policy-schema.ts, src/policy-eval.ts, src/policy.ts, src/runner.ts, src/session-manager.ts, src/policy-loader.ts, src/policy-snapshot.ts, src/policy-merge.ts …
- affected(src/policy-schema.ts):
  - 148 test file(s)
- grep delta: 8 raw hits for `policy-schema` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/sanitize.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/sanitize.ts` (file: src/sanitize.ts)
- impact(sanitize.ts, depth 2):
  - 110 affected symbols across 110 files
  - files: src/sanitize.ts, src/__tests__/harness-env-isolation.test.ts, src/__tests__/integration.test.ts, src/__tests__/recovery.test.ts, src/__tests__/run-history-output.test.ts, src/__tests__/run-registry.test.ts, src/__tests__/sanitize.test.ts, src/__tests__/scratch-spawn.test.ts …
- affected(src/sanitize.ts):
  - 136 test file(s)
- grep delta: 66 raw hits for `sanitize` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/workflow-store.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/workflow-store.ts` (file: src/workflow-store.ts)
- impact(workflow-store.ts, depth 2):
  - 12 affected symbols across 12 files
  - files: src/workflow-store.ts, src/__tests__/budget-live-workflow.test.ts, src/__tests__/workflow-recovery.test.ts, src/__tests__/workflow-runner.test.ts, src/__tests__/workflow-store.test.ts, src/boot-recovery.ts …
- affected(src/workflow-store.ts):
  - 54 test file(s)
- grep delta: 13 raw hits for `workflow-store` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/dlp.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/dlp.ts` (file: src/dlp.ts)
- impact(dlp.ts, depth 2):
  - 66 affected symbols across 66 files
  - files: src/dlp.ts, src/__tests__/policy-v2-core.test.ts, src/policy-eval.ts, src/policy.ts, src/runner.ts, src/session-manager.ts, src/policy-merge.ts, src/policy-loader.ts …
- affected(src/dlp.ts):
  - 148 test file(s)
- grep delta: 205 raw hits for `dlp` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/audit-log.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/audit-log.ts` (file: src/audit-log.ts)
- impact(audit-log.ts, depth 2):
  - 53 affected symbols across 53 files
  - files: src/audit-log.ts, src/__tests__/audit-log.test.ts, src/__tests__/audit-wiring-background.test.ts, src/__tests__/audit-wiring-foreground.test.ts, src/__tests__/policy-runtime-extension.test.ts, src/__tests__/policy-v2-background.test.ts, src/__tests__/reports-audit.test.ts, src/policy-runtime-extension.ts …
- affected(src/audit-log.ts):
  - 90 test file(s)
- grep delta: 12 raw hits for `audit-log` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh src/index.ts --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `src/index.ts` (file: src/index.ts)
- impact(index.ts, depth 2):
  - 38 affected symbols across 38 files
  - files: src/index.ts, src/__tests__/background-batch-rejection.test.ts, src/__tests__/background-default.test.ts, src/__tests__/background-fan-out.test.ts, src/__tests__/background-run-extraction.test.ts, src/__tests__/budget-live-foreground.test.ts, src/__tests__/dangling-row.test.ts, src/__tests__/dispatch-capability-guards.test.ts …
- affected(src/index.ts):
  - 30 test file(s)
  - src/__tests__/recovery-boot-notice.test.ts
  - src/__tests__/recovery-retry-after-boot.test.ts
  - src/__tests__/terminal-listener-lifecycle.test.ts
  - src/__tests__/terminal-notice-dedupe.test.ts
- grep delta: 392 raw hits for `index` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh spawnBackgroundSession --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `spawnBackgroundSession`
- callers(spawnBackgroundSession):
  - 25 caller(s)
  - .development/investigations/repro/issue-449/repro.test.ts:1 (repro.test.ts)
  - src/__tests__/audit-wiring-background.test.ts:1 (audit-wiring-background.test.ts)
  - src/__tests__/background-guard.test.ts:1 (background-guard.test.ts)
  - src/__tests__/background-session-persistence.test.ts:1 (background-session-persistence.test.ts)
  - src/__tests__/budget-live-background.test.ts:1 (budget-live-background.test.ts)
  - src/__tests__/headstate-git.test.ts:1 (headstate-git.test.ts)
  - src/__tests__/output-contract-background.test.ts:1 (output-contract-background.test.ts)
  - src/__tests__/policy-v2-background.test.ts:1 (policy-v2-background.test.ts)
  - src/__tests__/session-manager.test.ts:1 (session-manager.test.ts)
  - src/__tests__/stop-subagent-lineage.test.ts:1 (stop-subagent-lineage.test.ts)
  - src/__tests__/workflow-runner.test.ts:1 (workflow-runner.test.ts)
  - src/__tests__/background-guard.test.ts:571 (spawnUnguarded)
  - … +13 more
- impact(spawnBackgroundSession, depth 2):
  - 27 affected symbols across 17 files
  - files: src/background-pipeline.ts, src/session-manager.ts, .development/investigations/repro/issue-449/repro.test.ts, src/__tests__/audit-wiring-background.test.ts, src/__tests__/background-guard.test.ts, src/__tests__/background-session-persistence.test.ts, src/__tests__/budget-live-background.test.ts, src/__tests__/headstate-git.test.ts …
- grep delta: 589 raw hits for `spawnBackgroundSession` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh getSafeEnv --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `getSafeEnv`
- callers(getSafeEnv):
  - 11 caller(s)
  - src/sandbox-docker.ts:374 (dockerCliEnv)
  - src/sandbox-extension.ts:70 (createBackgroundEnvSpawnHook)
  - src/runner.ts:1241 (runSubagent)
  - src/sandbox-policy.ts:364 (resolveSandboxPolicy)
  - src/runner.ts:1 (runner.ts)
  - src/sandbox-docker.ts:1 (sandbox-docker.ts)
  - src/sandbox-extension.ts:1 (sandbox-extension.ts)
  - src/sandbox-policy.ts:1 (sandbox-policy.ts)
  - src/__tests__/sanitize.test.ts:1 (sanitize.test.ts)
  - src/__tests__/scratch-spawn.test.ts:1 (scratch-spawn.test.ts)
  - src/__tests__/test.bench.ts:1 (test.bench.ts)
- impact(getSafeEnv, depth 2):
  - 60 affected symbols across 41 files
  - files: src/sanitize.ts, src/__tests__/sanitize.test.ts, src/__tests__/scratch-spawn.test.ts, src/__tests__/test.bench.ts, src/sandbox-docker.ts, src/sandbox-extension.ts, …
- grep delta: 43 raw hits for `getSafeEnv` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh WorkflowRecord --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `WorkflowRecord`
- callers(WorkflowRecord):
  - 15 caller(s)
  - src/workflow-runner.ts:1 (workflow-runner.ts)
  - src/workflow-runner.ts:135 (buildWorkflowCompletionMessage)
  - src/workflow-runner.ts:458 (markTransitiveDependentsSkipped)
  - src/workflow-store.ts:218 (listWorkflowRecords)
  - src/workflow-runner.ts:262 (formatWorkflowResult)
  - src/workflow-store.ts:150 (isValidWorkflowRecord)
  - src/workflow-store.ts:176 (writeWorkflowRecord)
  - src/workflow-runner.ts:412 (emitTerminalWake)
  - src/workflow-runner.ts:407 (persistRecord)
  - src/workflow-runner.ts:984 (prepareAndLaunch)
  - src/workflow-store.ts:199 (readWorkflowRecord)
  - src/workflow-runner.ts:534 (runWorkflowLoop)
  - … +3 more
- impact(WorkflowRecord, depth 2):
  - 47 affected symbols across 11 files
  - files: src/workflow-store.ts, src/__tests__/workflow-store.test.ts, src/workflow-runner.ts, src/__tests__/budget-live-workflow.test.ts, src/__tests__/workflow-runner.test.ts, src/delegate-handler.ts, src/index.ts, src/tui.ts …
- grep delta: 26 raw hits for `WorkflowRecord` (incl. comments/strings) — record what grep added or the graph missed
```

### `recon.sh validatePolicyDocument --grep`

```
## Recon (Rule 13 — codegraph @ 0542e55)
- target: `validatePolicyDocument`
- callers(validatePolicyDocument):
  - 5 caller(s)
  - src/policy-loader.ts:150 (parseAndValidate)
  - src/policy-loader.ts:1 (policy-loader.ts)
  - src/policy.ts:1 (policy.ts)
  - src/__tests__/policy-v2-core.test.ts:1 (policy-v2-core.test.ts)
  - src/__tests__/policy.test.ts:1 (policy.test.ts)
- impact(validatePolicyDocument, depth 2):
  - 20 affected symbols across 18 files
  - files: src/policy-schema.ts, src/__tests__/policy-v2-core.test.ts, src/__tests__/policy.test.ts, src/policy-loader.ts, src/policy-snapshot.ts, src/policy.ts, src/__tests__/concurrency-drain.test.ts, src/agent-tools.ts …
- grep delta: 24 raw hits for `validatePolicyDocument` (incl. comments/strings) — record what grep added or the graph missed
```

## Want

> "Please get an implementer to implement issue #740. Issue is the spec."
> — the maintainer, 2027-01-01.

> "Runtime governance (4/4): Zero-dependency OpenTelemetry (OTel GenAI) OTLP/HTTP export and W3C traceparent propagation."
> — issue #740 title and settled Design Decisions.

Issue #740 is the spec. Readiness check: **C1** (security/env isolation, concurrency, teardown, persistence) and the issue has no `Falsifier` section, so the Rule 7 issue-as-spec fast path does not apply; this signed brief + plan critique is the C1 fallback path. No scope is added or changed from issue #740.

## Facts

Sources: `recon.sh` (Rule 13 artifact above, 2027-01-01, `dev @ 0542e55`), targeted source reads of the named modules/symbols, and `gh issue view 740`.

| # | Fact | Source |
|---|---|---|
| F1 | Local telemetry is siloed: `src/event-bus.ts` is an in-memory pub/sub for lifecycle events; `src/logging.ts` writes local JSONL logs under `.pi/subagent-logs/` or `$BRL_SCRATCH/subagent-logs/`; `src/metrics.ts` computes SLA metrics from local run records. No OTLP exporter, W3C trace context, `src/otel-*` module, or `OTEL_*` env handling exists in `src/`. | source reads, `recon.sh` |
| F2 | `package.json` has zero runtime `dependencies` (only peer/dev dependencies), and `src/__tests__/architecture-rules.test.ts` enforces zero new runtime dependencies. Node runtime is 22+ (built-in `fetch`, `node:crypto`). | `package.json`, source read |
| F3 | `src/policy-schema.ts` defines strict `V1_POLICY_KEYS` and `V2_ONLY_POLICY_KEYS` (`maxRunCostUsd`, `maxTokens`, `deniedReadPaths`, `deniedWritePaths`, `dlp`); `validatePolicyDocument(raw, { tier })` fails closed on unknown keys and v2 keys in v1. Repo-tier-only rejection precedent exists in `src/dlp.ts` (`dlp.allowlistPatterns is permitted at the host tier only` for `options.tier === "repo"`). | source reads (`policy-schema.ts`, `dlp.ts`) |
| F4 | `src/policy-merge.ts` merges host/repo tiers monotonically and normalizes `EffectivePolicy`; `src/policy-snapshot.ts` builds `RunPolicySnapshot` and formats `/brl-subagent policy` via `formatRuleValue` (`JSON.stringify` for objects) / `formatAppliedEntry`. Any new `telemetry` effective rule must not serialize raw header values into snapshots, policy output, or logs. | source reads |
| F5 | `src/dlp.ts` exposes `redactDlpText`, `redactDlpValue`, `dlpRedactorFor`; `dlpRedactorFor` returns `undefined` for `audit` and a redactor for `redact`/`block` (issue #739 persisted-surface contract). `src/runner.ts` already applies `redactDlpValue` to terminal result fields under `redact`/`block`. | source reads |
| F6 | `src/sanitize.ts` `SAFE_ENV_KEYS` is a strict allowlist (`getSafeEnv(overrides)`), deliberately omitting secrets and per-run env; `getSafeEnv` also feeds `sandbox-policy.ts`, `sandbox-docker.ts`, `sandbox-extension.ts` for sandboxed/unsandboxed bash. `BRL_SCRATCH`, `BRL_SUBAGENT_DEPTH`, marker/manifest env vars are passed via explicit `envOverrides` at the spawn seam in `src/runner.ts` (`runSubagent`). | `recon.sh getSafeEnv`, source reads |
| F7 | Foreground `src/runner.ts` already has `SubagentLineHooks` (`onMessageEnd`, `onToolResultEnd`, `onRawEntry`, `onCompactionEnd`, `onToolExecutionStart`, `onToolExecutionEnd`) and `drainPolicyEvents()` feeding the audit log (#737/#738/#739). Tool timing/metadata can be sourced from these hooks without duplicating stdout parsing. Policy runtime events are drained before `onToolExecutionEnd` so DLP/deny annotations merge into the single audit record. | source reads (`src/runner.ts`) |
| F8 | Background `src/session-manager.ts` already owns one `session.subscribe(...)` handle (used for #737 budget events and #738 audit `tool_execution_start|end`), plus an `onPolicyEvent` callback wired to the audit sink (line 2171 region). The same handle/callback must feed `gen_ai.turn` / `gen_ai.tool.call` spans and metrics without adding a second subscription. `spawnBackgroundSession` takes `BackgroundAgentSpawnRequest`; concurrent runs share one Node process. | `recon.sh spawnBackgroundSession`, source reads |
| F9 | `src/workflow-store.ts` defines `WORKFLOW_RECORD_VERSION = 1`, `WorkflowRecord` (`dispatch: WorkflowDispatchSnapshot`, `nodes`, `policyApplied`, etc.), `isValidWorkflowRecord`, `writeWorkflowRecord`, `readWorkflowRecord`. `src/workflow-runner.ts` creates/resumes the record in `runWorkflowLoop` / `prepareAndLaunch`. Optional `traceparent`/`tracestate` can live directly on `WorkflowRecord` outside `WorkflowDispatchSnapshot` while keeping v1 compatibility. | `recon.sh WorkflowRecord`, source reads |
| F10 | `src/index.ts` `session_shutdown` handler already awaits `reapActiveChildren(log)` inside `try/catch`, then calls `cleanupSessionState(state)`; the bounded `otel.flush()` must run after `reapActiveChildren` and before/independent of other shutdown cleanup, inside `try/catch`, never hanging shutdown. | source read (`src/index.ts`) |
| F11 | `src/audit-log.ts` is the hardened append pattern to mirror for `BRL_OTEL_FILE`: `openSync(path, O_WRONLY | O_CREAT | O_APPEND | (O_NOFOLLOW ?? 0), 0o600)` then `fchmodSync(fd, 0o600)`, fail-soft on write errors. | source reads (`src/audit-log.ts`) |
| F12 | Dispatch/instrumentation seams exist: `src/delegate-handler.ts` (foreground `runSubagent` call paths, dispatch routing), `src/mode-runners.ts` and `src/background-pipeline.ts` (`BackgroundAgentSpawnRequest`, `spawnBackgroundSession` call); `src/workflow-runner.ts` launches durable workflow nodes. | source reads, `recon.sh` |
| F13 | Sandbox/extension env-bearing seams named by issue #740 all exist: `src/sandbox-policy.ts`, `src/sandbox-os.ts`, `src/sandbox-docker.ts`, `src/sandbox-extension.ts`, `src/output-contract-extension.ts`, `src/policy-runtime-extension.ts`. Any bash env hardening must not add `OTEL_EXPORTER_OTLP_HEADERS` or `BRL_OTEL_FILE` to `SAFE_ENV_KEYS`, and must strip them from child bash environments in both sandboxed and unsandboxed paths. | source reads, `recon.sh` |
| F14 | `.development/decisions/` currently ends at ADR 0037 (`0037-policy-v2-runtime-enforcement.md`); ADR 0038 and its entry in `.development/decisions/README.md` do not exist yet. `npm run docs:arch` and `npm run docs:decisions` are the generators named by the issue. | directory listing, `package.json` |
| F15 | `src/session-manager.ts` / `src/runner.ts` already carry `errorCategory` and budget fields from #737 (`budget_exceeded`, live budget state) and `audit-log.ts` carries policy/DLP annotations from #738/#739; issue #740's span attributes (`brl.budget.breached`, `brl.policy.deny_count`, `brl.dlp.match_count`, `brl.policy.decision`, `brl.dlp.action`, `brl.dlp.matches`) must be derived from those existing sources, not a parallel parser. | source reads |

## Settled decisions

| Decision | Answer | Rationale |
|---|---|---|
| Risk / routing | **C1**; signed brief + plan critique + `project-implementer`; one PR targeting `dev`; issue #740 is the spec and no scope is added | Security + env isolation + concurrency + teardown + persistence; fast path is C2/C3-only |
| Zero runtime dependencies | Implement OTLP/HTTP JSON (`application/json` to `/v1/traces` and `/v1/metrics`) with Node 22 built-in `fetch` and `node:crypto` only | Keeps `architecture-rules.test.ts` invariant green |
| Signals | Spans: `conductor.dispatch` → `workflow.wave` (chain/graph) → `subagent.run` → `gen_ai.turn` / `gen_ai.tool.call`, with the issue's `gen_ai.*` and `brl.*` attributes. Metrics: `gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, `brl.subagent.cost.usd` | Issue Design Decisions (Settled) |
| Configuration & precedence | Standard OTel env vars (`OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`) and host-only Policy v2 `telemetry` config (`<agentDir>/brl-subagent/policy.json` only). Env vars override host-policy fields deterministically when both are set. | Issue Design Decisions; trust boundary |
| Policy schema / repo trust | Add optional `telemetry` to `V2_ONLY_POLICY_KEYS` only; keep `V1_POLICY_KEYS` frozen; v1 documents containing `telemetry` fail closed. Reject any presence of `telemetry` in repo-tier `.pi/brl-subagent/policy.json` fail-closed at load time, mirroring `dlp.allowlistPatterns`. | Untrusted cloned repo cannot redirect telemetry |
| Secret hygiene | Never serialize raw `OTEL_EXPORTER_OTLP_HEADERS` or host-policy `telemetry.headers` values into `RunPolicySnapshot`, `/brl-subagent policy` output (`formatRuleValue` uses `JSON.stringify`), or exporter warning/error logs; keep header values env-only or redact values / show header key names only. Do not add OTel secret/path vars to `SAFE_ENV_KEYS`; strip `OTEL_EXPORTER_OTLP_HEADERS` and `BRL_OTEL_FILE` from child bash envs across sandboxed and unsandboxed hooks. | Issue Design Decisions; least privilege |
| Dormancy | When no endpoint and no `BRL_OTEL_FILE` and no host telemetry config exists, zero network calls, zero timers, zero files, zero overhead (no-op tracer/meter). | Acceptance criterion |
| Privacy default & capture opt-in | Metadata-only by default: never include task prompts, file contents, tool arguments, or tool outputs in span attributes/events. Explicit opt-in via `OTEL_GENAI_CAPTURE_CONTENT=true` / `BRL_OTEL_CAPTURE_CONTENT=true`. When opted in and #739 DLP is active: `redact` passes captured strings/values through `redactDlpText`/`redactDlpValue`; `block` suppresses captured content (metadata-only / `[BLOCKED_BY_DLP]`); `audit` emits DLP rule IDs without mutating text, matching #739's persisted-surface contract. Never emit matched secret values, only rule IDs in `brl.dlp.matches`. | Issue Design Decisions; #739 DLP contract |
| W3C propagation & isolation | Parse incoming `TRACEPARENT` / `TRACESTATE` on conductor startup. Foreground child `pi` gets the child span's `TRACEPARENT` (+ validated `TRACESTATE`) via explicit `envOverrides` in `src/runner.ts`; forward only non-secret export-target env vars for recursive foreground grandchildren, never headers/file sink. Background runs: never mutate `process.env.TRACEPARENT`; thread per-run `traceContext` through `spawnBackgroundSession` / `BackgroundAgentSpawnRequest` (plus `AsyncLocalStorage` if supporting in-process recursive background delegation). Durable workflows persist optional `traceparent` / `tracestate` directly on `WorkflowRecord` (v1-compatible, `WorkflowDispatchSnapshot` untouched) for `resumeWorkflowId` continuity. | Issue Design Decisions; concurrent runs must not cross-contaminate |
| Delivery semantics | Best-effort non-blocking bounded async batch queue (drop oldest on overflow with rate-limited `log.warn`), short per-request timeout, never throw or block subagent execution if collector unreachable. Shutdown ordering in `src/index.ts`: bounded `await otel.flush()` (≤2s inside `try/catch`) after `await reapActiveChildren(log)`. | Issue Design Decisions; never hang shutdown |
| Local file sink | `BRL_OTEL_FILE` appends one pure OTLP JSON object (`{ resourceSpans }` or `{ resourceMetrics }`) per line with `O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW` + `fchmodSync(..., 0o600)` mirroring `src/audit-log.ts`, refusing symlinks, fail-soft on write errors. | Air-gapped/offline/deterministic E2E testing |
| Documentation & tests | ADR 0038 at `.development/decisions/0038-otel-genai-observability.md` + `.development/decisions/README.md`; update `README.md`, `AGENT.md`, run `npm run docs:arch` / `npm run docs:decisions`; add behavioral unit/integration tests covering every acceptance criterion and falsifier below; update source-floor tests if new modules are added. | Issue Scope item 4; acceptance commands |
| Non-goals preserved | No `@opentelemetry/*` packages or gRPC/protobuf transport (OTLP/HTTP JSON only); no repo-configurable telemetry endpoints; no built-in trace viewer UI in the Pi TUI; no changes to unrelated issues/features. | Issue Non-Goals |

## Contract (what the implementation must satisfy)

1. **Focused zero-dep modules (`src/otel-context.ts`, `src/otel-exporter.ts`, and a no-op/dormant facade as needed):**
   - Pure W3C `traceparent` / `tracestate` parser, validator, ID generator (`node:crypto` 16-byte trace ID / 8-byte span ID), and child context builder. Reject malformed IDs/versions; no random all-zero IDs.
   - Pure OTLP/HTTP JSON serializer for `ExportTraceServiceRequest` (`resourceSpans`) and `ExportMetricsServiceRequest` (`resourceMetrics`) following OTel GenAI (`gen_ai.*`) semantic conventions and the issue's `brl.*` attributes.
   - Bounded async batch queue + Node `fetch` HTTP exporter with `OTEL_EXPORTER_OTLP_HEADERS` parsing, secret-safe error logging (header values never logged), short per-request timeout; plus hardened `0o600` `O_NOFOLLOW` `BRL_OTEL_FILE` JSONL file sink and bounded best-effort `flush()` / `shutdown()`.
   - Strictly dormant no-op tracer/meter when neither endpoint nor `BRL_OTEL_FILE` is configured (and no host telemetry config exists): no timers, no network, no files.
2. **Host-tier Policy v2 seam (`src/policy-schema.ts`, `src/policy-loader.ts`, `src/policy-merge.ts`, `src/policy-snapshot.ts`):**
   - Optional host-only `telemetry` in `V2_ONLY_POLICY_KEYS` only; `V1_POLICY_KEYS` remains frozen; v1 docs with `telemetry` fail closed.
   - Repo-tier presence of `telemetry` rejected fail-closed at load time (mirroring `dlp.allowlistPatterns`).
   - Deterministic env-over-host-policy precedence; `policy-snapshot.ts` and `/brl-subagent policy` never expose raw collector header values.
3. **Instrumentation & propagation seams (reuse #737/#738/#739 hooks; no duplicated stdout parsing or second `session.subscribe` handle):**
   - `src/delegate-handler.ts`, `src/mode-runners.ts`, `src/background-pipeline.ts`: root `conductor.dispatch` span wrapping delegation and propagating `traceContext` per unit.
   - `src/workflow-runner.ts`, `src/workflow-store.ts`: `workflow.wave` spans + persist optional `traceparent`/`tracestate` directly on `WorkflowRecord` (v1-compatible, outside `WorkflowDispatchSnapshot`) for `resumeWorkflowId` continuity.
   - `src/runner.ts` & bash env-stripping seams: `subagent.run`, `gen_ai.turn`, `gen_ai.tool.call` spans + metrics hooked onto existing `SubagentLineHooks` and `drainPolicyEvents()`; child `TRACEPARENT`/`TRACESTATE` via explicit `envOverrides`; forward only non-secret export-target env vars for recursive foreground grandchildren; keep `OTEL_EXPORTER_OTLP_HEADERS` and `BRL_OTEL_FILE` out of `SAFE_ENV_KEYS` and strip them from child bash envs across sandboxed and unsandboxed hooks (`sandbox-policy.ts`, `sandbox-os.ts`, `sandbox-docker.ts`, `sandbox-extension.ts`, `output-contract-extension.ts`, `policy-runtime-extension.ts`).
   - `src/session-manager.ts`: identical `subagent.run`, `gen_ai.turn`, `gen_ai.tool.call` spans + metrics over the single existing `session.subscribe(...)` handle + `onPolicyEvent` callback, with per-run `traceContext` (never mutate `process.env.TRACEPARENT`).
   - `src/index.ts`: call bounded best-effort `await otel.flush()` inside `session_shutdown` after `await reapActiveChildren(log)`.
4. **ADR/docs/tests:** ADR 0038 + decisions README; README/AGENT/ARCHITECTURE updates; tests for W3C parsing/propagation, OTLP JSON wire format for spans & metrics, privacy-by-default, DLP `redact`/`block`/`audit`, policy v1/repo-tier rejection, header-secret redaction in snapshots/logs/child bash envs, concurrent background trace isolation, `WorkflowRecord` resume trace continuity, collector-down resilience, bounded queue drop behavior, `BRL_OTEL_FILE` (`0o600` + `O_NOFOLLOW`) E2E including recursive grandchild `traceparent` linkage; source-floor test updates if new modules are added.

## Falsifiers and regression controls

**Pre-fix falsifiers — each must FAIL on the pre-fix tree and PASS on the fix:**

1. **Dormancy:** with `OTEL_EXPORTER_OTLP_ENDPOINT`, `BRL_OTEL_FILE`, and host `telemetry` all unset, a dispatch/run creates zero timers, zero network requests, and zero files. (Pre-fix: no telemetry modules exist; the test must fail when importing/wiring the new surface is forced active.)
2. **OTLP trace linkage:** a foreground run, background run, chain/graph workflow (including `resumeWorkflowId`), and nested recursive subagent with `BRL_OTEL_FILE` / local mock collector produce valid OTLP/HTTP JSON spans `conductor.dispatch → workflow.wave → subagent.run → gen_ai.turn / gen_ai.tool.call` sharing a single W3C `traceId` with accurate parent-child `spanId` linkage. (Pre-fix: no spans.)
3. **Concurrent background isolation:** two background runs with distinct trace contexts running concurrently never cross-contaminate `traceId`/parent `spanId` (no `process.env.TRACEPARENT` mutation). (Pre-fix: no trace context.)
4. **Tool/run attributes:** tool spans carry `brl.policy.decision`, `brl.dlp.action`, and `brl.dlp.matches` (rule IDs only, never secret values); run spans carry `brl.budget.breached` for `budget_exceeded`, `brl.policy.deny_count`, and `brl.dlp.match_count`. (Pre-fix: attributes absent.)
5. **Metrics:** OTLP metrics (`gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, `brl.subagent.cost.usd`) are emitted with matching model/provider/status attributes. (Pre-fix: no metrics.)
6. **Privacy & DLP:** default span payloads contain metadata only (no prompt/file/tool-output text). With capture opted in and DLP active: `redact` redacts via `redactDlpText`/`redactDlpValue`; `block` suppresses captured content (`[BLOCKED_BY_DLP]`/metadata-only); `audit` emits rule IDs without mutating text. (Pre-fix: no capture path.)
7. **Policy v1 / repo-tier fail-closed:** any v1 document containing `telemetry`, and any repo-tier `.pi/brl-subagent/policy.json` containing `telemetry`, fail closed at load. (Pre-fix: unknown key rejected generically or not; add explicit assertions/error text and remove only the new `telemetry` key from `V2_ONLY_POLICY_KEYS` as a measured mutant.)
8. **Secret redaction:** raw `OTEL_EXPORTER_OTLP_HEADERS` and host-policy `telemetry.headers` values never appear in `RunPolicySnapshot`, `/brl-subagent policy` output, exporter logs, or child `bash` environments (sandboxed and unsandboxed). (Pre-fix: headers not handled.)
9. **File sink hardening:** `BRL_OTEL_FILE` writes pure OTLP JSONL at `0o600` (`fchmodSync`) with `O_NOFOLLOW` (symlink refused, fail-soft on write errors), and an unreachable/timeout collector never fails, blocks, or slows subagent settlement or `session_shutdown` (bounded flush ≤2s after reap). (Pre-fix: no sink/exporter.)
10. **Bounded queue:** overflow drops oldest entries and emits a rate-limited warning without throwing or blocking. (Pre-fix: no queue.)

**Regression controls — must hold before and after:** zero new runtime dependencies and `architecture-rules.test.ts` green; existing suite/typecheck/imports/vocabulary/changelog/test-budget checks green; no change to `WorkflowDispatchSnapshot`, `WORKFLOW_RECORD_VERSION = 1`, or existing `SAFE_ENV_KEYS` secret boundary.

**Acceptance commands required at the PR:** `npm run typecheck`, `npx vitest run`, `npm run check:imports`, `npm run docs:arch`, `npm run docs:decisions`, `node scripts/check-vocabulary.mjs`, `node scripts/check-changelog.mjs --branch dev`, `node scripts/check-test-budget.mjs --flow --base origin/dev --head HEAD`, and `src/__tests__/architecture-rules.test.ts`.

confirmed: 2027-01-01 by azmeen
