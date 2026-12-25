## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `6b814f9` — **PR #703 merged** (#702): foreground parallel `tasks` with `dryRun: true` + `sandbox: "none"` now persists `run.dryRun`/`originalParams.dryRun` and retries restore it; issue #702 closed 2026-12-25 with receipt. Prior: **v3.0.0 merged to `main`** (release PR #701, merge commit `c1d9f05`; tag `v3.0.0` pushed; published 2026-12-23 and npm `latest` **3.0.0**; 96 packed files match the tag), which shipped #684's M1–M3, #691, pi 1.11.0 parity (#699), README restructure (#700).
- **Running install:** the **published package** — `npm:brl-subagent` at `/home/azmeen/.pi/agent/npm/node_modules/brl-subagent`, version **3.0.0** on pi **1.11.0**. Switched 2026-12-23 by ritual step 9 (`pi remove <dev checkout>` → `pi install npm:brl-subagent` → `pi update --extensions`) and `/reload` completed (`Session started` presetsDir resolves under the npm install); the `brl-subagent-dev` checkout stays on disk (`dev @ 6b814f9`) but is no longer loaded. Release checkpoint **open** for `6b814f9` (#703 src change unreleased; awaiting maintainer's call).
- **Board:** Open: none (board clear; closure receipt posted on the closed issue).
- **Suite:** 179 files / **3850** (3848 passed, 0 failed, 2 skipped) captured at `6b814f9` — measured on
  pi 1.11.0; typecheck clean; docs guards current (**73 modules**, **33 ADRs**). Sizes: `index.ts` 382; `tui.ts` 3,301; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,522; `session-manager.ts` 3,931; `mode-runners.ts` 1,811; `background-pipeline.ts` 1,199; `agent-tools.ts` 506; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 493; `terminal-notifier.ts` 551; `worktree-report.ts` 142; `commands.ts` 139; `unit-params.ts` 120; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

## Open items

- **Unfiled carried nits:** review findings from #668–#671 and #693–#697 remain in the review records, not on the board.
- **Deferred by decision:** per-domain network allowlist proxying (ADR 0032/0033 keep `sandboxNetwork` boolean-only).
