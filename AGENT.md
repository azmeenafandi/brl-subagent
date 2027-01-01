# AGENT.md — brl-subagent conductor guide

Read the **Quick jump** table below first, then skip directly to the section you need. If tool prompt guidelines disagree with this file, this file wins.

## Quick jump

**Tools:** `delegate_task` (dispatch work) · `get_subagent_result` (inspect after wake or stall check) · `steer_subagent` (guide a live background run) · `stop_subagent` (abort a run or workflow)

| Circumstance | Feature / parameters | Section |
|---|---|---|
| Pick single vs parallel vs chain vs graph, or foreground vs background | `task`, `tasks`, `chain`, `graph`, `background` | [Choosing a mode](#choosing-a-mode) |
| Parallel repo edits, dirty working tree, or risk-free diff preview | `gitMode: "worktree"`, `worktreePolicy`, `dryRun: true` | [Git isolation and dry-run](#git-isolation-and-dry-run) |
| Restrict filesystem/network/credentials or inspect active policy limits | `sandbox: "os" \| "docker"`, `sandboxNetwork`, `policy.json` | [Sandboxing and policy](#sandboxing-and-policy) |
| Require validated JSON output or pass fields between steps | `outputSchema`, `{previous.path}`, `{<id>.path}` | [Typed outputs and interpolation](#typed-outputs-and-interpolation) |
| Handle background wakes, avoid polling, verify run status | Wake contract, `completionNotify`, `get_subagent_result` | [Completion wakes and status](#completion-wakes-and-status) |
| Set timeouts, retry failed/interrupted runs, resume workflows | `timeout`, `retryRunId`, `resumeWorkflowId`, `retryOnTimeout` | [Deadlines and retries](#deadlines-and-retries) |
| Pick presets, templates, approval mode, or check pre-flight guards | `preset`, `template`, `approvalMode`, `force` | [Presets, templates, and defaults](#presets-templates-and-defaults) |
| Bound spend or tokens per run, or understand live budget aborts | `maxRunCostUsd`, `maxTokens`, `sessionCostLimit`, `policy.json` | [Budget ceilings and live circuit breaker](#budget-ceilings-and-live-circuit-breaker) |

---

## Choosing a mode

Use `delegate_task` when work benefits from an isolated context window, parallel execution, or long-running analysis. Pre-declared multi-step work belongs in `tasks`, `chain`, or `graph`; interactive step-by-step steering belongs in sequential single calls.

| Circumstance | Mode | Blocking & wake behavior |
|---|---|---|
| Quick probe whose result your next step needs immediately | Single, `background: false` | Blocks; returns result inline |
| Standalone task while you or the user keep working | Single, `background` omitted (under `auto`) or `background: true` | Returns agent ID immediately; wakes on terminal state |
| Independent parallel subtasks (no short-circuit on failure) | `tasks: [...]` | Fans out under `auto` (or `background: true`): one agent ID and wake per task; blocks if foreground |
| Sequential pipeline where each step consumes the previous output (max 10 steps, stops on first failure) | `chain: [...]` | Foreground by default; pass `background: true` for a durable workflow |
| Dependency DAG with parallel waves and `dependsOn` edges (failed node skips dependents; sibling branches finish) | `graph: [...]` | Foreground by default; pass `background: true` for a durable workflow |

**Key rules:**
- **Conditional `background` default:** When `background` is omitted, single and `tasks` dispatches run in the **background** if effective `approvalMode` is `"auto"`, and stay **foreground** under `"writes"` or `"always"`. `chain` and `graph` stay foreground unless you pass explicit `background: true`.
- **Durable background workflows (`chain`/`graph` with `background: true`):** Return a `workflowId` immediately, checkpoint completed nodes, silence per-child wakes, and send one terminal `subagent-completion` wake when the workflow finishes, fails, or stops. Inspect with `get_subagent_result({ workflowId })`, stop with `stop_subagent({ workflowId })`, and resume with `delegate_task({ resumeWorkflowId })`.
- **Fan-out constraints:** `tasks` rejects `gitMode: "branch"` (use `"worktree"`) and `approvalMode: "always"`. If a spawn fails or aborts mid-loop, further spawns stop while already-started agents remain detached and still wake you.

---

## Git isolation and dry-run

Choose `gitMode` based on concurrency and working-tree safety:

- **`gitMode: "none"` (default):** Read-only tasks, or edits you want directly in the current working tree.
- **`gitMode: "branch"`:** Single-run edits on a clean checkout that should land on a work branch in place. Rejected on `tasks` fan-out.
- **`gitMode: "worktree"`:** Concurrent edits across `tasks`, `chain`, or `graph`, or isolated edits on a dirty host checkout. Each subagent runs in an ephemeral linked worktree on a fresh `brl-subagent-*` branch with `outputFile` re-anchored inside the worktree. Fails closed pre-spawn on non-git directories or unborn `HEAD`.

**Worktree teardown (`worktreePolicy`, call-level or per-item in `tasks[]`):**
- `"keep-branch"` *(default for background and `tasks`)*: removes the worktree and keeps any non-empty branch.
- `"diff-and-discard"`: captures the diff, then deletes both worktree and branch.
- `"auto-merge"`: 3-way merges clean disjoint edits into the host base branch; falls back safely to `"keep-branch"` if the host is dirty, detached, or conflicts.

**Multi-step worktrees:** In `chain` and `graph`, each node branches from its upstream commit. Multi-parent DAG joins 3-way merge in deterministic ID order and fail closed on conflict (preserving parent branches). Intermediate branches prune automatically when terminal leaves settle cleanly.

**Dry-run preview (`dryRun: true`):**
- Forces `gitMode: "worktree"` and `worktreePolicy: "diff-and-discard"`, captures structured `diffFiles` plus a diff summary, and unconditionally discards all worktrees and branches (even on failure, abort, or stop).
- Works across single, `tasks`, `chain`, and `graph` (foreground or background) and composes with any `sandbox` tier. Rejects explicit `gitMode: "none" | "branch"`.

---

## Sandboxing and policy

Use `sandbox` to isolate subagent execution. Both sandbox tiers **fail closed pre-spawn** if their runtime or image is unavailable — they never silently downgrade.

- **`sandbox: "none"` (default):** Unsandboxed execution.
- **`sandbox: "os"` (Tier 1 — Linux `bwrap` / macOS `sandbox-exec`):** Contains file tools, search tools, and `bash`. Writes are restricted to the working directory and per-run scratch; `.git` is read-only; host credentials (`~/.ssh`, `~/.aws`, `~/.config/gh`, auth files) are masked and denied; extra extensions/MCP are disabled; outbound network is disabled unless `sandboxNetwork: true`. Pass `sandboxReadOnlyPaths` for additional read-only host mounts.
- **`sandbox: "docker"` (Tier 2 — ephemeral container):** Runs `bash`, `find`, and `grep` in `docker run --rm --pull=never` (`--network=none` unless `sandboxNetwork: true`) with only policy roots mounted and credentials excluded; file tools remain host-side under the same containment. Requires a pre-pulled local image configured via `package.json` `brl-subagent.sandboxDockerImage` or `BRL_SANDBOX_DOCKER_IMAGE`.

**Policy-as-code (`policy.json`):**
- Host (`<agentDir>/brl-subagent/policy.json`) and repo (`<repoRoot>/.pi/brl-subagent/policy.json`) policies are loaded fresh on every dispatch and merged monotonically (repo rules can only tighten host ceilings). Policy v1 (`version: 1`) stays strictly validated; Policy v2 (`version: 2`) adds per-run budget ceilings (`maxRunCostUsd`, `maxTokens`), repo-local path denies (`deniedReadPaths`, `deniedWritePaths`, globs resolved inside `cwd` including symlink-escape rejection), and inline DLP (`dlp.mode`: `audit` / `redact` / `block`, built-in detectors, custom patterns, host-only `allowlistPatterns`).
- Omitted call/preset fields automatically adopt policy floors and ceilings; explicit conflicts are rejected pre-spawn naming the offending tier and rule. Policy-adopted per-run budget caps are not baked into `originalParams`/`WorkflowDispatchSnapshot`, so retries and workflow resumes never see a false explicit conflict when policy later tightens.
- Write qualifiers (`minSandboxForWrites`, `requiredGitModeForWrites`) apply only when the subagent has `write`, `edit`, or `bash`, keeping read-only runs lightweight. When repo-local path denies are active and `bash` is enabled, omitted `sandbox` auto-promotes to `"os"` (explicit `sandbox: "none"` is refused pre-spawn naming the rule/tier).
- `dlp.allowlistPatterns` in a repo policy fails closed at load time. Inline DLP rewrites `tool_result` content before LLM context (`redact` replaces secrets with `[REDACTED:<ruleId>]` and drops `structuredContent`; `block` returns an error refusal), and persists `policyDecision: "deny"` / `dlpAction` annotations in the parent-written audit log, summarized output, and `/brl-subagent compliance`. Per-unit policy v2 rules apply per unit `cwd` across single, chain, parallel, graph, background fan-out, and durable workflows. Inspect effective rules with `/brl-subagent policy`.

---

## Typed outputs and interpolation

**Validated JSON output (`outputSchema`):**
- Pass a JSON Schema object with top-level `type: "object"` (no remote `$ref`) on single, `tasks`, `chain`, `graph`, or preset dispatches. Precedence: per-unit > call-level > preset.
- Subagents receive an internal `submit_output` tool with live validation so they can self-correct; if never validly called, fallback parses `outputFile` or final assistant text (must be a single JSON object or single fenced `json` block).
- Invalid or missing output settles as `failed` with `errorCategory: "schema_violation"` (never auto-retried). Accepted output is capped at 256 KB in `details.structuredOutput` (with an 8 KB inline text summary).

**Step interpolation (`chain` and `graph`):**
- `{previous}` (chain) and `{<nodeId>}` (graph) substitute pretty-printed `structuredOutput` JSON when present, falling back to final assistant text.
- Dot-paths (`{previous.verdict}`, `{<nodeId>.findings.0.file}`) render primitives raw and objects/arrays as JSON. Missing paths fail closed pre-spawn and list available top-level keys.

---

## Completion wakes and status

- **Wait for the wake — do not poll.** Background runs emit exactly one `subagent-completion` message on terminal state (`completed`, `failed`, or `stopped`). Fan-out `tasks` wake once per agent; durable `chain`/`graph` workflows wake once when the workflow settles.
- **How `completionNotify` affects wakes:**
  - `"all"` *(default)*: `failed`/`stopped` steer you to act; `completed` wakes you as a follow-up.
  - `"failed"`: `failed`/`stopped` wake and steer you; `completed` is delivered passively on `nextTurn` (no wake).
  - `"off"`: nothing wakes you — only here is polling via `get_subagent_result` appropriate.
- **When to call `get_subagent_result`:** Post-wake detail/verbose retrieval, a single stall check, or when `completionNotify` will not wake you for that outcome.
- **Steering vs stopping:** `steer_subagent` injects guidance into a live background run (not an abort). `stop_subagent` aborts a run or workflow and still triggers a completion wake (cost/duration metadata may be omitted at stop time).
- **Verify claims:** Ground every statement about run state, liveness, or elapsed time in `get_subagent_result` or observed command output. Run records finalize on settle, so a quiet record is not evidence that an agent has stopped. Trust the completion message's `errorCategory` over guesses.

**Compliance audit trail:** both foreground and background runs write ground-truth tool-call records to `<scratch-root>/audit/<runId>.jsonl` (owner-only `0o600`, outside the selected sandbox's `BRL_SCRATCH`). `/brl-subagent compliance` reads these first and tags findings by `source: "audit"` with read/write/search/exec action metadata; historical runs without an audit file fall back to heuristic analysis tagged `source: "heuristic"`. Audit logs are metadata-only (paths, commands, exit codes/durations, result sizes) — never raw file contents or stdout/stderr.

**OpenTelemetry (OTel GenAI) telemetry:** set `OTEL_EXPORTER_OTLP_ENDPOINT`/`OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`/`OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` + `OTEL_EXPORTER_OTLP_HEADERS`/`OTEL_SERVICE_NAME`, or a host-only Policy v2 `telemetry` block, or `BRL_OTEL_FILE` for an offline OTLP JSONL sink. The exporter is zero-dependency OTLP/HTTP JSON with no runtime packages; `conductor.dispatch → workflow.wave → subagent.run → gen_ai.turn / gen_ai.tool.call` spans share one W3C trace and carry `brl.*` governance metadata plus standard GenAI metrics. Content is metadata-only by default (opt in with `OTEL_GENAI_CAPTURE_CONTENT=true`, DLP-gated); telemetry is dormant with no timers/network/files when unconfigured. Repo-tier `telemetry` fails closed; header secrets are redacted from snapshots/logs and stripped from child `bash` environments.

---

## Deadlines and retries

**Timeouts (`timeout`, in milliseconds):**
- `timeout` is a **deadline, not a target**. Over-allocating is cheap; under-allocating loses work.
- **Background default:** 30 minutes when omitted (or when a nonpositive or `≥ 2³¹−1` value normalizes away). Pass a larger explicit `timeout` (for example `7200000` for 2 hours) for long tasks or slow/local models.
- **Foreground default:** none (unlimited unless set). Note: in repos with `processChecks: true`, a foreground high/xhigh-thinking dispatch with an explicit timeout may have that timeout dropped or be moved to background unless `force: true` is passed.
- **Expiry behavior:** Foreground expiry kills the process; background expiry requests a cooperative abort and marks the run `failed`/`timeout`.

**Automatic retries:**
- **Background transport drops:** A single background run that fails due to a connection/network drop is automatically retried **once** (`attempt: 2`) with prior progress context in its system prompt. Its first failure wake is suppressed — wait for attempt 2 instead of re-dispatching. A second transport failure settles normally. Non-transport failures, foreground runs, and fan-out units are never auto-retried.
- **Foreground timeout (`retryOnTimeout: true`):** Retries a timed-out foreground run once. Has no effect on background runs.

**Manual retries and recovery:**
- **`retryRunId`:** Re-runs a `failed` or `interrupted` run with its recorded task and parameters (explicit parameters on the new call override; multi-step runs degrade to a single task). Never issue an identical fresh dispatch after a termination without confirming the cause.
- **`resumeWorkflowId`:** Resumes an `interrupted` or `failed` background `chain`/`graph` workflow from its saved checkpoints without re-running completed nodes, re-evaluating live policy rules for remaining nodes.
- **Interrupted runs (after a conductor crash):** Visible in `/brl-subagent history` and `/brl-subagent retry`. Recover via `retryRunId` or abandon from that menu (abandoning sends no wake).

---

## Budget ceilings and live circuit breaker

Pre-flight cost gating is backed by **live mid-run enforcement** for both foreground subprocesses and background SDK sessions:

- **Session cap:** `sessionCostLimit` / Policy v1 `maxCostUsd` is checked against **uncapped settled session spend + live in-flight spend** across every active run in the session, using the tightest effective session limit across the current dispatch and all active runs. A session-cap breach aborts **all** in-flight runs with `errorCategory: "budget_exceeded"` and halts remaining durable workflow waves; new spawns are rejected while the breach holds. Raising the limit above settled spend or resetting the session recovers (no permanent latch).
- **Per-run caps:** `maxRunCostUsd` (positive finite USD) and `maxTokens` (positive integer cumulative total tokens, counting assistant turns, toolResult usage, `type: "usage"` entries, and compaction/branch-summary usage) are accepted on `delegate_task` call level, per-unit `chain[]`/`tasks[]`/`graph[]` overrides, and preset frontmatter. Invalid values reject pre-spawn naming the field. A per-run breach aborts **only** that run.
- **Abort behavior:** Foreground breaches take the deterministic hard-abort path (`SIGTERM` → grace → `SIGKILL`). Background breaches stamp `"budget_exceeded"`, persist a terminal snapshot carrying the observed spend/tokens, then call `session.abort()` with persistence and abort independently contained.
- **Classification and retries:** `errorCategory: "budget_exceeded"` is never overwritten by the SDK's `"aborted"` stopReason, is counted as an SLA failure, and is **never** auto-retried by the transport-retry machinery. Declared `maxRunCostUsd`/`maxTokens` are retained in `originalParams` and restored by an explicit `retryRunId` retry. A foreground `retryOnTimeout` retry carries the prior attempt's spend into the same run total.
- **Policy v2 ceilings:** `maxRunCostUsd` / `maxTokens` in a Policy v2 `policy.json` act as monotonic per-run ceilings (omitted caps adopt the ceiling; explicit over-ceiling values refuse pre-spawn naming the tier and rule). Policy-adopted values are excluded from retry/workflow snapshots so later tightening cannot cause false conflicts.
- **Zero behavior change:** with `sessionCostLimit: 0`, no Policy `maxCostUsd`, no Policy v2 runtime rules, and neither per-run cap set, dispatch behavior and existing limits are unchanged.

---

## Presets, templates, and defaults

- **Presets (`preset`):** Prefer a preset when the task fits a standard role (`code-reviewer`, `security-auditor`, `test-engineer`, `tech-writer`, `debugger`, `refactorer`, `data-analyst`, `rapid-prototyper`, or `dev-agent` as fallback). Explicit parameters override preset defaults. Verify tool restrictions before combining read-only presets with `outputFile` (which requires `write`). Presets may also declare `maxRunCostUsd` / `maxTokens` per-run budget ceilings.
- **Templates (`template` + `params`):** Use for recurring task shapes.
- **Approval modes (`approvalMode`):** `"auto"` (default; enables background defaults), `"writes"` (foreground default; auto-approves if explicitly forced to background), `"always"` (foreground only; rejected in background and `tasks` fan-out).
- **Pre-flight guards:** `delegate_task` rejects `outputFile` without `write`, and rejects clear task/toolset mismatches (e.g., run/test/compile tasks without `bash`, exploration without `find`/`ls`/`grep`/`bash`; `force: true` overrides only the capability mismatch, never `outputFile` without `write`).
- **Full parameter mechanics:** See the `delegate_task` and `get_subagent_result` tool schemas.
