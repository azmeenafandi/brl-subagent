# brl-subagent — Architecture

> **Current-state reference for developers.** It is version-free by design: release history lives in
> `CHANGELOG.md` and git history, design decisions in `.development/decisions/` and the issues and PRs they
> shipped in. The **module map** is generated from the source and checked in CI (`npm run docs:arch`), so it
> cannot drift.
>
> User-facing usage: [`README.md`](../README.md) · conductor-facing capability contract: [`AGENT.md`](../AGENT.md) ·
> development process: [`.pi/skills/worktree/SKILL.md`](../.pi/skills/worktree/SKILL.md) ·
> contributing: [`CONTRIBUTING.md`](../CONTRIBUTING.md).

## What it is

A pi extension that adds delegation tools — `delegate_task`, `stop_subagent`, `steer_subagent`,
`get_subagent_result` — plus the `/brl-subagent` command surface. The conductor delegates work to subagents
with isolated context, configurable model / thinking level / tools, and either a blocking result or a
background run that wakes the conductor when it finishes.

## The two execution paths

```
conductor
   │  delegate_task (single | chain | tasks | graph)
   ▼
┌─────────────────────────── brl-subagent ───────────────────────────┐
│  sanitize → resolve params → validate (+capability guards)         │
│            → shared prelude (cost gate · approval · H1)            │
├──────────────────────────────┬─────────────────────────────────────┤
│ FOREGROUND (runner.ts)       │ BACKGROUND (session-manager.ts)     │
│ spawn `pi` subprocess        │ SDK session (createAgentSession)    │
│ JSON-line stdout → aggregate │ records + transcripts → wake        │
│ result returns in the turn   │ result via monitor/result tool      │
└──────────────────────────────┴─────────────────────────────────────┘
```

- **Foreground — subprocess.** `runner.ts` spawns a `pi` process with an allowlisted environment, parses its
  JSON-line stream, folds usage, and returns the aggregate in the tool result. Covers single, foreground
  `tasks`, and foreground `chain`/`graph` runs.
- **Background — SDK session.** `session-manager.ts` creates an in-process session via `createAgentSession`,
  returns the agent id immediately, persists run records + transcripts, and `notify-completion.ts` pushes a
  structured wake on the terminal event. `tasks` + `background: true` fans out one agent per task, one wake
  per agent. Explicit `background: true` on `chain`/`graph` instead launches a durable background workflow
  orchestrated by `workflow-runner.ts`, with `workflow-store.ts` checkpoints
  (`<scratch-root>/workflows/<workflowId>.json`), wave throttling to effective `maxConcurrency`, and one
  terminal wake (ADR 0036).

