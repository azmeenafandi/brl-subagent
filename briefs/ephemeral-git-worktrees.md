# Brief: Ephemeral Git Worktrees — Milestone 1 (#684)

Slug: `ephemeral-git-worktrees` · Issue: #684 (Milestone 1) · Risk class: C1 (multi-unit, 3 sequential PRs targeting `dev`) · Revised post-critique against `dev` (`d2ec810`)

## Want

> "Now let's get into the details of Milestone 1. I need you to help me work out a detailed implementation plan for Milestone 1 that will be executed by a subagent. Only grill me on high level decisions that genuinely needs the maintainer's input. Structure your grilling question so that key decisions are decided early so that later questions cascade from these key decisions."
> — the maintainer, 2026-12-19

Deliver Milestone 1 of epic #684: managed, ephemeral per-run git worktrees (`gitMode: "worktree"`) rooted under the validated scratch root, eliminating the `gitBranchLocks` serialization bottleneck for single and parallel/fan-out runs while preserving crash durability and host-checkout safety.

## Facts

- `src/types.ts:266` defines `GitMode = "branch" | "none"`; `src/types.ts:1316,1342-1345` (`isSubagentStateShape`) and `src/state.ts:389` (`restoreFromSession`: `data.gitMode === "branch" ? "branch" : "none"`) clamp persisted `gitMode` to `"branch" | "none"`.
- `src/git.ts:182-193` (`createWorkBranch`) runs `git checkout -b` in-place on the shared working tree, forcing the per-repository mutex `gitBranchLocks` in `src/session-manager.ts:83`. `src/git.ts:149-164` (`getHeadBranch`) already computes `unborn: boolean`.
- `src/background-pipeline.ts:273-285` (`runBackgroundFanOut`) rejects `gitMode: "branch"` because same-repo spawns serialize on `gitBranchLocks`; `:416-429` deliberately omits `gitMode` (and `background`, `approvalMode`, `force`) from `snapshotOriginalParams` (pinned by `src/__tests__/retry-pins.test.ts:312-330`).
- `src/delegate-handler.ts:1201-1204` registers the foreground run (Seam F) before `prepareWorkBranch` (Seam G), runs git teardown (`:1348`) before `isSubagentError(result)` (`:1456`), and omits `gitBranch` from `successResult`/`buildFailureReport` text (`:2014-2080`). `src/session-manager.ts:2745` runs branch setup after `createAgentSession` (`:1963`), and `settleCancelledRetry` (`:3203-3206`) returns normally (`isError: false`).
- `src/sanitize.ts:93-116` (`validateOutputFile`) returns an absolute host path that `buildSubagentPrompt` (`src/prompt.ts:84-98`) injects verbatim into the child prompt.
- `src/params.ts:570-579` has a ratcheted legacy quirk (`params.gitMode ?? preset?.name`) pinned by `src/__tests__/resolve-params.test.ts:521-545`; `SubagentPreset` has no `gitMode` field. `/brl-subagent gitmode` was removed in `#78` (`src/__tests__/menu-config-items.test.ts:38-56` pins 17 exact rows).
- `src/scratch-root.ts` provides a validated `0o700` cache root; test isolation redirects `src/scratch-spawn.ts` (`__setScratchRoot`) via `src/__tests__/setup-scratch-root.ts` and `src/__tests__/fixtures/temp-lifecycle.ts`.
- `src/headstate.ts` (ADR 0026) establishes write-ahead durable records and pure boot reconciliation (never deleting a branch at boot); `src/boot-recovery.ts` + `src/recovery-surface.ts` own boot reconciliation and `abandonProductionRun`.
- Enforced CI ratchets verified at `d2ec810`:
  - `src/__tests__/runtime-vocabulary.test.ts:61` bans `/worktree/i` across `src/**`.
  - `src/__tests__/import-convention.test.ts:45` pins `SRC_FILE_COUNT = 65`.
  - `src/__tests__/architecture-rules.test.ts:51` confines `node:child_process` to `runner.ts` and `git.ts`.
  - `src/__tests__/architecture-doc.test.ts` requires `// Purpose:` headers and `npm run docs:arch`.
  - `src/__tests__/project-flags.test.ts` ratchets `PROCESS_CHECK_KEYS` in `src/project-flags.ts:40`.
  - `src/index.ts:108-120` (`_ResolveInputCoverage`), `src/__tests__/per-step-model.test.ts:350` (`KNOWN_DELEGATE_KEYS`), `src/__tests__/retry-pins.test.ts:410-457` (`RESOLVE_KEYS`), and `src/__tests__/registration-surface.test.ts` (`fixtures/registration-surface-876bb5d.json`) pin the schema/retry surface.
  - Four test files (`git-auto-approve.test.ts:66`, `session-manager.test.ts:70`, `branch-lock-convoy.test.ts:70`, `branch-headstate-refusal.test.ts:55`) mock `../git` without `importOriginal`.
  - `scripts/check-test-budget.mjs:69` enforces `WALL_CEILING_MS = 90_000` (90 s) and per-PR flow `120 + 2 × max(Δsource, 0)`.
