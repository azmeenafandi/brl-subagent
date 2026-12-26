# 0031. Managed ephemeral git worktrees (`gitMode: "worktree"`)

- **Status:** Accepted
- **Date:** 2026-12-19
- **Issues:** #684
- **Supersedes:** nothing. Extends ADR 0026's write-ahead durability model to a per-run worktree store (`.pi/worktree-state/<runId>.json`) while leaving `gitMode: "branch"` and `.pi/head-state/` intact.

## Context

`gitMode: "branch"` isolates a subagent by running `git checkout -b brl-subagent-<8hex>` in-place on the host working tree. Because all runs targeting the same repository share one working directory, `session-manager.ts` serializes them behind `gitBranchLocks`, refuses dirty host checkouts, and forces `runBackgroundFanOut` to reject `gitMode: "branch"` outright. Parallel writers on a single repository therefore have either zero git isolation (`gitMode: "none"`) or full serialization.

Milestone 1 of #684 introduces managed, ephemeral linked git worktrees (`gitMode: "worktree"`) rooted under the extension's validated scratch root, enabling concurrent isolated writes across single runs, foreground parallel `tasks`, and background `tasks` fan-out without mutating or requiring a clean host checkout.

Signed brief: `briefs/ephemeral-git-worktrees.md`.

## Decision

### D1. Mode scope — widen `GitMode`, enable `single` + `tasks`, defer `chain` & `graph`

