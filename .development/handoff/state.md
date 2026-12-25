## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `b868830` — **v3.0.0 merged to `main`** (release PR #701, merge commit `c1d9f05`; bump `9cf45b7`; tag `v3.0.0` pushed on the merge commit; `dev` fast-forwarded to `c1d9f05` and `## Unreleased` re-opened at `b868830`). #684's three milestones shipped: M1 managed git worktrees (#685–#689, ADR 0031), #691 runtime-artifact fixes (#692), M2 Tier 1 OS sandbox (#693–#697, ADR 0032), M3 Docker sandbox + `dryRun` (#698, ADR 0033); pi 1.11.0 SDK parity (#699); README restructure (#700). The GitHub release `v3.0.0` is **published** (`2026-12-23T14:43:54Z`) and npm `latest` is **3.0.0**; the published tarball matches tag `v3.0.0` on all 96 packed files, 0 missing/0 byte mismatches. The running install was switched to `npm:brl-subagent` by ritual step 9.
- **Running install:** the **published package** — `npm:brl-subagent` at `/home/azmeen/.pi/agent/npm/node_modules/brl-subagent`, version **3.0.0** on pi **1.11.0**. Switched 2026-12-23 by ritual step 9 (`pi remove <dev checkout>` → `pi install npm:brl-subagent` → `pi update --extensions`) and `/reload` completed (`Session started` presetsDir resolves under the npm install); the `brl-subagent-dev` checkout stays on disk (`dev @ b868830`) but is no longer loaded. Release checkpoint closed.
- **Board:** Open: #702 (implementation in flight on branch fix/702-parallel-dryrun-record; merge held for maintainer approval).
- **Suite:** 179 files / **3849** (3847 passed, 0 failed, 2 skipped) captured at `b868830` — measured on
  pi 1.11.0; typecheck clean; docs guards current (**73 modules**, **33 ADRs**). Sizes: `index.ts` 382; `tui.ts` 3,301; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,522; `session-manager.ts` 3,931; `mode-runners.ts` 1,807; `background-pipeline.ts` 1,199; `agent-tools.ts` 506; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 493; `terminal-notifier.ts` 551; `worktree-report.ts` 142; `commands.ts` 139; `unit-params.ts` 120; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Deferred by decision:** per-domain network allowlist proxying (ADR 0032/0033 keep `sandboxNetwork` boolean-only).