- `.pi/extensions/worktree-guard/index.ts:233-268` classifies linked worktrees at `<scratch-root>/worktrees/<runId>` on `brl-subagent-*` as scratch (zero false positives). Next ADR number is `0031`.

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Mode scope (D1) | Widen `GitMode` to `"none" \| "branch" \| "worktree"` (keep `"branch"` intact); wire single (fg/bg) + `tasks` (bg fan-out & fg parallel); reject `chain`/`graph` loudly for M1 | Unlocks concurrent isolated writes where tasks are independent without entangling M1 with sequential/DAG cross-node merge semantics |
| Teardown & integration policy (D2) | Add optional `worktreePolicy: "keep-branch" \| "diff-and-discard" \| "auto-merge"` at call level and per-task in `tasks[]`; always remove worktree dir on clean settle and delete empty branches; default bg & `tasks` to `"keep-branch"` and single fg to `approvalMode` (`prompt` for `writes`/`always`, `auto-merge` for `auto`). Run `"auto-merge"` under a short settle-only per-`repoRoot` mutex (`worktreeMergeLocks`): if host is clean and still attached to `base.branch` (even if a sibling advanced `base.branch` past `base.sha`), attempt a clean 3-way merge (`mergeBranchIntoRepo`), falling back to `"keep-branch"` on dirty/detached/moved-branch/conflict (`git merge --abort`) | Prevents concurrent `.git/index.lock` races and host mutation, allows clean sequential merges across parallel `tasks`, preserves real work, and provides M3's dry-run primitive |
| Failure, auto-retry & crash recovery (D3) | Terminal failure/timeout/abort: unlink `sharedLinks`, commit partial edits, remove worktree dir, keep non-empty branch (unless `"diff-and-discard"`). Background transport auto-retry (attempt 1 → 2): retain and reuse the same worktree dir (atomic record handoff preserving `worktreePath`, overriding `gitMode: "worktree"` and `worktreePolicy` from `WorktreeRecord` so fan-out retries never lose isolation) and clean up on attempt-2 settle, `failPreStart`, or `settleCancelledRetry`. Conductor crash / abandon / `retryRunId`: retain dir while `Interrupted`; on `abandonProductionRun`, boot Row 6 (`cleaned-terminal`), or `retryRunId` retiring an interrupted run, unlink `sharedLinks` + `commitAll` onto `brl-subagent-<id>` before `git worktree remove --force` + `prune` | Matches ADR 0026 (never lose uncommitted partial work), preserves `#401` retry continuity even for fan-out tasks, and closes `stop_subagent` armed-retry leaks |
| Storage, `outputFile` & non-git / unborn-HEAD handling (D4) | Store worktrees at `<scratch-root>/worktrees/<runId>` via `src/scratch-root.ts` + redirect-aware `src/scratch-spawn.ts`; map subdirectory `cwd` inside the worktree; re-anchor relative `outputFile` inside `handle.effectiveCwd` before `buildSubagentPrompt` (stays non-mutating on host under `"diff-and-discard"`). Explicit `params.gitMode === "worktree"` fails closed pre-registration (Seam E / pre-spawn) on non-git or unborn-HEAD dirs; global config default (`state.config.gitMode === "worktree"`) warns and falls back to `"none"`. Keep `params.ts:575` `preset?.name` quirk confined to `"branch" \| "none"` | Inherits `0o700` confidentiality + test-harness isolation, prevents `outputFile` host leaks/collisions, avoids `#340` dangling run rows, and keeps `resolve-params.test.ts` green |
| Dependency provisioning (D5) | Opt-in declarative `brl-subagent.worktreeShare: string[]` in `package.json` via `src/project-flags.ts` (pure `node:fs`, zero `child_process`, zero shell hooks, off by default); validate contained repo-relative paths, reject overlapping/nested entries, skip existing targets via `lstatSync` (never adding skipped paths to `sharedLinks`), and unlink `sharedLinks` before `commitAll` / `captureWorkingDiff` | Solves missing gitignored deps safely under `architecture-rules.test.ts`, prevents `120000` symlink commits even with trailing-slash `.gitignore`, and never clobbers tracked files |
| PR slicing, vocabulary & menu scope (D6) | 3 sequential PR units targeting `dev`: Unit 1 (Primitives + Durability + Provisioning + Boot Recovery), Unit 2 (Schema + Shared Lifecycle + Single fg/bg + Transport Retry), Unit 3 (Parallel `tasks` + Background Fan-Out + Surfaces + Docs/ADR 0031). Narrow `runtime-vocabulary.test.ts` `FORBIDDEN_TERMS` `/worktree/i` → `/worktree-guard\|worktree-prep/i` in Unit 1 (recorded in ADR 0031). Do not add a `/brl-subagent gitmode` menu item (`#78` removed it) | Keeps each PR independently mergeable within test budget, reflects `"worktree"` becoming a public API term, and avoids unsolicited menu/command surface churn |

