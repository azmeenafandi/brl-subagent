# Brief — subagent spend in the footer (`pi.appendUsage`)

Slug: `subagent-usage-footer` · grilled 2026-12-05, one question at a time, eight decisions.
Issue: #648 (`Usage: the footer excludes subagent spend — wire pi.appendUsage at every run's settle`).
Ship shape: **one unit**, one PR, C2, one review round expected.

## Want

> "I agree we should take a look into `appendUsage`. Proceed with the recon (use the codegraph MCP
> first). I'll be here for the grilling."
> — the maintainer, 2026-12-05.

The number the footer shows must be the money actually spent, including the subagents; and it must
never be possible for that number to *drop* because a row was pruned or a run was re-entry.

## Facts

Provenance: `probe` = conductor measurements this session (scratch SessionManager, the live session
file, `node -e` over both installed SDK trees); `dist` = the installed 1.8.0 sources read for
behaviour; `file:line` = `dev @ cc511a2`.

| # | Fact | Source |
|---|---|---|
| F1 | `pi.appendUsage({kind, provider, model, usage, note})` appends a session entry of `type: "usage"` as a child of the current leaf and **advances the leaf**; it is persisted to the session file. Probe: 0 entries → 1, `entry.type === "usage"`, leaf null → set. | probe + `dist/core/session-manager.js:905` |
| F2 | `getSessionStats()` sums **three** sources — assistant messages, `type: "usage"` entries, and `compaction`/`branch_summary` usage — and feeds the footer cost, session stats, `/session` per-model breakdown and HTML export. It never enters LLM context or the transcript. There is **no pi-side cost limit**. | `dist/core/agent-session.js:3580`, `docs/extensions.md:1701` |
| F3 | The full `Usage` (input/output/cacheRead/cacheWrite/totalTokens/`cost{input,output,cacheRead,cacheWrite,total,totalFromProvider}`) lives only on child **messages**. Our run record is flattened: `cost`, `tokensIn`, `tokensOut`, `turns`, `model` (provider folded into the model string, no cache split). | session-file probe (24 run entries, keys printed) + `src/types.ts:413` |
| F4 | Foreground folds usage from parsed `message_end` events (`accumulateUsage`); background folds `session.messages` assistant turns (`recordSessionUsage`). Both keep the raw messages, so per-model grouping is available without new plumbing. | `src/runner.ts:510`, `src/session-manager.ts:2644` |
| F5 | The deadline path writes a run **twice** — a classification snapshot, then the payload via amendment — under one run id; retries mint a **new** run id (`attempt`, `resumeOf`/`dispatchId`); `boot-recovery` marks runs interrupted and **never** calls `finalizeRunEntry`. | `src/session-manager.ts:2209-2240`, `:3063`, `src/boot-recovery.ts:158` |
| F6 | Foreground has **5** `runSubagent` call sites (`delegate-handler` ×2 incl. the same-id timeout re-entry, `mode-runners` ×3); every terminal record on **both** paths is written through one function, `persistRunRecord(pi, entry, …)`. `runSubagent` does not take `pi`. | `src/delegate-handler.ts:1267,1319`, `src/mode-runners.ts:551,918,1389` |
| F7 | Our session-entry scanners filter `type === "custom"` (`history.ts:73`, `state.ts:347,440`), so a new `usage` entry is inert for them. | `src/history.ts:69`, `src/state.ts:340,432` |
| F8 | Measured gap on this session: conductor 364 assistant turns / 301,550 in / 281,597 out / **$0.8024**; 8 settled runs, 332 turns / 371,324 in / 256,283 out / **$0.5290**; true total **$1.3315** → **39.7% invisible**. | probe over the live session file |
| F9 | No pi floor is declared anywhere (`peerDependencies` all `"*"`, no `engines`), and there is **no feature-detection precedent** in `src/` (`typeof pi.X === "function"` → 0 hits). `ExtensionAPI.appendUsage` does not exist in 1.7.0. | `package.json`, `rg` over `src/` |
| F10 | The cost breakdown keys usage entries by **`provider/model`** and ignores `note`, so `note` is purely forensic. | `dist/core/usage-totals.js:47` |
| F11 | Run history is pruned at `MAX_RUN_HISTORY_ENTRIES = 500` (`pruneSessionRuns` trims only `brl-subagent-run` entries); a run entry averages **8.9 KB**, a usage entry a few hundred bytes. | `src/history.ts:69`, `src/types.ts:839`, session-file probe |
| F12 | A foreground parent sees only `message_update`, `message_end` and `tool_result_end` from the child's stream — it never sees the child's session file or its compaction events. A foreground child's own subagents are therefore structurally invisible to the parent. | `src/runner.ts:958-999` |

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| Q1 — who appends | **The conductor, at each run's settle.** | The only shape that can see foreground *subprocess* runs at all; the child-side variant writes into its own session and does not fix the parent's footer. |
| Q2 — exactly-once | **Append only where the payload lands** (fresh terminal write + its one amendment); the deadline snapshot writes no usage; flags `entryWritten`/`snapshot` are the guarantee. | Reuses a mutant-pinned invariant instead of introducing a marker that can drift from what it marks. |
| Q3 — granularity | **One entry per `(provider, model)` group inside the run**; one per run in every case measured. | `/session`'s per-model breakdown stays truthful exactly when a run spans models; a single aggregated entry would misattribute real money. |
| Q4 — nested cost | **Background children fold `usage` + compaction/branch-summary entries** into the run's cost; the foreground residual is documented, not papered over. | Makes "a run's recorded cost is what the child's own session would report" true for the path where it is knowable. |
| Q5 — host < 1.8.0 | **Feature-detect + one-time loud log, and raise `peerDependencies` to `>=1.8.0`.** | The runtime tolerates the old host; the manifest stops promising `*` while a feature quietly degrades. |
| Q6 — placement | **The grouped usages ride on `persistRunRecord`**, called by both paths. | Converts "remember to also append" into "the write carries it" — the only version that survives a future mode. Write order: record first, then usage. |
| Q7 — pruning | **Never prune usage entries.** | The footer's total must not drop when run history is trimmed; size is negligible beside message traffic. |
| Q8 — `note` | **`<label> (<run id, 8>)`**, falling back to `description`, then `run`. | Survives record pruning and is the same key `retryRunId` accepts, so the note stays actionable. |
| Conductor's (recorded, not asked) | `kind: "subagent"`; skip groups whose usage is all zero; accept that a snapshotted-but-never-settled run contributes nothing. | No zero-cost noise; the missing entry is honest — we never learned that run's usage. |

## Acceptance (what the implementation must satisfy)

- A pin that **the snapshot write produces no usage entry** (Q2/A's falsifier), and that the
  amendment produces exactly one per model group.
- A pin that **every settle site produces entries**: a foreground run, a background run, and the
  timeout re-entry — all through `persistRunRecord`, so a forgotten call is a type error.
- A pin that a run with `turns: 0` writes no entry.
- A pin that a child session carrying a `usage` entry and a compaction entry folds both into the
  parent's recorded cost (Q4/C).
- A pin that the run-entry scanners ignore `type: "usage"` (F7) — history and state stay unchanged.
- A pin that a host without `appendUsage` logs once and never throws, and does not redact the run.
- `npx tsc --noEmit`, the full suite, `check-imports.mjs`, and a live probe on a real session showing
  the footer total move by the subagent spend.

confirmed: 2026-12-05 by Azmeen
