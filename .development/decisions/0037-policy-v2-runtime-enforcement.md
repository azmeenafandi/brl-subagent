# 0037. Policy v2 — Repo-Local Path Denies, Per-Run Budget Ceilings, and Inline DLP Redaction

- **Status:** Accepted
- **Date:** 2026-12-27
- **Issues:** #739

## Context

ADR 0034 established Policy v1 as a strict pre-spawn governor (`version: 1`, flat ceilings, two-tier monotonic merge, fail-closed schema/trust checks). Three runtime security gaps remained after the live budget circuit breaker and ground-truth audit log landed:

1. Repo-local secrets (`.env`, `.env.*`, `config/secrets/**`, `*.pem`) were readable inside `cwd`; the credential denylist only covered `$HOME` paths.
2. Sensitive credentials returned by tools entered LLM context and persisted logs/summaries/audit arguments unredacted.
3. The per-run budget caps introduced by #737 (`maxRunCostUsd`, `maxTokens`) were callable but could not be tightened by policy.

Policy v1 deliberately stopped at the pre-spawn boundary. Policy v2 extends the boundary to runtime enforcement while keeping `version: 1` documents strictly validated against the frozen v1 keyset.

## Decision

### Schema and merge

- **D1. Versioned schema.** `validatePolicyDocument` accepts `version: 1 | 2`. v1 documents reject every v2-only key; v2 documents add `maxRunCostUsd` (positive finite number), `maxTokens` (positive integer), `deniedReadPaths` / `deniedWritePaths` (repo-relative glob arrays), and `dlp` (`mode: "audit" | "redact" | "block"`, `builtin`, `customPatterns`, `allowlistPatterns`). Unknown keys fail closed at every depth.
- **D2. Monotonic merge.** numeric per-run ceilings take `min`; denied path lists union; DLP `mode` takes the stricter tier (`audit < redact < block`); `builtin` defaults to `true` and can only be enabled (never disabled) by the repo tier; `customPatterns` union by id with the host definition winning a duplicate id.
- **D3. Host-only DLP allowlist.** `dlp.allowlistPatterns` is accepted at the host tier only. Its presence in a repo document fails closed at load time so an untrusted cloned repository cannot suppress host-mandated secret redaction. Custom and allowlist regexes are validated fail-closed (length/control-character bounds, no backreferences, no nested/stacked quantifiers, valid regex compilation).
- **D4. Budget ceilings and snapshot fidelity.** `PolicyExplicitFlags` gains `maxRunCostUsd` and `maxTokens`. Explicit call/preset values over a policy ceiling refuse pre-spawn naming the tier and rule; omitted caps adopt the ceiling transparently. A policy-adopted cap is never written into `originalParams` or `WorkflowDispatchSnapshot`, so tightening policy later cannot produce a false explicit-conflict refusal on `retryRunId` or `resumeWorkflowId`.

### Runtime path denies and glob semantics

- **D5. Pure-TS repo-relative globs.** `src/policy-glob.ts` matches `*`, `**`, `?`, and dotfiles deterministically with no runtime dependency. Patterns without `/` match basenames at any depth; `dir/**` matches the directory and descendants. Matching resolves both lexical and canonical `realpath` targets inside `cwd`; a symlink that resolves outside the repository root is rejected fail-closed. Path denies are evaluated dynamically in the hidden runtime extension (`tool_call` hook) on `read`/`write`/`edit`/`ls`/`grep`/`find`, and mirrored in `src/sandbox-fs.ts` for the sandboxed file operations. Search tools (`grep`/`find`) also fail closed when their search root can reach an existing denied read path.
- **D6. `bash` blind spot (ADR 0034 D5 parity).** `bash` cannot parse repo-local globs, so when `deniedReadPaths` or `deniedWritePaths` is active and the resolved effective toolset contains `bash` or opaque extension tools, policy auto-promotes an omitted/default `sandbox: "none"` to `"os"` (recorded as an applied policy rule before `validateSandboxPreflight`). An explicit caller/preset `sandbox: "none"` refuses pre-spawn naming the path-deny rule and tier.
- **D7. Sandbox seam.** `SandboxPolicy` carries the repo-local glob lists. Seatbelt profiles compile the globs into native SBPL regex path rules. Linux `bwrap` and Docker expand matching existing paths inside `cwd` at spawn time into `/dev/null`/`tmpfs` masks (denied reads) and read-only overlays (denied writes). The Linux/Docker boundary is explicit: newly created matching files inside a single `bash` call are not masked retroactively by spawn-time expansion; file-tool hooks and Seatbelt regexes still enforce them.