## Implementation units

1. **Unit 1 — Primitives, Durability, Provisioning & Boot Recovery (zero dispatch behavior change):**
   - `src/git.ts`: `addWorktree`, `removeWorktree`, `pruneWorktrees`, `listWorktrees`, `mergeBranchIntoRepo` (`git merge --abort` on failure); reuse `getHeadBranch().unborn`.
   - `src/scratch-root.ts` + `src/scratch-spawn.ts`: `WORKTREES_DIR = "worktrees"`, `worktreeDirPath`, `ensureWorktreeParent`, redirect-aware `prepareWorktreeParent`.
   - `src/worktree-state.ts`: atomic write-ahead `WorktreeRecord` store (`.pi/worktree-state/<runId>.json`, persisting `worktreePolicy` + `sharedLinks`), `__setWorktreeStateDir`, pure `reconcileWorktreeStates` (6 verdicts; Row 6 unlinks `sharedLinks` + `commitAll` before remove), `buildWorktreeStateNotice`, 30-day sweep.
   - `src/project-flags.ts` + `src/worktree-provision.ts`: `"worktreeShare"` in `PROCESS_CHECK_KEYS`, `readWorktreeShare`, pure-`fs` realpath-contained provisioner + `unlinkWorktreeShares`.
   - `src/recovery-surface.ts`, `src/boot-recovery.ts`, `src/index.ts`: boot worktree reconcile + `AbandonDeps.cleanupWorktree` (`commitAll` before `removeWorktree --force` + `prune`).
   - Test/ratchet updates: `temp-lifecycle.ts` (`__setWorktreeStateDir`), `runtime-vocabulary.test.ts` (narrow `FORBIDDEN_TERMS`), `import-convention.test.ts` (`SRC_FILE_COUNT` 65 → 67), `git-auto-approve.test.ts` (`importOriginal`).
2. **Unit 2 — Schema, Shared Lifecycle & Single Runs (fg + bg + transport retry):**
   - `src/types.ts`, `src/state.ts`, `src/schema.ts`, `src/params.ts`, `src/index.ts`, `src/history.ts`, `src/prelude.ts`, `src/validate.ts`: `GitMode`, `isGitMode`, `WorktreePolicy`, `isSubagentStateShape`, `state.ts:389` restore, `KNOWN_DELEGATE_KEYS`, `ResolveInputParams` / `_ResolveInputCoverage`, `SnapshotParams`, `snapshotOriginalParams`, `resolveRetryParams`, `gitModeExplicit`, `validateWorktreePreflight`, `rejectWorktreeInUnsupportedMode`, `invalidWorktreePolicyRejection`.
   - `src/worktree-lifecycle.ts`: `reanchorOutputFile`, `prepareWorktreeRun`, `attachExistingWorktree` (atomic write-new + unlink-old preserving `worktreePath`), `settleWorktreeRun` (settle-only `worktreeMergeLocks`, failed/aborted never auto-merge), `retireSupersededWorktree`.
   - `src/delegate-handler.ts`, `src/session-manager.ts`, `src/terminal-notifier.ts`, `src/background-pipeline.ts`, `src/mode-runners.ts`: Seam E preflight + foreground wiring (teardown aware of `isSubagentError`, print branch/outcome in `successResult`/`buildFailureReport`, replace deleted-dir `#474` probe); background wiring (after `verifyGuardLoaded`+`prepareRunScratch`, before `createAgentSession`, bypass `gitBranchLocks`, cleanup in `failPreStart` & `settleCancelledRetry`, `scheduleTransportRetry` override from `WorktreeRecord`).
   - Test/ratchet updates: `import-convention.test.ts` (`67 → 68`), `retry-pins.test.ts` (`SEED`/`RESOLVE_KEYS`), `fixtures/registration-surface-876bb5d.json`, `importOriginal` in `session-manager.test.ts` / `branch-lock-convoy.test.ts` / `branch-headstate-refusal.test.ts`.