*Why two:* foreground optimizes decision flows (the result is in the turn); background optimizes concurrent,
unattended work (the conductor is woken instead of polling). `chain` and `graph` default to foreground and
run as durable background workflows when explicit `background: true` is passed; branch-mode fan-out is
rejected up front because the per-repo git lock is awaited inside the spawn (issues #28, #147, #198).

## Dispatch pipeline

`delegate_task` → sanitize (`sanitize.ts`) → resolve params (`params.ts`: preset merge, thinking caps, timeout
normalization, model resolution, edit→write fix, auto-routing) → template / retry resolution → pre-spawn
Policy-as-Code load and monotonic merge (`policy.ts`, #704: host/repo tiers re-read fresh per dispatch) →
validate (`validate.ts` H1 + capability pre-flight) → shared gates (`prelude.ts`: cost, approval, targets,
Policy-as-Code evaluation before worktree/sandbox preflight, H1, the per-unit pre-pass) → handler
(`mode-runners.ts` for foreground chain/parallel/graph, `background-pipeline.ts` for the background fan-out
and the single background spawn, `workflow-runner.ts` for durable `chain`/`graph` background workflows and
`resumeWorkflowId`) → spawn (foreground `runner.ts`, background `session-manager.ts`) → run records + monitor
→ result or wake.

The three foreground batch handlers (chain, parallel, graph) run their prologue through one helper,
`mode-prologue.ts` (`runModePrologue`: DAG hook → policy load → cost → depth → resolve → targets → policy
evaluation → preflight → H1) and afterwards the shared tail, `resolveModeModel` (`prelude.ts`: model
resolution → empty-model rejection → circuit check). `workflow-runner.ts` runs the same prologue for durable
background `chain`/`graph` workflows and re-evaluates live policy for remaining nodes on `resumeWorkflowId`.
The per-unit pre-pass stays handler-called, at each mode's pinned position, and the single foreground and
background paths keep their own sequences (#379).

`schema.ts` is the single source of truth for the `delegate_task` parameter schema, and `DelegateTaskParams`
is derived from it, so schema and type cannot drift (#239).

## Module map

<!-- BEGIN GENERATED: module-map (npm run docs:arch) -->

_Generated from each module's `// Purpose:` header by `npm run docs:arch` — edit the source, not this block._

| Module | Purpose |
|---|---|
| `agent-tools.ts` | The three agent-lifecycle tools (get_subagent_result, steer_subagent, stop_subagent) as definitions, returned to the composition root to register. |
| `atomic-write.ts` | A same-directory temp+rename writer for the agent record — a reader never sees a torn JSON file. |
| `audit-log.ts` | Ground-truth per-run tool-call audit log — argument normalization, in-flight correlation, append-only 0o600 JSONL writer, and defensive reader. |
| `background-guard.ts` | Resolve, contain and verify the conductor-named background guard (#620). |
| `background-pipeline.ts` | The background pipeline — the fan-out handler, the shared spawn tail and the single-background spawn — built over one runtime context. |
| `boot-recovery.ts` | Boot recovery — the interrupted-run scan, the boot head-state reconcile and the recovery notices, built over one runtime context. |
| `brief.ts` | The signed-brief contract (issue #606 §2): fence-aware section predicates over briefs/<slug>.md. |
| `budget.ts` | Live budget accounting primitives — unified usage fold, cap validation, and breach evaluation/formatting. |
| `commands.ts` | The /brl-subagent command definition — its argument completions and the handler table — returned to the composition root to register. |
| `concurrency.ts` | Session-bound concurrency queue: slot acquisition/release, priority insertion, and progress counters. |
| `delegate-handler.ts` | The delegate_task tool — its definition, the dispatch pre-flight, the foreground run path — returned to the composition root to register. |
| `diff.ts` | Parses git unified diffs into structured per-file summaries and hunks for the result UI. |
| `dispatch-header.ts` | The mandatory dispatch header (issue #606): split it from the task body and parse it. |
| `dlp-pattern.ts` | Zero-dependency DLP regex pattern validation — AST parser, character-set algebra, and ReDoS analyzer. |
| `dlp.ts` | Zero-dependency inline DLP engine — built-in secret patterns, safe custom regex compilation, allowlist filtering, deterministic redaction, and per-run logger wrapping. |
| `engineering-bar.ts` | Builds the project's `<engineering-bar>` system-prompt section for every child spawn (issue #421). |
| `event-bus.ts` | In-memory lifecycle pub/sub (`subagent:*` events) for extensions and the completion wake. |
| `git.ts` | Branch-based git workflow for worktree runs (branch, diff, switch-back, cleanup) plus the read-only worktree probe. |
| `headstate.ts` | Durable per-repository head state (ADR 0026): the record a branch run writes before its branch exists, the guarded boot reconciliation, and the age sweep. |
| `history.ts` | Run-record store: creation, finalization, retry lookup, and history pruning. |
| `index.ts` | Entry point: the composition root — runtime, registration surface, session lifecycle handlers and the terminal notifier. |
| `kill-escalation.ts` | The one SIGTERM → grace → SIGKILL escalation shared by foreground reap, abort/timeout, and boot recovery. |
| `loader.ts` | Shared markdown-tier loader — scan dirs for `.md`, parse frontmatter, validate, map to a typed record. |
| `logging.ts` | Leveled structured logging with file output and rotation under `.pi/subagent-logs/`. |
| `messaging.ts` | Inter-subagent messaging: the Intercom channel and `[TO:id]` output parsing. |
| `metrics.ts` | SLA metrics over run history: p50/p95/p99 latency, success and cost rates, degradation detection. |
| `mode-prologue.ts` | The batch-mode prologue (cost → depth → resolve → targets → preflight → H1), one call per foreground batch handler. |
| `mode-runners.ts` | The three foreground batch-mode runners (chain, parallel, graph) plus their per-unit helpers, built over one runtime context. |
| `model-availability.ts` | Model identity + auth-aware availability: parse a provider/model-id string and check catalog presence plus configured provider auth. |
| `notify-completion.ts` | Builds and sends the completion-push wake message for terminal background runs. |
| `otel-context.ts` | Pure W3C trace context parsing, validation, ID generation, and child context construction for OTel GenAI propagation. |
| `otel-env-extension.ts` | Hidden internal Pi extension stripping sensitive OTel env keys from child bash environments in plain foreground runs. |
| `otel-exporter.ts` | Zero-dependency OTLP/HTTP JSON exporter — config resolution, pure span/metric serializers, bounded batch queue, fetch sender, and hardened 0o600 JSONL file sink. |
| `otel-instrumentation.ts` | Per-run OTel GenAI instrumentation tracker — subagent.run, gen_ai.turn, gen_ai.tool.call spans and metrics over existing runner/session hooks. |
| `otel.ts` | Dormant-safe OpenTelemetry facade — runtime config cache, span/meter helpers, DLP-aware content capture, trace-context propagation, and bounded flush. |
| `output-contract-extension.ts` | Hidden internal Pi extension registering the `submit_output` contract tool (foreground manifest entry + background in-memory factory). |
| `output-contract.ts` | Typed output contract core — schema/payload validation, strict JSON fallback extraction, 0o600 manifest/result I/O, and bounded text rendering. |
| `params.ts` | Param resolution: per-call + preset merge, thinking caps, timeout normalization, tool and git/approval resolution, auto-routing. |
| `paths.ts` | Package-root path resolution (`pkgPath()`) so shipped assets resolve from the extension directory. |
| `policy-eval.ts` | Pure pre-spawn policy evaluator: toolset semantics, model checks, floors/ceilings, and resource caps. |
| `policy-glob.ts` | Pure repo-relative glob matching, canonical path resolution, and denied-path expansion for Policy v2. |
| `policy-isolation.ts` | Test-only redirect state for live host and repository policy discovery. |
| `policy-loader.ts` | Two-tier filesystem policy loader with trust checks and fail-closed path resolution. |
| `policy-merge.ts` | Monotonic two-tier policy merge (host ceilings; repo may only tighten) with provenance. |
| `policy-runtime-extension.ts` | Hidden internal Pi extension enforcing Policy v2 repo-local path denies (tool_call) and inline DLP (tool_result), with foreground manifest + background factory surfaces. |
| `policy-schema.ts` | Policy schema types, constants, and strict v1/v2 document validation. |
| `policy-snapshot.ts` | Policy application audit snapshots, inspection formatting, and result-note formatting. |
| `policy.ts` | Public facade for declarative policy-as-code: schema, two-tier loader, monotonic merge, evaluator, and audit snapshots. |
| `preflight.ts` | Pre-spawn environment checks: pi binary, scratch-root writability, cwd readability. |
| `prelude.ts` | Shared guard/validation prelude for delegation modes: the individual gates (cost, approval, targets, H1), the per-unit pre-pass, and the batch modes' model tail. |
| `presets.ts` | Preset loading, parsing, validation, and the file-backed custom-preset tier. |
| `proc.ts` | Production process primitives — Linux/POSIX /proc reads, feature detection, and the default recovery deps. |
| `project-flags.ts` | The single reader for the project-local `brl-subagent` umbrella flags (issue #415). |
| `prompt.ts` | Builds the subagent system prompt, including the task fence and inherited-instruction handling. |
| `recovery-engine.ts` | Pure recovery decision engine — identity, owner liveness classification, and the boot-scan plan over injected process deps. |
| `recovery-surface.ts` | U3 recovery surface — interrupted-run projection, one-per-boot notice, and the abandon action. |
| `recovery.ts` | Boot-time recovery scan — decides whether a persisted running record is live, reaps orphaned children, and marks interrupted records. |
| `reports.ts` | Compliance reporting: file-access records and secrets-exposure detection. |
| `retry-armed.ts` | The durable "retry armed" marker for the background transport auto-retry (issue #616). |
| `router.ts` | Auto-route: keyword classification of a task description to the best preset. |
| `run-registry.ts` | Durable per-run in-flight registry + the single run-record persist choke point that mirrors into it. |
| `runner.ts` | Foreground execution: spawns the `pi` subprocess, parses its JSON-line stream, and folds usage. |
| `runtime.ts` | The per-invocation runtime context (pi, log, state) the composition root builds once and hands to the mode runners. |
| `sandbox-docker.ts` | Tier 2 Docker SandboxBackend — explicit-image fail-closed preflight, ephemeral per-command `docker run --rm` argv, and shared host-side file containment. |
| `sandbox-extension.ts` | Internal non-discoverable Pi extension for swapped-operations OS sandboxing and background bash env/BRL_SCRATCH parity. |
| `sandbox-fs.ts` | Pure-fs realpath-verified filesystem containment and Pi file-tool operations for SandboxBackend. |
| `sandbox-os.ts` | Tier 1 OS SandboxBackend using Linux bubblewrap (bwrap) and macOS Seatbelt (sandbox-exec) with cached live preflight. |
| `sandbox-policy.ts` | SandboxBackend contract, sandbox policy resolution (Tier 1 OS + Tier 2 Docker), credential denylist, and 0o600 per-run manifest I/O. |
| `sanitize.ts` | Input validation, environment allowlisting, and output sanitization (task, cwd, outputFile, agent ids). |
| `scheduler.ts` | Dependency-graph scheduler: cycle detection, topological waves, and graph validation. |
| `schema.ts` | The registered `delegate_task` parameter schema — the single source of truth for its types. |
| `scratch-root.ts` | The shipped scratch root — platform cache resolution, the validated owner-only root, per-run directories, the settle marker, and retention pruning. |
| `scratch-spawn.ts` | The spawn seam for the shipped scratch root — resolves, creates, prunes and settles one run's directory. |
| `session-manager.ts` | Background execution: SDK sessions (`createAgentSession`), agent records, timeouts, steering, and settle paths. |
| `state.ts` | Session-bound state container with versioned validation and migration for persisted settings. |
| `stop-lineage.ts` | The dispatch-scoped stop plan and its report lines for `stop_subagent` (issue #616). |
| `store-permissions.ts` | Owner-only repair for the persistent stores' directories and files — mkdirSync's mode applies only on CREATE. |
| `templates.ts` | Task-template resolution: `${param}` substitution over the file-backed template tiers. |
| `terminal-notifier.ts` | The terminal notifier — the terminal event-bus subscriptions, their per-instance release latch, and the completion alert with its transport auto-retry. |
| `transcript-path.ts` | The single declaration of the transcript path format — filesystem (`join`) and display (POSIX) forms. |
| `transcript-tail.ts` | Pure line-planning for the drill-in transcript overlay (no TUI imports). |
| `transcript.ts` | JSONL transcript recording for every agent run (`.pi/output/agent-<id>.jsonl`). |
| `transport-retry.ts` | The pure auto-retry predicate for background runs that settled with a transport-class failure (issue #365). |
| `tui-format.ts` | Pure TUI row formatting shared by the monitor and dashboard (no TUI imports). |
| `tui.ts` | All TUI surfaces: config menus, preset/template managers, history, live monitor, and result rendering. |
| `types.ts` | Shared types, constants, and the error/termination classification taxonomy. |
| `unit-params.ts` | The per-unit param merge (SubTask over global) and the unit display name, shared by chain/parallel/graph and the background fan-out. |
| `unit-run.ts` | Per-unit run-entry helpers shared by chain, parallel, and graph modes. |
| `validate.ts` | H1 pre-task validation: deterministic tool/thinking/git checks and failure post-mortems. |
| `workflow-interpolate.ts` | Structured output and fail-closed dot-path interpolation for chain and graph workflow task templates. |
| `workflow-runner.ts` | Durable background chain/graph workflow orchestrator — wave throttling, checkpointing, worktree chaining, stop, and policy-revalidated resume. |
| `workflow-store.ts` | Durable atomic 0o600 workflow checkpoint store under <scratch-root>/workflows/ with prefix resolution and temp sweeping. |
| `worktree-lifecycle.ts` | Shared managed worktree lifecycle — outputFile re-anchoring, setup, retry handoff, policy settlement (with merge mutex), and superseded retirement. |
| `worktree-provision.ts` | Pure-fs worktree dependency share provisioner — validates repo-contained relative paths, creates symlinks without clobbering tracked files, and unlinks them before commit/diff. |
| `worktree-report.ts` | Formats the read-only worktree state a failed or stopped run may have left behind (issue #474). |
| `worktree-state.ts` | Durable per-run worktree state store (ADR 0026 pattern): write-ahead WorktreeRecord persistence, guarded boot reconciliation, shared terminal/abandon cleanup, and 30-day age sweep. |

**96 modules** — every one is listed because a new module without a purpose fails CI.

<!-- END GENERATED: module-map -->

## Knowledge layers

**CodeGraph is the sole structural index** (ADR 0016); graphify is retired. It answers the Rule 13 scoping
questions — who calls X, what breaks if I change Y, which tests are affected — from a gitignored SQLite index
(`.codegraph/`), refreshed by `.pi/skills/worktree/codegraph-refresh.sh` (`codegraph sync` + `codegraph-check.py`)
at every merge into `dev`: explicit, conductor-side, never a hook (#230). Its `codegraph-check.py` guard asserts
module + exported-symbol coverage and declared freshness (`indexed_at_commit == HEAD`).

Doc navigation is deterministic — **grep + the generated docs (`docs-arch`, `docs-decisions`) + the ADRs** — no
LLM sits on that path. Re-adoption is possible at any time (graphify is an external tool), but the repo carries
no gate, hook, or artifact for it.

## Persistence and state

| Where | What |
|---|---|
| `.pi/subagents/` | run records — the source for history, the monitor, and retries (owner-only permissions) |
| `.pi/subagents/sessions/<id>/` | per-run SDK session dirs — live during a run; pruned at terminal settle, except interrupted runs and (bounded) transport-failed attempt-1 runs retained for the auto-retry (#404) |
| `.pi/output/agent-<id>.jsonl` | transcripts — every run, enabling the drill-in view and the steering audit trail |
| `<scratch-root>/audit/<runId>.jsonl` | ground-truth tool-call audit logs — append-only owner-only `0o600` JSONL metadata (outside `BRL_SCRATCH`), 14-day retention, read by compliance reports (#738) |
| `$BRL_OTEL_FILE` (optional) | pure OTLP JSONL spans/metrics (`0o600`, `O_NOFOLLOW`) for offline inspection and deterministic telemetry tests (#740) |
| `.pi/subagent-logs/` | leveled structured logs with rotation |
| `<scratch-root>/workflows/<workflowId>.json` | durable v1 `WorkflowRecord` checkpoints — owner-only `0o600` atomic records for background `chain`/`graph` workflows (`workflow-store.ts`) |
| session state (`state.ts`) | concurrency counters, config, preset/template caches — session-bound, version-validated on restore |

## Invariants (do not regress)

Each rule below is enforced in code and pinned by tests; the pointer is where it was established.

- **Task-as-data fence** — the task body is wrapped in `<task>…</task>` at both chokepoints, and forged
  markers are neutralized, so task text can never be executed as instructions (#27, #42).
- **Environment allowlist** — spawned processes receive a filtered environment (#F2).
- **Sanitization before persist/echo** — task / cwd / outputFile are validated, agent ids must be UUIDs,
  error messages are sanitized, and persisted run data is owner-only (#30, #29, #65).
- **Capability pre-flight** — a task whose capability the resolved toolset cannot provide is rejected before
  any spawn (or downgraded to a warning with `force`) (#216).
- **Honest terminal status** — one classifier over the raw `stopReason`: `stop` → completed, `aborted` →
  stopped, anything else → failed with `truncated` / `incomplete` distinctions, and every renderer and
  aggregate routes through the same shared predicate (#179, #120).
- **One deadline per run** — an explicit `timeout` is owned by the session-manager timer; the index timer
  arms only on the no-timeout default path (#240, #244).
- **Steering contract** — `steer_subagent` delivers to the live session and writes the transcript audit line
  only after successful delivery (#241).
- **Background safety** — `approvalMode: 'always'` is rejected in background, `'writes'` warns, and the
  per-repo git lock serializes branch-mode runs (#28, #198).
- **Retry fidelity** — a retry restores the recorded execution shape (`background`, `gitMode`, `approvalMode`,
  `force`, model, thinking level, priority) with explicitly passed values winning; multi-step shapes degrade
  to a single run; background runs are not auto-retried on timeout (#227, #244), while a transport-class
  failure is auto-retried once (#365) with a prompt-only resume preamble that names the surviving state
  (#401).
- **Cost governance** — a session cost gate runs in the shared prelude before every spawn family, with the
  per-task estimate fallback (#R5, #201).
- **Bounded session retention** — a background run's SDK session dir is pruned at the single terminal
  settle choke point. Two classes are kept: interrupted runs (marked by the boot scan, unmarked on disk,
  kept until resolved) and the auto-retry class — failed attempt-1 background run with `exit_error` + a
  transport signature. The latter is marked `.transport-retained` and bounded by a settle-time sweep over
  marked dirs only (5 dirs / 50 MB / 14 days, marker mtime as recency; the current settle's dir is exempt
  for one cycle). The prune/mark decision precedes the run-record write and everything above it is pure;
  a failed marker write falls back to pruning (#404).
- **Concurrency queue** — four priority tiers govern slot acquisition for foreground and multi-mode runs;
  background fan-out deliberately runs outside the slot queue (#114, #198).

## Tests

- `src/__tests__/` — unit and integration suites, one per module; `e2e.test.ts` is Tier-1 jiti
  import verification (it spawns nothing), the nine `e2e-subprocess-*.test.ts` suites share
  `fixtures/e2e-subprocess-harness.ts` and spawn a controlled stub `pi` (real `pi` is opt-in via
  `BRL_E2E_REAL_PI=1`), and `*-real.test.ts` suites exercise real git / session paths.
- CI runs `npm run typecheck` and `npx vitest run`; `.pi/skills/worktree/check-repo.sh` mirrors the gate
  locally before a worktree is created.
- The suite's growth budget is `scripts/check-test-budget.mjs` (issues #368, #490, policy v2). Three
  separate things, and only two of them gate:
  - **The ratio is REPORTED, not enforced.** A test:source LOC ratio **per surface** — `src` against a
    2.0 reference with a 1.95 warning band, `scripts` against 1.0 — read from the vitest JSON report
    and the source tree. Crossing a reference prints a warning and exits 0; the numbers stay on every
    CI run because the trend is information, not a gate. A stock ratio cannot tell a PR that adds 40
    test lines for 200 new source lines from one that adds 400 for none (it only knows the tree total),
    so it is the wrong instrument to gate a single unit's spending.
  - **The FLOW rule gates each PR** (`--flow --base dev --head <sha>`): `allowance = 120 + 2 × max(Δsource,
    0)` net test lines **per surface**, measured from `git diff --no-renames --numstat <base>...<head>`
    (git only — the head need not be checked out). A PR is `within` only when every changed surface is.
    Exit 0 within, 1 over, 2 unanswerable (`unknown-head`, `already-merged`, `diff-failed`) — fail closed,
    so a post-merge replay cannot pass. An `over` PR must carry a line-start `Test budget: <reason>` in
    its body (outside fences, blockquotes and the pr-evidence block); `merge-guard.sh` (g) enforces it
    from the cockpit's own copy of the tool. Stated limits: **+120 test lines per test-only PR
    accumulates** (the reported ratio is what makes it visible), and **replacement measures zero**
    (net lines), so a rewrite is never a spending event.
  - **The FLOORS gate both surfaces.** Every non-test source module must be **reachable** from a
    `*.test.ts` through import edges (transitive; a helper is traversed only if a test reaches it). A
    comment, a string, `import type … from` and `export … from` create no edge — a barrel would make
    everything reachable and the floor would prove nothing. The wall-time ceiling (60 s, global) is the
    third hard check.
- The module map's own guard is `src/__tests__/architecture-doc.test.ts`: regeneration must equal the
  checked-in block, so a new module without a purpose header — or an edit that skips `npm run docs:arch` —
  fails the suite.
- Structural rules are executable: `src/__tests__/architecture-rules.test.ts` enforces twelve rules — no
  runtime import cycles, entry-point confinement (nothing imports `index.ts`), `types.ts`→`schema.ts`
  type-only references (#239), the pure-helper boundary, process-execution confinement, the
  runtime-dependency allowlist, the host-provided Pi import subpath map, the session-manager reader
  API, raw-console confinement (#265), typed dispatch values (#379), the single per-unit pre-pass
  helper (#379), and the transcript-path single-source format (#287). A violation fails CI with the
  rule's name and remedy in the message.

## Where to go next

- **Behaviour of a tool or parameter** → `AGENT.md` (the registered contract) and `README.md` (usage).
- **Why a rule exists** → `.development/decisions/` (accepted ADRs).
- **Why something is the way it is** → the ADRs in `.development/decisions/`, the issue / PR numbers cited
  above, `CHANGELOG.md`, and git history.
- **How development works** → `.pi/skills/worktree/SKILL.md`; contributors start at `CONTRIBUTING.md`.
