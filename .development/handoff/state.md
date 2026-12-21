## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `9baf65d` — **#684 Milestone 3 signed brief landed** (`briefs/docker-sandbox-and-dry-run.md`, `9baf65d`; comments on issue #684): Docker Tier 2 backend first (generic `SandboxBackend` seam, gondolin deferred), `sandbox` enum gains `"docker"`, ephemeral per-command containers, explicit project/env image config, same-path policy mounts, host-side file containment with containerized processes, and orthogonal `dryRun` preview mode with structured inline diff and unconditional discard. **Milestone 2 (Tier 1 OS execution sandbox) landed** via PRs #693, #694, #697 (ADR 0032); **Milestone 1 (managed worktrees)** via #685–#689. `v2.9.4` is the published package (`npm view brl-subagent version` → `2.9.4`); `dev` carries Milestones 1–2 under `## Unreleased`. Carried review findings from #693–#697 live in the review records, unfiled.
- **Running install:** this repo — the loaded extension is the `brl-subagent-dev` checkout (working tree, not an npm package); a `/reload` activates pulled changes.
- **Board:** Open: #684 (epic — Milestones 1–2 landed; Milestone 3 Tier 2 backends and `dryRun` open).
- **Suite:** 177 files / **3819** (3818 passed, 0 failed, 1 skipped) captured at `9baf65d` — measured on
  pi 1.10.0; typecheck clean; docs guards current (**72 modules**, **32 ADRs**). Sizes: `index.ts` 382; `tui.ts` 3,299; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,490; `session-manager.ts` 3,903; `mode-runners.ts` 1,790; `background-pipeline.ts` 1,173; `agent-tools.ts` 498; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 478; `terminal-notifier.ts` 548; `worktree-report.ts` 142; `commands.ts` 139; `unit-params.ts` 120; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **#684 Milestone 3 (open):** signed brief landed at `briefs/docker-sandbox-and-dry-run.md` (`9baf65d`); implementation not yet dispatched. Delivers Docker Tier 2 backend (`sandbox: "docker"`) and `dryRun: true` (worktree + structured diff capture + unconditional discard). Milestones 1–2 are landed on `dev`; the epic stays open until Milestone 3 and the repo gates are checked off. Review findings from #693–#697 remain carried/unfiled.
- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Banked brief:** `fix/597-mutant-reachability` (`6aa779d`, brief `b75f4b0`) remains unmerged and is not running.
