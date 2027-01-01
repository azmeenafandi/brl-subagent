# brl-subagent

> Multi-agent orchestration extension for [pi](https://github.com/earendil-works/pi), enabling single, chain, parallel, and dependency-graph delegation to isolated subagents with per-step model routing, tool scoping, sandboxing, and background execution.

**Version:** 3.2.0 · **Author:** Azmeen Afandi / [Beeroo Labs](https://beeroolabs.com) · **Licence:** MIT

## Table of Contents

- [Background](#background)
- [Install](#install)
- [Usage](#usage)
- [Presets and Task Templates](#presets-and-task-templates)
- [Safety, Isolation, and Recovery](#safety-isolation-and-recovery)
- [Reference](#reference)
- [Contributing](#contributing)
- [Licence](#licence)

## Background

Complex coding sessions tend to accumulate noisy context quickly. Researching an unfamiliar module, auditing a pull request, and running exploratory edits inside one conversation can crowd out the main task and waste tokens on work that only needs a concise summary.

`brl-subagent` addresses this by giving your pi session a single `delegate_task` tool that spawns isolated subagents. Each subagent runs with its own context window, model, thinking-level ceiling, and tool permissions. Your main session stays focused on orchestration while delegated runs report back cleanly, either inline or asynchronously in the background.

Key capabilities include:

- **Multi-step orchestration:** Run standalone tasks, sequential chains, parallel batches, or dependency-ordered graphs with per-step model and tool routing.
- **Background execution with live control:** Launch long-running subagents without blocking your session, monitor them in real time, steer them mid-run, or abort live sessions cleanly with `stop_subagent`.
- **Presets and file-backed templates:** Scope tool access through reusable personas and parameterised Markdown task templates that live alongside your repository.
- **Layered safety boundaries:** Combine git worktree isolation, dry-run diff previews, OS or Docker sandboxes, capability pre-flight checks, session cost limits, and per-agent timeouts.
- **Verified behaviour:** Every dispatch contract is pinned against the real pi SDK by a 4200+ test suite, alongside owner-only persistence (`0o700` directories and `0o600` files) and sanitised error paths.

## Install

Requires [pi](https://github.com/earendil-works/pi) (`>= 1.8.0`). Install globally for all projects or locally inside a single repository:

```bash
# Global (all projects)
pi install npm:brl-subagent

# Project-local (commit .pi/settings.json to share with your team)
pi install -l npm:brl-subagent
```

Pi loads the extension automatically after installation. Updates and removal follow the standard package commands:

```bash
pi update --extensions
pi remove npm:brl-subagent
```

## Usage

### Single Delegation

Pass a clear task description to `delegate_task`. Subagents do not inherit your conversation history, so self-contained instructions produce the most reliable results.

```typescript
// Runs in the background by default under approvalMode: "auto"
delegate_task({
  label: "auth-audit",
  task: "Audit src/auth/ for token validation edge cases and summarise findings.",
  preset: "security-auditor",
  thinkingLevel: "high",
});

// Runs inline when the next step needs the answer immediately
delegate_task({
  task: "List all exported functions in src/scheduler.ts.",
  tools: ["read", "grep"],
  background: false,
});
```

### Multi-Step Modes

Beyond single tasks, `delegate_task` supports three multi-step shapes. Per-step overrides are accepted for `model`, `thinkingLevel`, `tools`, `excludeTools`, `noBuiltinTools`, `systemPrompt`, `inheritSystemPrompt`, `outputFile`, `outputSchema`, `timeout`, and `cwd`.

- **`chain` (sequential):** Steps execute in order, and `{previous}` (or dot-paths like `{previous.verdict}`) injects the prior step's output into the next prompt — pretty-printed `structuredOutput` JSON when present, else final text. Chains stay foreground by default; pass explicit `background: true` to run as a durable background workflow.
- **`tasks` (parallel):** Independent tasks execute concurrently, up to 8 at a time. Under an effective `approvalMode` of `auto`, `tasks` fans out into one background subagent per item (returning one ID per task and waking the conductor once per agent). Pass `background: false` to run the batch in the foreground.
- **`graph` (dependency-ordered):** Nodes declare `dependsOn` edges and run in waves. Output from a node is referenced using `{<nodeId>}` or dot-paths like `{<nodeId>.findings.0.file}` (missing dot-paths fail closed pre-spawn). Graphs stay foreground by default; pass explicit `background: true` to run as a durable background workflow. Failing nodes skip transitive dependents while independent sibling branches finish.

```typescript
// Parallel worktree fan-out with per-step model routing
delegate_task({
  gitMode: "worktree",
  tasks: [
    {
      label: "refactor-parser",
      task: "Refactor src/parser.ts to remove duplicate token checks.",
      model: "deepseek/deepseek-flash",
      priority: "high",
    },
    {
      label: "add-tests",
      task: "Add boundary tests for src/parser.ts in src/__tests__/parser.test.ts.",
      priority: "normal",
    },
  ],
});
```

Per-step `priority` (`critical`, `high`, `normal`, or `low`) is supported on `tasks` and `graph` items so higher-priority units claim concurrency slots first. Chain steps hold a single slot for their full duration, so array order already determines execution order.

Per-step `model` overrides are validated against your model catalog and provider authentication before launch. Unavailable or malformed step overrides fall back to the global subagent model with a warning, and a valid global model must still be configured.

### Companion Background Tools

Three companion tools manage active background subagents and durable workflows:

| Tool | Purpose |
|---|---|
| `get_subagent_result` | Poll status and retrieve output, diffs, or final metadata for a background run or durable workflow (`workflowId`). |
| `steer_subagent` | Queue a steering message for delivery after the agent's current tool call completes. |
| `stop_subagent` | Abort a live background dispatch (and any automatic transport retry tied to it) or durable workflow (`workflowId`) cleanly. |

`stop_subagent` accepts either a full `agent_id` / `workflowId` or a unique 8-character hex prefix (failing closed on ambiguity). Calling it aborts the live session where one exists (or each live node session for a workflow) rather than merely flipping a status flag; records on disk with no live session behind them are settled by status alone. Partial worktree edits are committed before the worktree directory is removed (unless `worktreePolicy: "diff-and-discard"` is set), and the persisted run record is re-read to confirm a terminal state. Scope is automatic `transport` retries only: manual retries started through `retryRunId` are left untouched unless you stop their own IDs directly. Already-terminal dispatches succeed as an idempotent no-op.

## Presets and Task Templates

Presets and templates serve complementary roles. A **preset** defines the subagent's persona, tool boundaries, and default thinking level, whereas a **template** captures a reusable, multi-line task prompt with `${param}` slots filled at call time.

Both are plain Markdown files with YAML frontmatter, so you can edit them in your preferred editor and version them alongside your code. Custom files survive `pi install` updates and follow a clear precedence order:

`project (.pi/brl-subagent/) > global (~/.pi/agent/brl-subagent/) > built-in`

### Custom Presets

Place custom presets in `.pi/brl-subagent/presets/<name>.md` (project) or `~/.pi/agent/brl-subagent/presets/<name>.md` (global). Inline YAML comments are not supported by the parser, so place comments on their own `#` lines.

```yaml
---
name: my-preset
description: Debug with verbose thinking
# Optional: pin a model (falls back to the configured model if unavailable)
model: deepseek/deepseek-flash
tools:
  - read
  - bash
# Optional: capture findings to a file (requires the write tool)
outputFile: findings.md
# Optional: validate typed structured output inline (single-line JSON) ...
# outputSchema: {"type":"object","properties":{"verdict":{"type":"string"}},"required":["verdict"]}
# ... or load a sibling JSON Schema file contained in this preset directory
# outputSchemaFile: reviewer.schema.json
thinkingLevel: high
---
```

A preset `outputFile` requires the `write` tool, so excluding `write` causes a hard pre-dispatch error. Timeouts are intentionally excluded from presets because deadlines belong to the call or template rather than the persona. A preset may declare either inline `outputSchema` or a contained sibling `outputSchemaFile` (not both); an invalid custom schema warns and skips the preset at load time.

### Custom and Built-in Templates

Place custom templates in `.pi/brl-subagent/templates/<name>.md` (project) or `~/.pi/agent/brl-subagent/templates/<name>.md` (global). The Markdown body below the frontmatter becomes the task prompt.

```yaml
---
name: pr-review
preset: code-reviewer
thinkingLevel: medium
---
Review pull request ${pr} in this repository.

Focus on:
- correctness bugs and race conditions
- naming and style consistency
- missing test coverage

Report findings as a numbered list with file:line references.
```

Supported template frontmatter fields:

| Field | Type | Description |
|---|---|---|
| `name` | string | Required template identifier used in `delegate_task`. |
| `description` | string | Short summary shown in `/brl-subagent templates`. |
| `preset` | string | Companion preset applied when the template runs. |
| `thinkingLevel` | string | `off`, `minimal`, `low`, `medium`, `high`, or `xhigh`. |
| `outputFile` | string | Destination file path (supports `${param}` placeholders). |
| `outputSchema` | JSON string | Inline JSON Schema object (top-level `type: "object"`) for typed structured output. |
| `timeout` | number | Maximum run duration in milliseconds. |
| `tools` | list | Explicit tool allowlist (empty list disables all tools). |
| `excludeTools` | list | Tool names to disable. |
| `noBuiltinTools` | `"true"` / `"false"` | Disable all pi built-in tools. |
| `inheritSystemPrompt` | `"true"` / `"false"` | Override system-prompt inheritance (defaults to `true`). |

Nine lightweight built-in templates ship with the package as starting points. Copy any of them into your project's `templates/` directory to customise them:

| Template | Companion Preset | Thinking Level | Default Task Shape |
|---|---|---|---|
| `code-review` | `code-reviewer` | `medium` | Review `${target}` for correctness, security, and style |
| `security-audit` | `security-auditor` | `high` | Audit `${target}` for injection, authorisation, secrets, and dependencies |
| `write-tests` | `test-engineer` | `medium` | Write tests for `${file}`, including edge cases |
| `debug-issue` | `debugger` | `medium` | Reproduce, isolate, and fix `${symptom}` |
| `refactor` | `refactorer` | `medium` | Refactor `${target}` while preserving behaviour |
| `write-docs` | `tech-writer` | `low` | Document `${topic}` with a practical example |
| `analyze-data` | `data-analyst` | `medium` | Analyse `${dataset}` for patterns, outliers, and trends |
| `implement-feature` | `dev-agent` | `medium` | Implement `${feature}` according to project conventions |
| `prototype` | `rapid-prototyper` | `low` | Prototype `${idea}` rapidly, favouring working code over polish |

Invoke a template by passing its name and filling every `${param}` slot in `params`:

```typescript
delegate_task({
  template: "code-review",
  params: { target: "https://github.com/org/repo/pull/42" },
});
```

Missing slots fail the call with an error naming the omitted keys, whereas extra keys in `params` are ignored. Resolution follows one strict precedence chain (highest first):

`explicit delegate_task param > template field > preset defaults > config fallback`

Three interaction rules are worth keeping in mind:

- **Tool lists replace rather than merge:** A template's `tools` list completely overrides its referenced preset's `tools` (the same applies to `excludeTools` and `noBuiltinTools`), although unset fields are still inherited from the preset.
- **Auto-routing is suppressed for templates:** Specifying a `template` signals explicit intent, so a preset-less template runs without a preset rather than triggering keyword auto-routing.
- **Dangling preset references warn at session start:** Referencing a nonexistent preset name produces a visible startup warning so typos do not silently downgrade a delegation.

## Safety, Isolation, and Recovery

### Background Defaults and Approval Modes

Leaving `background` omitted resolves the execution mode from the effective `approvalMode` (per-call parameter first, then configured default):

| Call Shape | Effective `approvalMode` | Default Execution Mode |
|---|---|---|
| Single task or `tasks` | `auto` | Background |
| Single task or `tasks` | `writes` or `always` | Foreground |
| `chain` or `graph` | Any | Foreground (pass explicit `background: true` for a durable workflow) |
| Explicit `true` or `false` | Any | Honoured as given |

Background sessions have no interactive approval prompt, so `approvalMode: "always"` is rejected up front and `"writes"` auto-approves with a logged warning. For security, background sessions disable extension discovery, project skills, and global skills from disk — the only exceptions are an explicitly configured `brl-subagent.backgroundGuard` project extension and hidden internal extensions registered by the runtime. Tasks that depend on installed skills or third-party extension tools should run in the foreground instead.

Session cost limits are enforced before spawning in both modes **and live mid-run**. For a background `tasks` fan-out or workflow, the entire batch is validated and cost-checked up front before any subagent starts, and durable workflow waves halt when a session-cap breach trips.

**Live budget circuit breaker:** The session cap (`sessionCostLimit` or Policy v1 `maxCostUsd`) sums uncapped settled session spend plus live in-flight spend across all active foreground and background runs, evaluated against the tightest effective session limit among the current dispatch and active runs. A session-cap breach aborts **all** in-flight runs with `errorCategory: "budget_exceeded"` and rejects new spawns while the breach holds; raising the limit above settled spend or resetting the session recovers. Per-run caps `maxRunCostUsd` (positive finite USD) and `maxTokens` (positive integer cumulative total tokens across assistant turns, toolResult usage, usage entries, and compaction/branch-summary usage) are available on `delegate_task`, per-unit `chain`/`tasks`/`graph` entries, and preset frontmatter; a per-run breach aborts only that run. Foreground breaches use the hard-abort escalation path; background breaches persist a terminal budget snapshot before calling `session.abort()`. Invalid caps fail closed pre-spawn naming the field. `budget_exceeded` is never auto-retried, is counted as an SLA failure, and declared caps survive explicit `retryRunId` retries. When `sessionCostLimit` and Policy `maxCostUsd` are 0 and no per-run cap is set, behavior is unchanged.

### Git Isolation and Dry-Run Previews

Three `gitMode` options control how file edits touch your repository:

- **`worktree`:** Runs each subagent inside a linked git worktree under the scratch root on a dedicated `brl-subagent-*` branch. Your host checkout and uncommitted edits stay untouched, making this mode safe for concurrent `tasks` fan-out, `chain`, and `graph` (each node branches from its upstream commit SHA; multi-parent DAG joins merge in deterministic ID order and fail closed on conflict). Teardown follows `worktreePolicy`: `keep-branch` (default for background and `tasks`), `diff-and-discard`, or `auto-merge` (a three-way merge onto the base branch that falls back safely to `keep-branch` on conflicts or a dirty host tree). Intermediate non-leaf workflow branches are pruned after clean terminal settlement. Repositories can opt into zero-hook dependency symlinks (such as `node_modules`) by setting `"brl-subagent": { "worktreeShare": ["node_modules"] }` in `package.json`; symlinks are unlinked before committing or diffing.
- **`branch`:** Creates an in-place work branch, captures the diff on completion, and switches back. This mode requires a clean working tree and is rejected for background fan-out.
- **`none`:** Runs directly in the target directory without git branch management.

Setting `dryRun: true` runs single, `tasks`, `chain`, or `graph` dispatches in disposable worktrees with `diff-and-discard` enforced unconditionally, returning structured diffs in `details.diffFiles` and discarding all intermediate and leaf branches afterwards even on failure, abort, stop, or crash-abandon.

### Execution Sandboxes

Set `sandbox` via `delegate_task`, a preset, or `/brl-subagent sandbox` to confine subagent execution:

- **`os` (Tier 1):** Uses Linux `bwrap` or macOS `sandbox-exec` across file, search, and `bash` tools. Writes are confined to `[cwd, BRL_SCRATCH]`, `.git` is read-only, host credential paths are masked, MCP and extra extensions are disabled, and outbound network access is blocked unless `sandboxNetwork: true` is passed.
- **`docker` (Tier 2):** Runs `bash`, `find`, and `grep` inside an ephemeral `docker run --rm --pull=never` container with policy roots bind-mounted at matching paths, host UID/GID mapping, and `--network=none` by default. Requires an explicit local image via `package.json` (`brl-subagent.sandboxDockerImage`) or `BRL_SANDBOX_DOCKER_IMAGE`.
- **`none`:** Runs unsandboxed (default).

Both sandbox tiers fail closed before spawning if the required runtime, daemon, or local image is unavailable. Additional read-only host mounts can be declared via `sandboxReadOnlyPaths` (per call or preset) or in `package.json` under `brl-subagent.sandboxReadOnlyPaths`.

### Declarative Policy-as-Code

Operators and repositories can enforce pre-spawn governance with two canonical JSON policy files (no JS evaluation, no external dependencies):

- **Host/operator tier:** `<agentDir>/brl-subagent/policy.json` (respecting `PI_CODING_AGENT_DIR`; default `~/.pi/agent/brl-subagent/policy.json`).
- **Repo tier:** `<repoRoot>/.pi/brl-subagent/policy.json` (anchored at the repository root so a subdirectory cannot bypass it; works in non-Node repositories and stays separate from fail-open `package.json` project flags).

Schema v1 is a flat ceiling document with `"version": 1` and strict validation (unknown top-level keys fail closed): `minSandbox`, `minSandboxForWrites` (`none`/`os`/`docker`), `allowSandboxNetwork`, `requiredGitModeForWrites` (`branch`/`worktree`), `allowedGitModes`/`deniedGitModes`, `allowedModels`/`deniedModels` (`provider/id` or `provider/*`, case-insensitive), `allowedTools`/`deniedTools`, `maxTimeoutMs`, `maxCostUsd`, `maxConcurrency`, and `maxDepth`. Policy v1 documents remain strictly validated against the frozen v1 keyset.

Schema v2 (`"version": 2`) adds runtime governance on top of the v1 keyset: per-run budget ceilings `maxRunCostUsd` (positive finite USD) and `maxTokens` (positive integer), repo-relative path denies `deniedReadPaths` and `deniedWritePaths` (globs supporting `*`, `**`, `?` and dotfiles, resolved lexically and canonically inside `cwd`), and inline DLP `dlp: { mode: "audit" | "redact" | "block", builtin?, customPatterns?, allowlistPatterns? }`. `dlp.allowlistPatterns` is accepted at the host tier only; its presence in a repo policy fails closed at load time. Custom and allowlist regexes fail closed on invalid or ReDoS-unsafe patterns (backreferences, nested/stacked quantifiers).

Two-tier merge is strictly monotonic — the repo tier may only tighten the host ceiling, never loosen it: sandbox floors take the stronger tier, `allowSandboxNetwork` is `host && repo`, `requiredGitModeForWrites` prefers `worktree`, numeric ceilings (including per-run budget caps) take the minimum, allowlists intersect, denylists and denied path lists union, DLP mode takes the stricter tier (`audit < redact < block`), built-in detectors can only be enabled, custom patterns union, and every effective rule keeps `[host]`/`[repo]` provenance. Omitted call/preset fields adopt the effective floors/ceilings transparently; explicit conflicts (call parameter or preset) refuse pre-spawn with the tier and violated rule named before any run record, worktree, or scratch directory exists. Policy-adopted `maxRunCostUsd`/`maxTokens` are not written into `originalParams` or `WorkflowDispatchSnapshot`, so later policy tightening does not cause false explicit-conflict refusals on `retryRunId` or `resumeWorkflowId`. Write-capability qualifiers (`minSandboxForWrites`, `requiredGitModeForWrites`) apply only to tasks whose resolved effective toolset contains `write`, `edit`, or `bash`; strictly read-only tasks stay lightweight. When `deniedReadPaths`/`deniedWritePaths` are active and `bash` (or opaque extension tools) survives, an omitted `sandbox` auto-promotes to `"os"` so shell commands cannot bypass path denies, while an explicit `sandbox: "none"` refuses pre-spawn naming the path-deny rule and tier. Absent policy files are unconstrained; present unreadable, symlink-escaping, untrusted, unknown-version, or schema-invalid policy files fail closed pre-spawn. Policy is re-read fresh on every dispatch, including `retryRunId`, `resumeWorkflowId`, and transport auto-retry, and per-unit policy v2 rules evaluate against each unit's own `cwd` across single, chain, parallel, graph, background fan-out, and durable workflows.

DLP runs in a hidden internal runtime extension on every file/search/bash tool call and tool result: `deniedReadPaths`/`deniedWritePaths` block matching file-tool calls (and grep/find searches that can reach an existing denied path), recording `policyDecision: "deny"` in `<scratch-root>/audit/<runId>.jsonl`. `dlp.mode: "audit"` detects matches and passes content through; `"redact"` rewrites matched secret spans to `[REDACTED:<ruleId>]` before LLM context (and drops `structuredContent`), and scrubs persisted summaries, per-run logs, and audit arguments; `"block"` replaces the result with an error refusal carrying no secret bytes. Denials and DLP hits surface in `/brl-subagent compliance` via `buildSecretsExposureReport`. With no policy files or no v2 runtime rules, behavior is unchanged.

Use `/brl-subagent policy` (or the config menu's **View Effective Policy** row) to inspect the loaded host/repo paths, the effective merged v1/v2 rules, and the owning tier for each active rule. When no policy files exist, behavior is unchanged.

### Typed Output Contracts

Pass `outputSchema` on a single, `tasks`, `chain`, or `graph` dispatch (or on a preset) to require validated structured output. The schema must be a JSON Schema object with top-level `type: "object"`; boolean/non-object schemas and remote `$ref` URLs are rejected pre-spawn. Precedence is per-unit `outputSchema` > call-level `outputSchema` > preset `outputSchema`/`outputSchemaFile`, and the resolved schema is snapshotted for retries.

While a contract is active, the subagent receives a deterministic schema instruction section and may call the internal `submit_output` tool. The last valid call wins; validation failures are returned live with exact JSON-path errors so the subagent can correct itself. If `submit_output` is never validly called (for example with `tools: []`), the run falls back to `outputFile` when set and readable, or to the final assistant text, accepting only a single raw JSON value or one fenced ```json block. Clean-exit validation failure settles the run as `failed` with `errorCategory: "schema_violation"` (never transport-retried), JSON-path diagnostics, standard worktree teardown, and no `structuredOutput`.

Accepted `structuredOutput` is capped at 256 KB serialized JSON and appears in full on `SubagentResult`, `SubTaskResult`, `get_subagent_result` details, and completion wake details; inline wake/result text renders a bounded 8 KB summary. `outputSchema` and `outputFile` may be combined independently: a successful `submit_output` supplies `structuredOutput` without overwriting `outputFile`. Dispatches without `outputSchema` remain byte-identical.

### Capability Pre-Flight and Empty Tool Lists

Capability pre-flight checks run prior to spawning to verify whether the resolved toolset can plausibly complete the task (for example, blocking an execution or test task that lacks `bash`, or a search task that lacks `find`, `ls`, `grep`, and `bash`). Passing `force: true` downgrades capability blocks to warnings, although requesting `outputFile` without a write tool remains a hard error.

Passing an empty allowlist (`tools: []`) explicitly requests zero tools (`--no-tools` in foreground mode and an empty tool set in background mode). This setting restricts what the model can invoke; it is not a replacement for OS or Docker sandboxing, as foreground child processes still initialise configured extensions and hooks at startup.

### Timeouts, Retries, and Crash Recovery

- **Deadlines:** Foreground runs enforce explicit `timeout` values with `SIGTERM` (5-second grace period) followed by `SIGKILL`. Background runs default to a 30-minute deadline unless an explicit `timeout` is provided; expiry aborts the session and records the run as `failed` with `errorCategory: "timeout"`.
- **Manual retries (`retryRunId`):** Pass a failed or interrupted run's ID to re-run it with its recorded parameters and execution shape (including `background`, `gitMode`, `worktreePolicy`, `dryRun`, `approvalMode`, `force`, and sandbox settings). Explicit parameters on the retry call override the recorded values. Multi-step `chain`, `tasks`, and `graph` shapes are not replayed as batches; individual unit runs retry as single foreground tasks unless `background: true` is passed.
- **Automatic transport retry:** A background run that fails due to a transient connection or network error is re-dispatched once automatically with a bounded `<resume-context>` block in its system prompt, pointing the subagent to surviving files, its progress bank, and the prior session log so finished work is not repeated.
- **Interrupted runs:** Runs whose conductor exited unexpectedly are surfaced as **Interrupted** in `/brl-subagent history` and `/brl-subagent retry`, where you can either re-run them via `retryRunId` or abandon them cleanly. Interrupted or failed durable `chain`/`graph` workflows appear in `/brl-subagent retry` (interrupted ones also in the boot recovery notice) and resume via `delegate_task({ resumeWorkflowId })`, skipping completed checkpoints and re-evaluating live policy; `stopped` and `completed` workflows cannot be resumed. Boot notices can be toggled with `/brl-subagent recovery` (`offer` or `off`).

## Reference

### Commands

All settings configured through slash commands persist across sessions.

| Command | What It Does |
|---|---|
| `/brl-subagent` | Open the interactive configuration menu |
| `/brl-subagent model` | Select the default subagent model |
| `/brl-subagent thinking` | Set the maximum thinking-level ceiling |
| `/brl-subagent concurrency` | Set the maximum parallel task limit |
| `/brl-subagent depth` | Set the maximum recursion depth |
| `/brl-subagent approval` | Set the default change approval mode |
| `/brl-subagent sandbox` | Set the default execution sandbox (`none` / `os` / `docker`) |
| `/brl-subagent policy` | View effective merged policy, loaded paths, and tier attribution |
| `/brl-subagent completionnotify` | Set completion-push wake behaviour (`all` / `failed` / `off`) |
| `/brl-subagent recovery` | Set recovery notice posture for interrupted runs (`offer` / `off`) |
| `/brl-subagent costlimit` | Set the session cost limit |
| `/brl-subagent historyentries` | Set the maximum number of retained history entries |
| `/brl-subagent sla` | Configure SLA tracking thresholds |
| `/brl-subagent sla-stats` | View SLA statistics |
| `/brl-subagent preset` | Manage delegation presets |
| `/brl-subagent templates` | Browse saved and built-in task templates |
| `/brl-subagent history` | Browse past and interrupted subagent runs |
| `/brl-subagent monitor` | Live-monitor running subagents |
| `/brl-subagent dashboard` | Open the live observability dashboard |
| `/brl-subagent compliance` | View compliance reports (file access, secrets exposure, summary) with ground-truth audit provenance |
| `/brl-subagent retry` | Browse failed or interrupted runs to retry or abandon |
| `/brl-subagent reset` | Reset all configuration to defaults |

**Ground-truth compliance audit log:** every foreground and background run records normalized tool calls to `<scratch-root>/audit/<runId>.jsonl` (owner-only `0o600`, pruned after 14 days alongside scratch retention). Records capture metadata only — file paths, bounded bash commands, and outcome scalars — never raw file contents or stdout/stderr; Policy v2 blocked `tool_call` path denials (`policyDecision: "deny"`) and inline DLP hits (`dlpAction` + rule IDs) are merged into the same parent-written stream and surfaced in `buildSecretsExposureReport` (`/brl-subagent compliance`). Compliance reports read this audit trail first (`Source: audit log (ground truth)`) and fall back to git-diff/summary heuristics for historical runs (`Source: heuristic`).

**OpenTelemetry (OTel GenAI) export and trace propagation (issue #740):** opt in with standard OTel env vars — `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME` — or an optional host-tier Policy v2 `telemetry` block in `<agentDir>/brl-subagent/policy.json` (`endpoint`, `tracesEndpoint`, `metricsEndpoint`, `serviceName`, `headers`; repo-tier `telemetry` and v1 documents fail closed). Env vars override host-policy fields. The zero-dependency exporter POSTs OTLP/HTTP JSON (`/v1/traces`, `/v1/metrics`) and can also append pure OTLP JSONL to `BRL_OTEL_FILE` (`0o600`, `O_NOFOLLOW`). Spans follow `conductor.dispatch → workflow.wave → subagent.run → gen_ai.turn / gen_ai.tool.call` with `brl.*` governance attributes and metrics (`gen_ai.client.token.usage`, `gen_ai.client.operation.duration`, `brl.subagent.cost.usd`). Incoming `TRACEPARENT`/`TRACESTATE` link the root span; foreground children receive the child span's traceparent via explicit env overrides (never `SAFE_ENV_KEYS`), while background runs thread per-run context so concurrent traces never contaminate each other; transport auto-retries carry the original trace linkage, and `resumeWorkflowId` continues under the persisted workflow trace. Exported content is metadata-only by default; `OTEL_GENAI_CAPTURE_CONTENT=true` (or `BRL_OTEL_CAPTURE_CONTENT=true`) opts into DLP-gated content capture (`redact`/`block`/`audit`). Raw collector header values never appear in snapshots, `/brl-subagent policy`, exporter logs, or child `bash` environments. With no endpoint/file/host telemetry configured, telemetry is completely dormant (no timers, network, or files).

### Environment Variables

| Variable | Description |
|---|---|
| `BRL_LOG_LEVEL` | Minimum log level written to the log file: `debug`, `info` (default), `warn`, or `error`. Read once at module load; unrecognised values fall back to `info`. |
| `BRL_SANDBOX_DOCKER_IMAGE` | Explicit Docker image for `sandbox: "docker"`, overriding `package.json`'s `brl-subagent.sandboxDockerImage`. No default image or implicit pull is used. |
| `BRL_OUTPUT_CONTRACT` | Internal per-run manifest path set by the extension for foreground `outputSchema` runs; stripped before child `bash` execution. Do not set manually. |
| `BRL_POLICY_RUNTIME` | Internal per-run manifest path set by the extension for foreground Policy v2 runtime rules (path denies + DLP); stripped before child `bash` execution. Do not set manually. |

### `delegate_task` Parameters

#### Core Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| `task` | string | *required* | Self-contained instruction for the subagent (unless supplied by `template`). |
| `label` | string | None | Human-readable label shown in the status bar, result header, and history. |
| `model` | string | Config | Model override (`provider/model-id`); falls back with a warning if unavailable. |
| `preset` | string | None | Named delegation preset supplying default persona, model, and tools. |
| `template` | string | None | Named task template (see [Presets and Task Templates](#presets-and-task-templates)). |
| `params` | object | None | Key-value pairs filling every `${param}` slot in the selected template. |
| `systemPrompt` | string | None | Additional instructions or persona guidance for the subagent. |
| `inheritSystemPrompt` | boolean | `true` | Inherit the main session's system prompt; set `false` to reduce token usage. |
| `thinkingLevel` | string | Config max | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` (matched exactly; capped at configured max; pi's `max` is not accepted). |
| `outputFile` | string | None | Path where the subagent writes full findings while returning a summary. |
| `outputSchema` | object | None | JSON Schema object (top-level `type: "object"`) validating `structuredOutput`; per-unit value overrides call/preset. |
| `timeout` | number | 30m (bg) | Maximum duration in milliseconds (no default cap for foreground runs). |
| `maxRunCostUsd` | number | None | Per-run live budget cap (positive finite USD). Crossing it aborts the run with `errorCategory: "budget_exceeded"`; per-unit override on `chain`/`tasks`/`graph` and preset frontmatter. |
| `maxTokens` | number | None | Per-run live cumulative total-token cap (positive integer). Crossing it aborts the run with `errorCategory: "budget_exceeded"`; per-unit override and preset frontmatter. |
| `cwd` | string | Conductor cwd | Working directory for the delegated subagent. |
| `background` | boolean | Conditional | Run asynchronously; defaults to `true` for single/`tasks` under `approvalMode: "auto"`. |
| `priority` | string | `"normal"` | Queue priority: `critical`, `high`, `normal`, or `low` (also valid per item in `tasks`/`graph`). |
| `tools` | array | Pi defaults | Explicit tool allowlist (`[]` disables all tools via `--no-tools`). |
| `excludeTools` | array | None | Tool names to disable for the subagent. |
| `noBuiltinTools` | boolean | `false` | Disable all pi built-in tools for the subagent. |

#### Safety and Control Parameters

| Parameter | Type | Default | Description |
|---|---|---|---|
| `gitMode` | string | Config | Git isolation mode: `"worktree"`, `"branch"`, or `"none"`. |
| `worktreePolicy` | string | Conditional | Worktree teardown policy: `"keep-branch"`, `"diff-and-discard"`, or `"auto-merge"`. |
| `sandbox` | string | `"none"` | Execution sandbox tier: `"none"`, `"os"`, or `"docker"`. |
| `sandboxNetwork` | boolean | `false` | Permit outbound network access inside `"os"` or `"docker"` sandboxes. |
| `sandboxReadOnlyPaths` | string[] | `[]` | Extra host paths mounted read-only inside a sandbox (credential paths remain denied). |
| `dryRun` | boolean | `false` | Run in a disposable worktree, return structured diffs, and unconditionally discard changes. |
| `approvalMode` | string | Config | Change approval mode: `"auto"`, `"writes"`, or `"always"` (`"always"` rejected in background). |
| `force` | boolean | `false` | Downgrade capability pre-flight blocks to warnings (`outputFile` write conflicts remain errors). |
| `retryRunId` | string | None | Re-run a failed or interrupted run using its recorded task and execution shape. |
| `resumeWorkflowId` | string | None | Resume an interrupted or failed durable background `chain`/`graph` workflow by exact `workflowId` or unique 8+ hex prefix; completed checkpoints are skipped and live policy is re-evaluated for remaining nodes. |
| `retryOnTimeout` | boolean | `false` | Retry a foreground run once on timeout (explicit per call; not restored on retries). |

### Further Documentation

- [AGENT.md](AGENT.md): Authoritative conductor capability reference, completion wake contracts, and runtime edge cases.
- [CHANGELOG.md](CHANGELOG.md): Release history and version notes.
- [CONTRIBUTING.md](CONTRIBUTING.md): Development setup, branch model, worktree workflow, and test gates.
- [`.development/`](.development/): Architecture overview, ADRs, and design investigations.

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request for details on the branch model (`main` for releases, `dev` for integration), the git worktree workflow, and the required verification gates.

## Licence

MIT © Azmeen Afandi / [Beeroo Labs](https://beeroolabs.com). See [LICENSE](LICENSE) for the full text.
