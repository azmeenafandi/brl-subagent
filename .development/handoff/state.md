## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `8ee5ba1` — **PR #707 merged** (#704 Milestone 2): `/brl-subagent policy` inspection modal + 19th config menu row, applied-policy surfacing in `get_subagent_result` and completion wakes, ADR 0034 and docs; epic #704 closed with a receipt. Prior: PR #706 merged (#704 Milestone 1, `3ef6f38`) — declarative two-tier policy-as-code core and pre-spawn wiring; PR #703 merged (#702); **v3.0.0 merged to `main`** (release PR #701, merge commit `c1d9f05`; tag `v3.0.0` pushed; published 2026-12-23 and npm `latest` **3.0.0**; 96 packed files match the tag), which shipped #684's M1–M3, #691, pi 1.11.0 parity (#699), README restructure (#700).
- **Running install:** **local-path dev checkout** at `/home/azmeen/public_projects/brl-subagent_workspace/brl-subagent-dev` (`dev @ 8ee5ba1`, includes merged PR #707) — switched 2026-12-25 from `npm:brl-subagent` 3.0.0 by `pi remove npm:brl-subagent` → `pi install <dev path>`; `/reload` is user-triggered (pending). Release checkpoint **open** for `8ee5ba1` (#707 src change unreleased; awaiting maintainer's call).
- **Board:** Open: #705 (epic filed by maintainer 2026-12-25; closure receipt for the previous unit is posted on its closed issue), #708 (fix: showLinesModal traps users under Kitty keyboard protocol and fails to await ctx.ui.custom; filed by maintainer 2026-12-25).
- **Suite:** 183 files / **3933** (3931 passed, 0 failed, 2 skipped) captured at `8ee5ba1` — measured on
  pi 1.11.0; typecheck clean; docs guards current (**79 modules**, **34 ADRs**). Sizes: `index.ts` 382; `tui.ts` 3,329; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,581; `session-manager.ts` 3,935; `mode-runners.ts` 1,990; `background-pipeline.ts` 1,396; `agent-tools.ts` 511; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 493; `terminal-notifier.ts` 556; `worktree-report.ts` 142; `commands.ts` 141; `unit-params.ts` 120; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Deferred by decision:** per-domain network allowlist proxying (ADR 0032/0033 keep `sandboxNetwork` boolean-only).