### Inline DLP and audit/compliance surfaces

- **D8. Hidden runtime extension.** `src/policy-runtime-extension.ts` is shipped in `src/` but not listed in `package.json` `pi.extensions`. Foreground runs load it with `-e` and a `0o600` manifest under `<scratch-root>/policy/`; background runs load an in-memory `InlineExtension` and fail-closed verify both `tool_call` and `tool_result` handlers. The manifest env key `BRL_POLICY_RUNTIME` is stripped from child `bash` environments across sandboxed and unsandboxed seams, and the unsandboxed bash hook strips all hidden extension keys so the output-contract and policy-runtime extensions compose without duplicate tool registration.
- **D9. DLP modes.** `audit` detects matches, records `dlpAction: "audit"` + rule IDs, and passes content through. `redact` replaces matched spans in text blocks with deterministic `[REDACTED:<ruleId>]`, returns only `content` so Pi drops `structuredContent`, and records `dlpAction: "redact"`. `block` replaces the result with an error refusal (`isError: true`, no secret bytes, no structured payload) and records `dlpAction: "block"`. Built-in detectors cover high-confidence AWS/GitHub/GitLab/OpenAI/Anthropic/Google keys, PEM private keys, Bearer/Basic auth, DSN credentials, and generic credential assignments; host allowlisting suppresses matched false positives.
- **D10. Single-writer audit and scrubbing.** `<scratch-root>/audit/<runId>.jsonl` remains written only by the parent `AuditSession`. Background policy events arrive through an in-memory callback from the extension factory; foreground events arrive through a `0o600` sidecar under `<scratch-root>/policy/` replayed by `runner.ts`. `AuditSessionOptions.scrubText` scrubs `command`/`argsSummary` before persistence. Per-run loggers are wrapped with `wrapLoggerWithDlp` instead of mutating global logging state, and persisted run `outputSummary`/`fullOutput` are scrubbed in `redact`/`block` mode. `buildSecretsExposureReport` surfaces `policyDecision: "deny"` and `dlpAction` entries with rule IDs.
- **D11. Per-unit propagation.** Unit policies evaluate per unit `cwd` and thread their effective budget ceilings, path denies, and DLP config through single, chain, parallel, graph, background fan-out, background single, and durable workflow spawns.

## Alternatives rejected

- **Shell command regex/AST filtering:** brittle and bypassable; the sandbox auto-promotion reuses the existing OS/Docker containment instead.
- **Repo-tier allowlists:** lets a cloned repository suppress operator-mandated redaction.
- **Post-hoc log-only scrubbing:** secrets would already have entered LLM context; the `tool_result` hook rewrites content in flight and drops structured payloads.
- **Cross-process audit appends from child extensions:** concurrent `O_APPEND` writers from foreground/background children violate the single-writer invariant; parent replay/sidecar keeps one writer.

## Consequences

- Adds zero runtime dependencies; new pure modules are `src/policy-glob.ts`, `src/dlp.ts`, and the hidden `src/policy-runtime-extension.ts`.
- Policy v1 files behave identically; with no policy files or no v2 runtime rules, dispatch, tool execution, logs, audit entries, and outputs remain byte-identical.
- `/brl-subagent policy` displays v2 rules with `[host]`/`[repo]` provenance.
- The Linux/Docker spawn-time mask boundary for newly created bash-written files is documented rather than claimed closed.
