## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `96f2483` — **pi 1.11.0 SDK parity landed via PR #699** (merge commit `96f2483`, C3, no `src/` change; four `@earendil-works/*` devDependencies and lockfile to 1.11.0, plus pi 1.11.0's pinned `minimatch` 11.0.13). Earlier: #684 Milestone 3 Docker sandbox via #698 (ADR 0033), M2 Tier 1 OS sandbox via #693–#697 (ADR 0032), M1 worktrees via #685–#689. `v2.9.4` is the published package (`npm view brl-subagent version` → `2.9.4`); `dev` carries those changes under `## Unreleased`.
- **Running install:** this repo — the loaded extension is the `brl-subagent-dev` checkout (working tree, not an npm package); a `/reload` activates pulled changes.
- **Board:** Open: none (board clear; issue closed 2026-12-21 with receipt).
- **Suite:** 179 files / **3848** (3846 passed, 0 failed, 2 skipped) captured at `96f2483` — measured on
  pi 1.11.0; typecheck clean; docs guards current (**73 modules**, **33 ADRs**). Sizes: `index.ts` 382; `tui.ts` 3,301; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,522; `session-manager.ts` 3,931; `mode-runners.ts` 1,807; `background-pipeline.ts` 1,199; `agent-tools.ts` 506; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 493; `terminal-notifier.ts` 551; `worktree-report.ts` 142; `commands.ts` 139; `unit-params.ts` 120; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Deferred by decision:** per-domain network allowlist proxying (ADR 0032/0033 keep `sandboxNetwork` boolean-only).
