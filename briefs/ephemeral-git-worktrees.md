# Brief: Ephemeral Git Worktrees — Milestone 1 (#684)

Slug: `ephemeral-git-worktrees` · Issue: #684 (Milestone 1) · Risk class: C1 (multi-unit, 3 sequential PRs targeting `dev`)

## Want

> "Now let's get into the details of Milestone 1. I need you to help me work out a detailed implementation plan for Milestone 1 that will be executed by a subagent. Only grill me on high level decisions that genuinely needs the maintainer's input. Structure your grilling question so that key decisions are decided early so that later questions cascade from these key decisions."
> — the maintainer, 2026-12-19

Deliver Milestone 1 of epic #684: managed, ephemeral per-run git worktrees (`gitMode: "worktree"`) rooted under the validated scratch root, eliminating the `gitBranchLocks` serialization bottleneck for single and parallel/fan-out runs while preserving crash durability and host-checkout safety.

## Facts

- `src/types.ts:266` defines `GitMode = "branch" | "none"`; `src/types.ts:1342-1345` validates persisted config against those two values.
- `src/git.ts:182-193` (`createWorkBranch`) runs `git checkout -b` in-place on the shared working tree, forcing the per-repository mutex `gitBranchLocks` in `src/session-manager.ts:83`.
- `src/background-pipeline.ts:273-285` (`runBackgroundFanOut`) rejects `gitMode: "branch"` for the whole batch because same-repo branch-mode spawns serialize on `gitBranchLocks`.
- `src/delegate-handler.ts:1690-1743` wires `gitMode: "branch"` for single foreground (falling back to `"none"` on non-git `cwd`), and `src/delegate-handler.ts:1911-1916` (`decideBranchOutcome`) drives TUI approval or auto-merge; `src/session-manager.ts:2368-2446` (`cleanupWorkBranch`) commits, captures diff, switches back, and deletes the branch in single background (refusing spawn on setup error at `:2907`).
- `src/mode-runners.ts` passes `gitMode` to `validateUnitPrePass` (H1) in `runChainMode`, `runParallelMode`, and `runGraphMode`, but does not create work branches in any foreground batch mode today.
- `src/scratch-root.ts` provides a chain-validated, owner-only (`0o700`) platform cache root (`~/.cache/brl-subagent` on Linux) with `RUNS_DIR = "runs"` and no `/tmp` fallback (`src/__tests__/no-temp-paths.test.ts` forbids `/tmp` in shipped `src/`).
- `src/headstate.ts` (ADR 0026) establishes the write-ahead durable record and pure boot-reconciliation table pattern (never deleting a work branch at boot); `src/boot-recovery.ts` invokes boot reconciliation and owns `abandonProductionRun`.
- `src/project-flags.ts:40` whitelists manifest keys in `PROCESS_CHECK_KEYS = ["processChecks", "backgroundGuard"]` (enforced by `src/__tests__/project-flags.test.ts`).
- `src/__tests__/architecture-rules.test.ts:51` confines `node:child_process` imports to `runner.ts` and `git.ts`; `src/__tests__/architecture-doc.test.ts` requires `// Purpose:` headers and `npm run docs:arch`; `src/__tests__/per-step-model.test.ts:350` ratchets `KNOWN_DELEGATE_KEYS` against `src/schema.ts`; `src/__tests__/registration-surface.test.ts` pins the registered schema against `src/__tests__/fixtures/registration-surface-876bb5d.json`.
- `.development/WORKTREE_FRAMEWORK.md:19-20,47-55` documents that trailing-slash `.gitignore` entries (`node_modules/`) do not ignore symlinks (mode `120000`), so provisioned symlinks must be unlinked before `git add -A` / `commitAll`.
- Next available ADR number in `.development/decisions/` is `0031` (`0030-remove-jev-from-dev-process.md` is the latest).

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Mode scope (D1) | Widen `GitMode` to `"none" \| "branch" \| "worktree"` (keep `"branch"` intact); wire single (fg/bg) + `tasks` (bg fan-out & fg parallel); reject `chain`/`graph` loudly for M1 | Unlocks concurrent isolated writes where tasks are independent without entangling M1 with sequential/DAG cross-node merge semantics |
| Teardown & integration policy (D2) | Add optional `worktreePolicy: "keep-branch" \| "diff-and-discard" \| "auto-merge"` at call level and per-task in `tasks[]`; always remove worktree dir on clean settle and delete empty branches; default bg & `tasks` to `"keep-branch"` and single fg to `approvalMode` (`prompt` for `writes`/`always`, `auto-merge` for `auto`); `"auto-merge"` falls back to `"keep-branch"` on dirty/detached `HEAD` or conflict | Prevents concurrent/background branches from mutating or racing on the host checkout, preserves real work instead of discarding it, and provides a clean primitive for M3 dry-run |
| Failure, auto-retry & crash recovery (D3) | Terminal failure/timeout/abort: commit partial edits, remove worktree dir, keep non-empty branch (unless `"diff-and-discard"`). Background transport auto-retry (attempt 1 → 2): retain and reuse the same worktree dir for attempt 2 (`<resume-context>` continuity) and clean up when attempt 2 settles (or if attempt 2 fails/cancels pre-spawn). Conductor crash (boot): retain worktree dir while `Interrupted`, remove dir (`--force` + prune) on abandon while keeping non-empty branches | Matches ADR 0026 (never lose partial work after a crash) and `#401` transport-retry continuity without leaking directories on terminal exit |
| Storage & non-git / unborn-HEAD handling (D4) | Store worktrees at `<scratch-root>/worktrees/<runId>` via `src/scratch-root.ts`; map subdirectory `cwd` to the matching relative path inside the worktree; explicit `gitMode: "worktree"` (call param or preset) fails closed pre-spawn on non-git or unborn-HEAD dirs; global config default warns and falls back to `"none"` | Inherits validated `0o700` confidentiality boundary with zero repo pollution, never silently runs unisolated when isolation was explicitly requested, and keeps global config safe in non-git folders |
| Dependency provisioning (D5) | Opt-in declarative `brl-subagent.worktreeShare: string[]` in `package.json` via `src/project-flags.ts` (contained repo-relative symlinked dirs only, off by default, zero shell hooks); unlink provisioned symlinks before `commitAll`/`captureWorkingDiff` | Solves missing gitignored deps (`node_modules`) safely without adding arbitrary shell execution before Milestone 2's sandbox and prevents accidental `120000` symlink commits |
| PR / unit slicing (D6) | 3 sequential PR units targeting `dev`: Unit 1 (Primitives + Durability + Provisioning + Boot Recovery), Unit 2 (Schema + Shared Lifecycle + Single fg/bg + Transport Retry), Unit 3 (Parallel `tasks` + Background Fan-Out + Surfaces + Docs/ADR 0031) | Keeps each unit independently reviewable, within the `120 + 2 × Δsource` test-budget flow rule, and isolated by risk surface |

