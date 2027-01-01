# 0038. Zero-Dependency OpenTelemetry (OTel GenAI) OTLP/HTTP Export and W3C Traceparent Propagation

- **Status:** Accepted
- **Date:** 2027-01-01
- **Issues:** #740

## Context

Telemetry in brl-subagent was local-only: an in-memory lifecycle event bus, local JSONL logs, and on-demand SLA metrics over local run records. There was no distributed trace correlation across conductor → workflow wave → subagent → recursive grandchild → tool calls, and no standards-compliant export to external OTel backends. The repository's architecture rule enforces **zero runtime dependencies**, so adding `@opentelemetry/*` SDK packages would break the contract.

## Decision

### Zero-dependency OTLP/HTTP JSON

- **D1. Pure W3C trace context (`src/otel-context.ts`).** Parse/validate lowercase `traceparent`/`tracestate`, reject malformed versions and all-zero IDs, and mint cryptographically random 16-byte trace IDs / 8-byte span IDs with `node:crypto`. Incoming `TRACEPARENT`/`TRACESTATE` on conductor startup link the root `conductor.dispatch` span into an upstream trace.
- **D2. Pure OTLP JSON (`src/otel-exporter.ts`).** `ExportTraceServiceRequest` (`resourceSpans`) and `ExportMetricsServiceRequest` (`resourceMetrics`) are serialized in-tree; Node 22 `fetch` POSTs `application/json` to `/v1/traces` and `/v1/metrics` with `OTEL_EXPORTER_OTLP_ENDPOINT`, signal-specific endpoint env vars, and `OTEL_EXPORTER_OTLP_HEADERS`. No gRPC/protobuf transport.
- **D3. Signals and hierarchy.** Spans follow OTel GenAI (`gen_ai.*`) conventions: `conductor.dispatch` → `workflow.wave` (chain/graph) → `subagent.run` → `gen_ai.turn` / `gen_ai.tool.call`. Run/tool spans carry the `brl.*` governance attributes (`run_id`, `mode`, `sandbox`, `cost_usd`, `error_category`, `budget.breached`, `policy.deny_count`, `dlp.match_count`, tool `policy.decision`, `dlp.action`, `dlp.matches` rule IDs only). Metrics are `gen_ai.client.token.usage`, `gen_ai.client.operation.duration` (histogram), and `brl.subagent.cost.usd`, tagged with provider/model/status/mode.
- **D4. Delivery and local sink.** Best-effort bounded batch queue (oldest dropped on overflow with a rate-limited warning), short per-request timeout, never throwing into execution. Optional `BRL_OTEL_FILE` appends pure OTLP JSONL at `0o600` with `O_NOFOLLOW` (symlink refused, fail-soft). `src/index.ts` calls bounded `flushOtel(2000)` in `session_shutdown` after `reapActiveChildren`. When no endpoint/file/host telemetry is configured the tracer/meter is a strict no-op: zero timers, network calls, or files.
- **D5. Host-tier configuration and Policy v2 seam.** Host-tier `telemetry` (`endpoint`, `tracesEndpoint`, `metricsEndpoint`, `serviceName`, `headers`) is accepted in Policy v2 only; v1 documents and any repo-tier presence fail closed at load time. Env vars override host-policy fields deterministically. Raw headers are never serialized into `RunPolicySnapshot`, `/brl-subagent policy`, or exporter logs (`sanitizeTelemetryForOutput` shows `[REDACTED]`).
- **D6. Privacy default and DLP.** Metadata-only by default — task prompts, file contents, tool arguments, and tool outputs never enter span attributes. Explicit opt-in (`OTEL_GENAI_CAPTURE_CONTENT=true` / `BRL_OTEL_CAPTURE_CONTENT=true`) routes captured strings through `src/dlp.ts`: `redact` rewrites via `redactDlpText`, `block` suppresses to `[BLOCKED_BY_DLP]`, and `audit` keeps text while emitting rule IDs only.
- **D7. Propagation isolation.** `TRACEPARENT`/`TRACESTATE` (and non-secret export targets) reach foreground `pi` children only via explicit `envOverrides` in `src/runner.ts`, never through `SAFE_ENV_KEYS`. `OTEL_EXPORTER_OTLP_HEADERS` and `BRL_OTEL_FILE` are stripped from child `bash` environments across sandboxed and unsandboxed hooks; plain foreground runs (no sandbox/policy/contract extension) load the tiny hidden `src/otel-env-extension.ts` bash override when a sensitive key is forwarded, so child shells cannot read the OTLP file path while recursive grandchildren still inherit the export target in their `pi` env. Background sessions never mutate `process.env.TRACEPARENT`; each run threads an explicit `traceContext` through `BackgroundAgentSpawnRequest` / `spawnBackgroundSession`. `SubagentRun["originalParams"]` carries optional `traceparent`/`tracestate` so a transport auto-retry — which runs outside the original delegate ALS — resumes under the original trace. Durable `WorkflowRecord` v1 persists optional `traceparent`/`tracestate` directly on the record (outside `WorkflowDispatchSnapshot`) so `resumeWorkflowId` continues under the same root trace.

## Alternatives rejected

- **`@opentelemetry/*` SDK or protobuf/gRPC transport:** breaks the zero-runtime-dependency invariant enforced by `architecture-rules.test.ts` and adds unnecessary weight for OTLP/HTTP JSON.
- **Repo-configurable telemetry endpoints:** an untrusted cloned repository could redirect trace data (with secrets and tool metadata) to an attacker-controlled collector; telemetry is host-tier only.
- **Mutating `process.env.TRACEPARENT` for background runs:** concurrent in-process sessions would cross-contaminate trace IDs; explicit per-run context threading avoids it.
- **Default content capture:** prompts and tool payloads are sensitive; opt-in with DLP gating preserves privacy.

## Consequences

- Adds zero runtime dependencies; new modules are `src/otel-context.ts`, `src/otel-exporter.ts`, `src/otel-instrumentation.ts`, `src/otel.ts`, and the hidden `src/otel-env-extension.ts`.
- With no OTel configuration, dispatch and settlement behavior is unchanged and dormant (no timers/network/files).
- Policy v1 files remain byte-identical; repo-tier telemetry attempts fail closed pre-spawn.
- Trace continuity spans foreground and recursive subagents, background sessions, and durable workflow resumes; external backends (Grafana Tempo/Prometheus, Datadog, Honeycomb, Langfuse) can ingest standard OTLP/HTTP JSON.
