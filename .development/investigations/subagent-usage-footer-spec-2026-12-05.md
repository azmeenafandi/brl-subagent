# Spec — subagent spend in the footer (`pi.appendUsage`)

Issue: #648 · brief: `briefs/subagent-usage-footer.md` (grilled 2026-12-05, eight decisions) ·
worktree: `../brl-subagent-wt-usage` · branch `feat/subagent-usage-footer` (from `dev` @ `cc511a2`;
this file is committed on that branch, not on `dev`).
Risk: **C2** (cross-module behaviour + a manifest floor; no state/concurrency/teardown surface) ·
Review: focused C2, one round expected.

## Why

Pi's footer reports only what the *conductor's* session wrote. A subagent runs in its own session, so
its money never reaches the footer, `/session`, session stats or the HTML export. Measured on the
session that produced this spec:

| | turns | in | out | cost |
|---|---|---|---|---|
| Conductor (what the footer shows) | 364 | 301,550 | 281,597 | $0.8024 |
| 8 settled subagent runs | 332 | 371,324 | 256,283 | $0.5290 |
| True total | 696 | 672,874 | 537,880 | **$1.3315** |

**39.7% invisible**, and the subagents burned *more* input tokens than the conductor. Our own cost
gate already counts that spend (`getSessionTotalCost` sums run-record costs), so the gate and the
footer disagree — the footer is the surface that lies. The subagents also burned more input than the
conductor, which is why the visual lie is not a rounding error.

`pi.appendUsage({kind, provider, model, usage, note})` exists for exactly this (pi 1.8.0) and appends
a `type: "usage"` session entry that `getSessionStats()` sums.

## The change