## Implementation units

1. **Unit 1 — Primitives, Durability, Provisioning & Boot Recovery (zero dispatch behavior change):**
   - `src/git.ts`: `addWorktree`, `removeWorktree`, `pruneWorktrees`, `listWorktrees`, `mergeBranchIntoRepo` (aborts failed merge cleanly), `isUnbornHead`.
   - `src/scratch-root.ts`: `WORKTREES_DIR = "worktrees"`, `worktreeDirPath`, `ensureWorktreeParent`.
   - `src/worktree-state.ts`: atomic write-ahead `WorktreeRecord` store (`.pi/worktree-state/<runId>.json`), pure `reconcileWorktreeStates`, `buildWorktreeStateNotice`, 30-day `sweepWorktreeStates`.
   - `src/project-flags.ts` + `src/worktree-provision.ts`: `"worktreeShare"` in `PROCESS_CHECK_KEYS`, `readWorktreeShare`, realpath-contained symlink provisioner + unlink helper.
   - `src/boot-recovery.ts` + `src/index.ts`: boot worktree reconcile + `abandonProductionRun` worktree removal/prune.
2. **Unit 2 — Schema, Shared Lifecycle & Single Runs (fg + bg + transport retry):**
   - `src/types.ts`, `src/schema.ts`, `src/params.ts`, `src/history.ts`, `src/prelude.ts`, `src/validate.ts`: `GitMode`, `WorktreePolicy`, `KNOWN_DELEGATE_KEYS`, `SnapshotParams`, `snapshotOriginalParams`, `resolveRetryParams`, `gitModeExplicit`, `chain`/`graph` loud rejection, `registration-surface` fixture update.
   - `src/worktree-lifecycle.ts`: shared `prepareWorktreeRun`, `attachExistingWorktree`, `settleWorktreeRun` (symlink unlink → commit/diff → policy matrix & clean fallback).
   - `src/delegate-handler.ts`, `src/session-manager.ts`, `src/terminal-notifier.ts`, `src/background-pipeline.ts`, `src/mode-runners.ts`: single fg/bg wiring (no `gitBranchLocks` for worktrees), transport retry worktree reuse + pre-spawn refusal cleanup, `stop_subagent` partial commit.
