# Architecture Decision Records

ADRs record decisions that are expensive to reverse — the structural choices that shape the extension's design. Accepted records are append-only; supersede a decision with a new ADR, never by editing an accepted one.

<!-- BEGIN GENERATED: adr-index (npm run docs:decisions) -->

_Generated from each `.development/decisions/NNNN-*.md` record by `npm run docs:decisions` — edit the records, not this block._

| # | Decision | Status | Date |
|---|---|---|---|
| 0001 | [Task-as-data fence at both execution chokepoints](./0001-task-as-data-fence.md) | Accepted | 2026-08-03 |
| 0002 | [Two execution paths: foreground subprocess, background SDK session](./0002-two-execution-paths.md) | Accepted | 2026-08-06 |
| 0003 | [Run records are the source of truth for monitor, history, retry, and metrics](./0003-run-records-source-of-truth.md) | Accepted | 2026-09-22 |
| 0004 | [Completion-push wake instead of polling](./0004-completion-push-wake.md) | Accepted | 2026-09-02 |
| 0005 | [Honest terminal status from the raw stopReason](./0005-honest-terminal-status.md) | Accepted | 2026-09-20 |
| 0006 | [File-backed presets and templates with three-tier precedence](./0006-file-backed-presets-templates.md) | Accepted | 2026-08-09 |
| 0007 | [Capability pre-flight with an explicit force override](./0007-capability-preflight.md) | Accepted | 2026-09-27 |
| 0008 | [Deadlines: one timer per run; 30 minutes is a default, not a ceiling](./0008-deadlines-one-timer-per-run.md) | Accepted | 2026-09-29 |
| 0009 | [Retry fidelity: restore the recorded execution shape, explicit values win](./0009-retry-fidelity.md) | Accepted | 2026-09-29 |
| 0010 | [Distribution: npm-only installs, staged OIDC releases](./0010-distribution-npm-only.md) | Accepted | 2026-09-12 |
| 0011 | [The cockpit: development lives in the dev checkout, main stays pristine](./0011-cockpit-dev-checkout.md) | Accepted | 2026-09-30 |
| 0012 | [Documentation that cannot drift: generated module map + executable architecture rules](./0012-documentation-cannot-drift.md) | Accepted | 2026-09-30 |
| 0013 | [TypeScript 7: the AST lives behind one adapter](./0013-typescript-7-unstable-ast.md) | Accepted | 2026-10-03 |
| 0014 | [The TS7 AST adapter reuses one API client per worker](./0014-ts7-api-singleton.md) | Accepted | 2026-10-06 |
| 0015 | [Two knowledge layers: CodeGraph for structure, graphify for semantics](./0015-codegraph-structural-index.md) | Accepted | 2026-10-10 |
| 0016 | [Retire graphify: CodeGraph is the sole structural index](./0016-retire-graphify.md) | Accepted | 2026-10-10 |
| 0017 | [Retry resume context is delivered system-side, never inside the task fence](./0017-resume-context-system-side.md) | Accepted | 2026-10-31 |
| 0018 | [The dispatch pre-flight: shape auto-switch, and the opt-in Jev-line gate](./0018-dispatch-preflight.md) | Accepted | 2026-10-31 |
| 0019 | [Project-local process checks: one umbrella `processChecks` flag](./0019-project-process-checks.md) | Accepted | 2026-10-31 |
| 0020 | [The `noJev` bypass is validated in the handler, not the schema](./0020-nojev-handler-validation.md) | Accepted | 2026-11-02 |
| 0021 | [No CRAP gate: complexity stays a smell, coverage debt is paid as targeted follow-ups](./0021-no-crap-gate-targeted-followups.md) | Accepted | 2026-11-06 |
| 0022 | [The pre-flight's second arm: drop the deadline, keep the approval gate](./0022-preflight-drop-timeout-arm.md) | Accepted | 2026-11-06 |
| 0023 | [One owner for the background deadline: the spawn arms it, only a settle ends a run](./0023-deadline-ownership.md) | Accepted | 2026-11-07 |
| 0024 | [The unit projection of the pre-flight: a batch unit's own declared deadline is dropped](./0024-unit-projection-preflight.md) | Accepted | 2026-11-07 |
| 0025 | [The Jev level is an observation: the gate is provenance + risk, and a model-aware arm is measured against outcomes](./0025-jev-level-as-observation.md) | Accepted | 2026-11-08 |
| 0026 | [A durable headState per repository: the boot restores the base branch and keeps the interrupted run's work](./0026-headstate-boot-repair.md) | Accepted | 2026-11-08 |
| 0027 | [One runtime context per extension invocation, plus injected capabilities, as the seam that lets `index.ts` give up its sections](./0027-runtime-context-for-index-extraction.md) | Accepted | 2026-11-08 |
| 0028 | [The test budget is a per-PR flow rule, not a stock ratio ceiling](./0028-test-budget-flow-rule.md) | Accepted | 2026-11-13 |
| 0029 | [A background delegation can carry a required guard](./0029-background-guard.md) | Accepted | 2026-11-29 |
| 0030 | [Remove Jev from the development process](./0030-remove-jev-from-dev-process.md) | Accepted | 2026-12-06 |
| 0031 | [Managed ephemeral git worktrees (`gitMode: "worktree"`)](./0031-ephemeral-git-worktrees.md) | Accepted | 2026-12-19 |
| 0032 | [Swapped-operations Tier 1 OS execution sandbox (`sandbox: "os"`)](./0032-os-execution-sandbox.md) | Accepted | 2026-12-20 |
| 0033 | [Docker Tier 2 execution sandbox (`sandbox: "docker"`) and `dryRun` preview mode](./0033-docker-sandbox-and-dry-run.md) | Accepted | 2026-12-21 |
| 0034 | [Declarative Policy-as-Code (Two-Tier Monotonic Pre-Spawn Governance)](./0034-declarative-policy-as-code.md) | Accepted | 2026-12-25 |
| 0035 | [Typed Output Contracts (`outputSchema`)](./0035-typed-output-contracts.md) | Accepted | 2026-12-25 |
| 0036 | [Durable Background Workflows & Worktree Chaining](./0036-durable-background-workflows.md) | Accepted | 2026-12-26 |
| 0037 | [Policy v2 — Repo-Local Path Denies, Per-Run Budget Ceilings, and Inline DLP Redaction](./0037-policy-v2-runtime-enforcement.md) | Accepted | 2026-12-27 |
| 0038 | [Zero-Dependency OpenTelemetry (OTel GenAI) OTLP/HTTP Export and W3C Traceparent Propagation](./0038-otel-genai-observability.md) | Accepted | 2027-01-01 |

**38 decisions** — every one is listed because a record without a heading/Status/Date fails CI.

<!-- END GENERATED: adr-index -->

## How to add one

Take the next number (`NNNN`, four digits zero-padded), copy the skeleton into
`.development/decisions/NNNN-slug.md`, fill in `Status`, `Date`, and `Issues`, then run `npm run docs:decisions`
to regenerate the index. The guard test enforces the index, so a new record without a regenerated index — or a
malformed one — fails CI.
