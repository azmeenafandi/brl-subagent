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
   `dist/core/usage-totals.js:47`) and sums each group's `usage`. Groups whose usage is entirely
   zero are dropped. Lives next to `accumulateUsage` so the two usage semantics stay in one file.
2. **`persistRunRecord(pi, entry, usageGroups?)`** — after the run record is appended, append one
   `pi.appendUsage({kind: "subagent", provider, model, usage, note})` per group, with
   `note = "<label|description|run> (<run id, 8>)"`. This is the **single** structural point: both
   paths already write their terminal record here, so a new mode cannot forget it, and the
   `payload`-shaped argument makes an omission a type error rather than a silent undercount.
   **Write order: record first, then usage** — a run whose record failed must not leave money
   attributed to a run nobody can see.
3. **Background path** (`finalizeRunEntry`) builds the groups from the child session's
   `usage` entries **and** `compaction`/`branch_summary` usage, in addition to its assistant
   messages — so the appended total equals what the child's own footer showed (Q4/C).
   `recordSessionUsage` grows the same two folds, so the run record's `cost` and the appended usage
   agree by construction.
4. **Foreground path** — the five `runSubagent` call sites pass groups built from `result.messages`
   to the same `persistRunRecord`. No signature change to `runSubagent`.
5. **Exactly-once** — the append rides on the same branch that writes the payload: the fresh terminal
   write and the deadline **amendment**, never the deadline **snapshot**. `entryWritten`/`snapshot`
   are the guarantee; the snapshot's usage is a still-running agent's (zero/partial) and must not be
   recorded as a measurement.
6. **Host compatibility** — `typeof pi.appendUsage === "function"`: when absent, log **once** per
   session ("footer subagent usage unavailable: host pi lacks appendUsage") and continue; never
   throw from the settle path. `peerDependencies` for all four `@earendil-works/*` move from `"*"`
   to `">=1.8.0"`.

## Residuals, named

- **Foreground children's own subagents remain invisible.** A foreground parent sees only
  `message_update`/`message_end`/`tool_result_end` from the child's stream — not its session file,
  not its compaction events. Only the background path can fold nested spend. This is structural, not
  a gap we chose to skip.
- **Compaction usage is attributed to the run's model.** A `compaction` entry carries `usage` but no
  provider/model pair; the groups attribute it to the model of the run's last message. Stated here so
  the number is explainable.
- **A run that is snapshotted and never settles contributes nothing.** We never learned its usage;
  the footer says `$0.00` for it while our gate keeps the partial cost from the snapshot. Accepted:
  inventing a number for a run we could not measure is worse.
- **Usage entries are never pruned** (Q7), so a pruned run's money stays in the footer — with its
  run id in `note`, the only remaining pointer.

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
- `npx tsc --noEmit`; full suite; `check-imports.mjs`; `check-test-budget.mjs --flow --base dev`.
- **Live probe:** on a real session, the footer total moves by the subagent spend (the number in the
  PR body, captured before and after).

## Out of scope

Any UI work (pi's footer, `/session` and HTML export read the entry themselves); replacing our
dashboard's own cost surfaces; and back-filling usage for runs that already settled (the entries
start from the first run after the bump, which the spec states rather than pretends otherwise).