- Widen `GitMode` to `"none" | "branch" | "worktree"` (keeping `"branch"` behavior unchanged) and accept all three in `isSubagentStateShape` / `restoreFromSession` so a global `gitMode: "worktree"` setting survives session restore.
- Enable `gitMode: "worktree"` for **single foreground**, **single background**, **foreground parallel `tasks`**, and **background `tasks` fan-out**.
- **Reject `chain` and `graph` loudly in M1** (`rejectWorktreeInUnsupportedMode`). Sequential `{previous}` chains and dependency-ordered DAG waves introduce cross-node filesystem visibility and intermediate merge semantics (whether step *N+1* sees step *N*'s tree or only its text output, and how sibling wave branches reconcile before a downstream wave starts). Deferring `chain`/`graph` keeps M1's contract unambiguous for independent units.

### D2. Teardown & integration (`worktreePolicy`) and settle-only `worktreeMergeLocks`

- Add optional `worktreePolicy: "keep-branch" | "diff-and-discard" | "auto-merge"` at call level and per-task in `tasks[]` (validated before any spawn via `invalidWorktreePolicyRejection`).
- Defaults: **background runs** and **`tasks` (foreground parallel & background fan-out)** default to `"keep-branch"`; **single foreground** defers to `approvalMode` (`prompt` under `writes`/`always` with UI, `auto-merge` under `auto`).
- On clean settle, always remove the worktree directory (`removeWorktree` + `pruneWorktrees`) and always delete empty branches (zero diff). Failed or aborted runs never auto-merge (partial edits are committed and kept on the branch unless `"diff-and-discard"` was explicitly requested).
- **`gitBranchLocks` bypass + settle-only `worktreeMergeLocks`:** worktree runs never acquire `gitBranchLocks`, so concurrent subagents on the same repository execute in parallel with zero lock contention. Only the `"auto-merge"` critical section acquires a short settle-only per-`repoRoot` mutex (`worktreeMergeLocks` in `src/worktree-lifecycle.ts`, keyed by canonicalized `repoRoot`): remove worktree first, verify host is clean and attached to `base.branch` (even if a sibling already merged and advanced `base.branch` past `base.sha`), run a 3-way `mergeBranchIntoRepo`, and delete the branch on success. If the host is dirty, detached, on another branch, or conflicts (`git merge --abort`), fall back cleanly to `"keep-branch"` naming the preserved branch and reason — never leaving conflict markers in the host checkout.

### D3. Durability, transport auto-retry reuse, and fail-closed commit preservation

- **Write-ahead state:** `prepareWorktreeRun` persists `.pi/worktree-state/<runId>.json` (`0o700`/`0o600`, atomic temp+rename, `WORKTREE_STATE_VERSION = 1`, carrying `worktreePolicy` and `sharedLinks`) *before* `git worktree add`, mirroring ADR 0026.
- **Commit-failure fail-closed preservation (ADR 0026 alignment):** during settlement, if `commitAll` fails on any policy other than explicit `"diff-and-discard"`, settlement fails closed — keeping the dirty worktree directory and its `WorktreeRecord` intact for recovery (`cleanup-failed (commit failed)`) rather than force-removing uncommitted edits.
- **Transport auto-retry reuse:** on a background attempt-1 transport drop, `settleWorktreeRun` retains the worktree directory and `WorktreeRecord`; `scheduleTransportRetry` reads `readWorktreeState(sourceRun.id)` and hands it off atomically (`attachExistingWorktree`: write `<newRunId>.json` then unlink `<oldRunId>.json`, forcing `gitMode: "worktree"` and preserving `worktreePolicy` even for fan-out origins whose `originalParams` deliberately omits `gitMode`). If attempt 2 fails pre-spawn, is cancelled via `stop_subagent` (`settleCancelledRetry`), or hits `failPreStart`, the held worktree is settled immediately.
- **Crash / boot / abandon / `retryRunId`:** boot reconciliation (`reconcileWorktreeStates`) never deletes branches and retains worktrees whose run is `Interrupted` (Row 5). When an orphaned or superseded worktree is retired (`abandonProductionRun`, boot Row 6 `cleaned-terminal`, or `retryRunId` retiring an `Interrupted` run via `retireSupersededWorktree`), `cleanupRecordedWorktree` unlinks `sharedLinks` and runs `commitAll` onto `brl-subagent-<id>` *before* `removeWorktree --force` + `pruneWorktrees`, preserving uncommitted partial edits.

### D4. Storage placement, `outputFile` re-anchoring, and preflight fail-closed boundaries

- **Scratch-root placement:** ephemeral worktrees live at `<scratch-root>/worktrees/<runId>` via `src/scratch-root.ts` + test-redirectable `src/scratch-spawn.ts` (`prepareWorktreeParent`, `0o700`, chain-validated, never `/tmp`), matching `.pi/extensions/worktree-guard`'s scratch classification with zero false positives. Subdirectory `cwd` values map to the matching relative path inside the worktree.
- **`outputFile` isolation (`reanchorOutputFile`):** before `buildSubagentPrompt` runs, any `outputFile` is mapped from host `cwd` to its matching path inside `handle.effectiveCwd`, walking existing worktree ancestors (`inspectWorktreeAncestors`) and leaf `lstatSync` to block escaping symlinks (`worktreeShare` or tracked symlinks). Parallel tasks therefore never collide on or mutate host `outputFile` paths, and `"diff-and-discard"` stays non-mutating on the host.
- **Non-git / unborn-HEAD preflight:** explicit `params.gitMode === "worktree"` fails closed pre-registration (Seam E / pre-spawn / batch pre-pass) on non-git directories or unborn `HEAD`, preventing dangling `running` rows and rejecting an entire `tasks` batch with zero spawns if any task fails preflight. Global config default (`state.config.gitMode === "worktree"`) logs a warning and falls back to `"none"` per unit. The legacy `preset?.name` quirk in `src/params.ts` remains confined strictly to `"branch" | "none"`.

### D5. Opt-in dependency provisioning (`brl-subagent.worktreeShare`)

- Add `"worktreeShare"` to `PROCESS_CHECK_KEYS` in `src/project-flags.ts` (`readWorktreeShare(cwd): string[]`, off by default, fail-open on missing/malformed manifest).
- `src/worktree-provision.ts` uses pure `node:fs` only (zero `node:child_process`, preserving `architecture-rules.test.ts` confinement; zero shell hooks). It rejects absolute paths, `..`, NUL bytes, escaping symlinks (verified against `realpath(repoRoot)`), and overlapping/nested entries (`a` + `a/b`), checks `lstatSync(destPath)` first to skip existing tracked targets without recording them in `sharedLinks`, and records created symlinks on `WorktreeRecord.sharedLinks`.
- `unlinkWorktreeShares` unlinks every recorded `sharedLinks` entry *before* `commitAll` and `captureWorkingDiff` (fail-closed on unlink error), preventing `120000` symlink entries from ever being committed even when `.gitignore` uses trailing-slash patterns like `node_modules/`.

### D6. Vocabulary ratchet narrowing and menu surface restraint

- Narrow `FORBIDDEN_TERMS` in `src/__tests__/runtime-vocabulary.test.ts` from `/worktree/i` to `/worktree-guard|worktree-prep/i`: `"worktree"` is now a shipped public API term (`gitMode: "worktree"`, `worktreePolicy`, `worktreeOutcome`), while internal repo-local process extensions (`worktree-guard`, `worktree-prep`) remain barred from shipped runtime prose.
- Do **not** add a `/brl-subagent gitmode` command or menu row (`#78` deliberately removed it; `menu-config-items.test.ts` pins the 17 config rows).

## Alternatives rejected

- **Reusing `gitBranchLocks` for worktree runs:** preserves the exact concurrency bottleneck worktrees exist to eliminate.
- **Unrestricted shell hooks (`postWorktreeCreate`) for dependency setup:** violates process-execution confinement and introduces arbitrary command execution on untrusted repositories; opt-in manifest symlinks cover the common `node_modules`/vendor case safely.
- **Leaving `outputFile` pointing at the host checkout:** allows parallel tasks and `"diff-and-discard"` runs to leak writes into the host working tree and collide across concurrent units.
- **Enabling `chain` / `graph` in M1 by giving each node an independent worktree:** breaks the user's expectation that step 2 edits files created by step 1.
- **Auto-deleting dirty worktrees when `commitAll` fails:** violates ADR 0026's non-destruction contract; failing closed keeps the work recoverable.

## Consequences

- Single (foreground/background), foreground parallel `tasks`, and background `tasks` fan-out can run concurrent isolated writers against a dirty host checkout with zero `gitBranchLocks` contention and isolated `outputFile` writes.
- Three new source modules land under `src/` (`worktree-state.ts`, `worktree-provision.ts`, `worktree-lifecycle.ts`; `SRC_FILE_COUNT` 65 → 68), all strictly free of `node:child_process` imports.
- `chain` and `graph` remain explicitly unsupported for `gitMode: "worktree"` until a follow-up designs cross-node branch handoff. *(Update 2026-12-26: lifted by ADR 0036 / issue #705 Milestone 2 via per-node `baseRef` chaining and deterministic multi-parent 3-way merges.)*
- `gitMode: "branch"` and its `headState` boot-repair path remain untouched for callers who want in-place work branches.