3. **Unit 3 — Parallel `tasks` & Background Fan-Out, Surfaces, Docs & ADR 0031:**
   - `src/unit-params.ts`, `src/background-pipeline.ts` (`runBackgroundFanOut`), `src/mode-runners.ts` (`runParallelMode`): concurrent per-unit worktrees, per-task `worktreePolicy`, re-anchored `outputFile`.
   - `src/notify-completion.ts`, `src/agent-tools.ts`, `src/tui.ts`: surface `gitBranch` + `worktreeOutcome` across completion wakes, `get_subagent_result`, and TUI renderers.
   - `.development/decisions/0031-ephemeral-git-worktrees.md`, `README.md`, `AGENT.md`, `.development/ARCHITECTURE.md` (`npm run docs:arch`, `npm run docs:decisions`).

## Done / acceptance

- `delegate_task` with `gitMode: "worktree"` runs concurrently across single (fg/bg), `runBackgroundFanOut`, and `runParallelMode` against a dirty host repo with zero `gitBranchLocks` contention and isolated `outputFile` writes.
- `worktreePolicy` (`keep-branch`, `diff-and-discard`, `auto-merge`) honors defaults, deletes empty branches, serializes `auto-merge` behind `worktreeMergeLocks` (3-way merging cleanly onto an advanced `base.branch`), and falls back cleanly to `keep-branch` on dirty/detached/moved/conflicting host state.
- Attempt-1 transport drops reuse the surviving worktree for attempt 2 (even in fan-out) and tear down cleanly on attempt-2 settle, `failPreStart`, or `settleCancelledRetry`; conductor crashes retain the worktree until `abandonProductionRun` / Row 6 / `retryRunId` commits partial edits and removes it cleanly.
- Explicit `params.gitMode === "worktree"` fails closed pre-registration on non-git / unborn-HEAD dirs; global config default survives `state.ts` session restore and warns + falls back to `"none"`; `chain`/`graph` reject loudly.
- `brl-subagent.worktreeShare` provisions contained symlinks via `node:fs` only, skips existing tracked targets, and never commits `120000` symlink entries.
- All repo gates pass across all 3 PRs: `npm run typecheck`, `npm run check:imports`, `node scripts/check-vocabulary.mjs`, `node scripts/docs-arch.mjs --check`, `node scripts/docs-decisions.mjs --check`, `npx vitest run` (≤ 90 s), and `node scripts/check-test-budget.mjs --flow --base dev --head HEAD`.

## Falsifiers

1. **Concurrent fan-out & `outputFile` isolation:** 2+ concurrent background fan-out or foreground `tasks` runs with `gitMode: "worktree"` (with relative `outputFile`) against a dirty host repo serialize on a lock, write `outputFile` into the host tree, mutate host `HEAD`/working tree, or fail on the dirty tree.
2. **Auto-merge safety & sequential merge:** `worktreePolicy: "auto-merge"` fails to cleanly merge two disjoint concurrent tasks sequentially behind `worktreeMergeLocks`, OR leaves conflict markers / mutates the host checkout on dirty host tree, detached `HEAD`, or conflicting edit instead of falling back to `keep-branch`.
3. **Symlink leak prevention:** `brl-subagent.worktreeShare: ["node_modules"]` (with `node_modules/` in `.gitignore`) commits a `120000` symlink, clobbers an existing tracked target, or permits `../` / escaping symlink traversal.
4. **Crash / abandon / retry cleanup:** Dead-owner `WorktreeRecord` fails to remain inspectable while `Interrupted`, loses uncommitted partial edits on `abandonProductionRun` / Row 6 / `retryRunId`, or leaves an orphan entry in `git worktree list` or leaked worktree after `stop_subagent` during an armed transport retry.
5. **Fail-closed boundaries & restore:** Explicit `gitMode: "worktree"` silently runs unisolated or leaves a dangling `running` row on non-git/unborn-HEAD; persisted global `gitMode: "worktree"` resets to `"none"` on session restore; or `chain`/`graph` accepts `gitMode: "worktree"`.

confirmed: 2026-12-19 by azmeen