3. **Unit 3 — Parallel `tasks` & Background Fan-Out, Surfaces, Docs & ADR 0031:**
   - `src/unit-params.ts`, `src/background-pipeline.ts` (`runBackgroundFanOut`), `src/mode-runners.ts` (`runParallelMode`): concurrent per-unit worktrees + per-task `worktreePolicy`.
   - `src/notify-completion.ts`, `src/agent-tools.ts`, `src/tui.ts`, `src/commands.ts`: surface kept/merged/discarded branch outcomes cleanly.
   - `.development/decisions/0031-ephemeral-git-worktrees.md`, `README.md`, `AGENT.md`, `.development/ARCHITECTURE.md` (`npm run docs:arch`, `npm run docs:decisions`).

## Done / acceptance

- `delegate_task` with `gitMode: "worktree"` runs concurrently across single (fg/bg), `runBackgroundFanOut`, and `runParallelMode` against the same repository with zero `gitBranchLocks` contention, including from a dirty conductor checkout.
- `worktreePolicy` (`keep-branch`, `diff-and-discard`, `auto-merge`) honors defaults, deletes empty branches, and safely falls back to `keep-branch` on dirty/detached/conflicting auto-merge without touching host checkout state.
- Attempt-1 transport drops reuse the surviving worktree for attempt 2 and tear it down when attempt 2 settles (or fails/cancels pre-spawn); conductor crashes retain the worktree until `abandonProductionRun` removes it cleanly while preserving non-empty branches.
- Explicit `gitMode: "worktree"` fails closed on non-git / unborn-HEAD directories; global config default warns and falls back to `"none"`; `chain` and `graph` reject `gitMode: "worktree"` loudly.
- `brl-subagent.worktreeShare` provisions contained symlinks and never commits `120000` symlink entries.
- All repo gates pass across all 3 PRs: `npm run typecheck`, `npm run check:imports`, `node scripts/check-vocabulary.mjs`, `node scripts/docs-arch.mjs --check`, `node scripts/docs-decisions.mjs --check`, `npx vitest run`, and `node scripts/check-test-budget.mjs --flow --base dev --head HEAD`.

## Falsifiers

1. **Concurrent fan-out isolation:** 2+ concurrent background fan-out or foreground `tasks` runs with `gitMode: "worktree"` against a dirty conductor repo serialize on a lock, mutate host `HEAD`/working tree, or fail on the dirty tree.
2. **Auto-merge safety fallback:** `worktreePolicy: "auto-merge"` against a dirty host tree, detached `HEAD`, or conflicting edit leaves merge markers or corrupts the host checkout instead of falling back to `keep-branch`.
3. **Symlink leak prevention:** `brl-subagent.worktreeShare: ["node_modules"]` (with `node_modules/` in `.gitignore`) commits a `120000` symlink or permits a `../` traversal outside `repoRoot`.
4. **Crash/abandon cleanup:** Dead-owner `WorktreeRecord` fails to remain inspectable while `Interrupted` or leaves an orphan entry in `git worktree list` after `abandonProductionRun`.
5. **Fail-closed boundaries:** Explicit `gitMode: "worktree"` silently runs unisolated on a non-git/unborn-HEAD directory, or `chain`/`graph` accepts `gitMode: "worktree"`.

confirmed: 2026-12-19 by azmeen