1. **`usageGroupsFrom(messages)`** — a new helper that groups assistant messages by
   `provider` + `model` (`responseModel ?? model`, matching pi's own breakdown key at
   `dist/core/usage-totals.js:47`) and sums each group's `usage`. It also folds `role ===
   "toolResult"` usage (r2, see below), attributed like compaction. Groups whose usage is entirely
   zero are dropped. Lives next to `accumulateUsage` so the two usage semantics stay in one file.
2. **`persistRunRecord(pi, entry, usageGroups?)`** — after the run record is appended, append one
   `pi.appendUsage({kind: "subagent", provider, model, usage, note})` per group, with
   `note = "<label|description|run> (<run id, 8>)"`. This is the **single** structural point: both
   paths already write their terminal record here, so a new mode cannot forget it, and the
   `payload`-shaped argument makes an omission a type error rather than a silent undercount.
   **Write order: record first, then usage** — a run whose record failed must not leave money
   attributed to a run nobody can see.
3. **Background path** (`finalizeRunEntry`) builds the groups from the child session's
   `usage` entries, its `compaction`/`branch_summary` usage **and** its `toolResult` usage, in
   addition to its assistant messages — so the appended total equals what the child's own footer
   showed (Q4/C). `recordSessionUsage` grows the same folds, so the run record's `cost` and the
   appended usage agree by construction.
4. **Foreground path** — the five `runSubagent` call sites pass groups built from `result.messages`
   to the same `persistRunRecord`. No signature change to `runSubagent`.
5. **Exactly-once** — the append rides on the same branch that writes the payload: the fresh terminal
   write and the deadline **amendment**, never the deadline **snapshot**. `entryWritten`/`snapshot`
   are the guarantee; the snapshot's usage is a still-running agent's (zero/partial) and must not be
   recorded as a measurement. The snapshot latch is **consumed** by the amendment (r2): one snapshot
   means one amendment, so a later terminal call cannot append the same money twice.
6. **Host compatibility** — `typeof pi.appendUsage === "function"`: when absent, log **once** per
   session ("footer subagent usage unavailable: host pi lacks appendUsage") and continue; never
   throw from the settle path. `peerDependencies` for all four `@earendil-works/*` move from `"*"`
   to `">=1.8.0"`.

## Residuals, named

- **Foreground children's own subagents remain invisible.** A foreground parent sees only
  `message_update`/`message_end`/`tool_result_end` from the child's stream — not its session file,
  not its compaction events. Only the background path can fold nested spend. This is structural, not
  a gap we chose to skip.
- **Compaction and `toolResult` usage are attributed to the run's model.** A `compaction` entry
  carries `usage` but no provider/model pair, and a `toolResult` message carries `usage` but no
  model; the groups attribute both to the model of the run's last message (then the run record's
  folded model string, then `unknown`). The host puts both in one `Tools/summaries` bucket; we name a
  model because a footer entry must. Stated here so the number is explainable.
- **A run that is snapshotted and never settles contributes nothing.** We never learned its usage;
  the footer says `$0.00` for it while our gate keeps the partial cost from the snapshot. Accepted:
  inventing a number for a run we could not measure is worse.
- **Usage entries are never pruned** (Q7), so a pruned run's money stays in the footer — with its
  run id in `note`, the only remaining pointer.
- **A timed-out-then-retried foreground run appends only the retry's spend** (r2). `result =
  await runSubagent(...)` REPLACES the first attempt's result, so the timed-out attempt's usage is
  not in `result.messages`; the retry's groups are what the one terminal record carries and the one
  settlement appends. The run record already lost that spend before #648, so this is a pre-existing
  gap in what the record sees, not a new one the footer introduced — the footer counts exactly the
  money the record claims. Said out loud so the number is explainable and the issue premise is not
  overstated.
- **A foreground run's RECORD can under-count a child's `toolResult` usage.** The run record's cost
  comes from `accumulateUsage` over the child's `message_end` events, which counts assistant turns
  only; the appended footer groups now also fold `toolResult` usage (r2). Where a child's tool
  reports its own spend, the footer is the more complete number and the record is the conservative
  one. Not changed here: the record's cost feeds the cost gate and every retry/threshold decision,
  and re-basing it is a separate concern from making the footer honest. Named so the two surfaces
  disagreeing is expected, not a mystery.

## Acceptance

- **Pins (the falsifiers, stated before the code):**
  1. The deadline **snapshot** writes a run record and **no** usage entry; the amendment writes
     exactly one per model group.
  2. Every settle site reaches the append: foreground single, background, and the same-id timeout
     re-entry — asserted through `persistRunRecord`, not by counting call sites.
  3. A `turns: 0` run writes no usage entry.
  4. A child session carrying a `usage` entry **and** a `compaction` entry folds both into the
     parent's recorded cost (Q4/C) — the pin that makes "equals the child's own footer" true.
  5. `history`/`state` entry scanners ignore `type: "usage"` (unchanged behaviour, pinned so it
     stays a fact).
  6. A host without `appendUsage` logs once, throws nothing, and still writes the run record.
  7. (r2) Deadline snapshot → the amending settle → a **second** terminal call (the catch-all after
     a settle-handler step threw): two records and one usage entry per model group. The falsifier
     for a latch that survives its own amendment.
  8. (r2) A four-source corpus matches the **installed** host totals function step by step —
     `0.03 → 0.04 → 0.045 → 0.08`, host and ours equal at every step — including `toolResult`
     usage, and the run record counts that money while `turns` stays assistant-only.
- `npx tsc --noEmit`; full suite; `check-imports.mjs`; `check-test-budget.mjs --flow --base dev`.
- **Live probe:** on a real session, the footer total moves by the subagent spend (the number in the
  PR body, captured before and after).

## Out of scope

Any UI work (pi's footer, `/session` and HTML export read the entry themselves); replacing our
dashboard's own cost surfaces; and back-filling usage for runs that already settled (the entries
start from the first run after the bump, which the spec states rather than pretends otherwise).

## Revision after the C2 review (r2)

Four findings, all applied; nothing else reopened.

1. **MAJOR — the amendment latch was one-way.** `snapshot` was never cleared, so a terminal call
   arriving AFTER the amendment (the catch-all, after a settle-handler step threw — an unwritable
   transcript path is the reproduction: the reviewer used EACCES on a read-only file, the pin uses a
   directory in the file's place, EISDIR, so it holds for a root user too) amended the same snapshot
   again. Pre-#648 that duplicated a
   record; with the spend riding on the write it duplicated **money** — the run's cost counted twice
   in the footer. Fix: the latch is consumed by the write that uses it (`snapshot = undefined` after
   the append resolves, so a throwing write stays retryable). Pin 7.
2. **MINOR — the host sums FOUR sources, not three.** `getSessionStats` also adds
   `role === "toolResult"` usage, and `getUsageCostBreakdown` files it in the same `Tools/summaries`
   bucket as compaction. Both builders now fold it, attributed like compaction (last assistant
   message's provider/model, then the run record's folded model string, then `unknown`). Cost/token
   totals include it; `turns`/`contextTokens` stay assistant-only. Pins 8 and the toolResult fold
   cases.
3. **NIT — the note is a display pointer, not a `retryRunId` value.** See the correction below; the
   note FORMAT is unchanged (Q8), only the claim about what the 8 characters buy.
4. **Residual — a timed-out-then-retried foreground run appends only the retry's spend.** Behaviour
   unchanged; stated under "Residuals, named" so the number is explainable.

### Correction to the brief

The Q8 rationale in `briefs/subagent-usage-footer.md` says the 8-character id is "the same key
`retryRunId` accepts". That is **wrong**. Retry resolution is an exact full-id match
(`findSpawnRunById` → `r.id === id`; `resolveTerminalRunEntry` likewise) and no prefix match exists
in the retryRunId path. The 8-character form is a display pointer — what the retry surface already
renders beside the full id (`src/tui-format.ts`) — so the note survives pruning and stays
human-actionable, but a caller must paste the full id. (It IS accepted by the `agent_id` tools:
`resolveAgentId` resolves a unique 8-hex prefix for `stop_subagent`/`get_subagent_result` — a
different surface, which is why the claim must name the retry path rather than "anywhere in src/".)
Q8's decision (the note format) is unaffected; only the stated reason was overstated.

### Found during r2, not named by the review

- **A foreground run's record can under-count a child's `toolResult` usage** (last residual above):
  `accumulateUsage` folds assistant turns only, while the footer groups now include toolResult
  spend. Left as-is and stated, because the record's cost drives the cost gate and every
  retry/threshold decision.
- **`completeTranscript` is not actually throw-free** despite its comment: it only guards on
  `existsSync`, then forwards to `appendEntry`, whose `appendFileSync` raises (EACCES on a read-only
  transcript, EISDIR on a directory in its place). That is what made
  the r2 reproduction reachable through the catch-all. Out of scope here (it belongs with the
  transcript surface, not the usage footer) and flagged, not fixed.
