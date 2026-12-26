## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `bc4cc4e` — **PR #715 merged** (#714): background worktree settlement propagates `commitSha` across completed/failed/aborted/fault paths so durable background `chain`/`graph` worktree nodes inherit upstream commits; #714 closed. Prior: PR #712 merged (#705 Milestone 2, `34c27ef`); PR #710 merged (#705 Milestone 1, `a1d1988`); PR #709 merged (#708, `456c424`); PR #707 merged (#704 Milestone 2, `8ee5ba1`); PR #706 merged (#704 Milestone 1, `3ef6f38`); PR #703 merged (#702); **v3.0.0 merged to `main`** (release PR #701, merge commit `c1d9f05`; tag `v3.0.0` pushed; published 2026-12-23 and npm `latest` **3.0.0**; 96 packed files match the tag), which shipped #684's M1–M3, #691, pi 1.11.0 parity (#699), README restructure (#700).
- **Running install:** **local-path dev checkout** at `/home/azmeen/public_projects/brl-subagent_workspace/brl-subagent-dev` (`dev @ bc4cc4e`, includes merged PR #715) — switched 2026-12-25 from `npm:brl-subagent` 3.0.0 by `pi remove npm:brl-subagent` → `pi install <dev path>`; `/reload` is user-triggered (pending). Release checkpoint **open** for `bc4cc4e` (#710 + #712 + #714 src changes unreleased; awaiting maintainer's call).
- **Board:** Open: #713 (TypeScript 7.1.2 migration — update AST adapter from `typescript/unstable/*` to stable subpaths; tooling).
- **Suite:** 193 files / **4020** (4018 passed, 0 failed, 2 skipped) captured at `bc4cc4e` — measured on
  pi 1.11.0; typecheck clean; docs guards current (**84 modules**, **36 ADRs**). Sizes: `index.ts` 419; `tui.ts` 3,383; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,673; `session-manager.ts` 4,029; `mode-runners.ts` 2,297; `background-pipeline.ts` 1,447; `agent-tools.ts` 672; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 650; `terminal-notifier.ts` 560; `worktree-report.ts` 142; `commands.ts` 141; `unit-params.ts` 129; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Deferred by decision:** per-domain network allowlist proxying (ADR 0032/0033 keep `sandboxNetwork` boolean-only).
