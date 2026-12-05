# Spec — #644: a vanished `/proc` read is `ESRCH`, not only `ENOENT`

Issue: #644 · brief: `briefs/proc-vanished-errno.md` · worktree: `fix/644-vanished-errno` (this file
is committed on that branch, not on `dev`) · approved by the conductor under the maintainer's
2026-12-05 decisions.

## Why there is no plan critique (recorded exception, decision Q1)

The design search is already paid. The mechanism is measured — held-fd control **400/400 `ESRCH`**;
a real scan under foreign churn shows **48 `ESRCH` vs 25,462 `ENOENT` in 10,291 scans (1,718,042
reads)** — the falsifier is proven **red** on the unfixed tree (forced `ESRCH` ⇒ `groupHasMembers ===
undefined`, `reapPids === [leader]`, zero signals) and **green** with the candidate patch (probe,
`proc`, `recovery`, `kill-escalation`, full suite). The mutants are named below. What remains is a
one-line policy shared by two readers, so the independent review + gate (a)–(g) are kept and the
critique round is skipped. This is the exception, not the habit.

## Design — one policy, two readers

1. **`src/proc.ts`**, next to the `StatFieldsRead` type: a **private**
   `VANISHED_READ_CODES: ReadonlySet<string> = new Set(["ENOENT", "ESRCH"])`, documented with the
   measured rationale: both PROVE the task was released — `ENOENT` = gone at open, `ESRCH` = opened,
   task released before the read. A vanished read is a *completed observation of absence*, not a
   partial read.
2. **`groupHasMembers`**: `if (read.code !== undefined && VANISHED_READ_CODES.has(read.code)) continue;`
   — a gone task is not a member, and the scan stays **complete**. Every other failure (`EACCES`,
   `EIO`, a parse anomaly) keeps `return undefined`.
3. **`pidGone`**: `if (!read.ok) return read.code !== undefined && VANISHED_READ_CODES.has(read.code);`
   — vanished ⇒ GONE; ambiguous ⇒ not-gone (unchanged).
4. **Doc truth (comments only, no behaviour):**
   - `StatFieldsRead`'s doc: the code is `ENOENT` **or** `ESRCH`, with the two meanings.
   - `GroupMembership`'s doc: a member that genuinely vanished (ENOENT, or ESRCH when it was reaped
     between the listing and the read) is skipped.
   - `pidGone`'s doc: the #299 re-review A.1 paragraph names `ESRCH` as the same absence-of-process
     evidence. The `hidepid=2` boundary paragraph stays: a hidden pid is `ENOENT` and is
     indistinguishable from a reaped one — already documented.
   - `src/kill-escalation.ts`, `refusedForceKillGroup`: a residual paragraph — the survivor report
     conflates "the group has live members we could not signal" with "the group's state could not be
     established"; both print one bare pid. That is deliberate (#644 decision Q3): no consumer
     branches on the distinction and the operator's action is the same.
   - `src/__tests__/fixtures/fs-mock.ts` header: the test rule — **a test may not assert that a live
     `/proc` inspection completed**; stub the reader (`deps.groupHasMembers`) or bound a retry; forcing
     the state **through this mock** is the intended alternative (that is why the mock exists).
5. No new export, no signature change, no reporting/outcome-shape change.

**Spec correction 2026-12-05 (#244, appended — existing text above is unchanged).** The rule that
shipped in `src/__tests__/fixtures/fs-mock.ts` is **narrower** than item 4's wording: it is not the
blanket "a test may not assert that a live `/proc` inspection completed". The shipped rule is the
kill-path rule — **a test whose outcome depends on a live inspection must DECLARE that sample**, with
`declareLiveScan(kind, reason)` (`kind: "reader-probe" | "kill-path"`), and a suite-level `afterEach`
fails any test that read a real `/proc/<pid>/stat` without declaring it. A reader probe that asserts a
read's VALUE may keep one live sample, and forcing the state through the test mock (`dirEntries` /
`statErrors` / `statContents`) is the sanctioned alternative to stubbing or bounding a retry.

The correction is deliberate, and it is also the fix for a defect in item 4's other half: that header
carried a *count* ("three tests keep a single live sample AND assert a kill-path outcome") and a title
list, and the count was wrong — five tests did, two of them unregistered. A count in prose is what
rotted, so the header now states the mechanism and no enumeration; the declarations at the sites are
the registry, and they cannot drift silently because the guard fails forward. This spec is a merged
historical artifact: appended, never rewritten (the #644 precedent).

## Tests (exact)

`src/__tests__/proc.test.ts` — append to the existing tri-state describe (the `errno()` and
`statLine()` helpers exist):

- `groupHasMembers` keeps scanning past an `ESRCH` read: `dirEntries = [MEMBER, THREAD]`,
  `statErrors` ESRCH on `/proc/<MEMBER>/stat`, `statContents` on THREAD with `pgrp = PGID` ⇒ **`true`**.
- a lone `ESRCH` entry ⇒ **`false`** (positively empty — the point of the fix).
- the existing `EACCES ⇒ undefined` case must stay green (ambiguous is not gone).
- new `describe("pidGone (#299 A.1 reaped-pid classification)")`:
  - `ESRCH` on `/proc/<process.pid>/stat` ⇒ **`true`** (reaped between `kill -0` and the read);
  - `EACCES` ⇒ **`false`** (conservative, unchanged);
  - `statContents` with a `Z` state ⇒ **`true`**;
  - `statContents` garbage ⇒ **`false`** (a parse anomaly is not absence-of-process evidence).

`src/__tests__/recovery.test.ts`:

- **(a) reused-pid test** (`#299 review A1 … reused pid`): add a bounded-retry fixture assertion

  ```ts
  /** A live /proc scan cannot be guaranteed to complete on a busy host: retry until it observes a
   *  COMPLETE scan (`false`), fail loudly on a live member (`true`), fail after the bound. */
  async function expectEmptyGroup(pgid: number, timeoutMs = 5000): Promise<void> { … }
  ```

  use it for the fixture claim, then pass `groupHasMembers: () => false` in `recordingDeps({ … })` so
  the test's subject (the guard) is deterministic. The stub is faithful *because* the assertion just
  observed the group empty.
- **(b) new deterministic pin**: `it("an ESRCH member read does not turn a foreign leader into a
  survivor")` — real detached, marker-free leader; `dirEntries = [String(leader), String(GHOST),
  "self"]`, `statErrors` ESRCH on `/proc/<GHOST>/stat`; `reapPids([leader], recordingDeps({ graceMs:
  60, pollMs: 20 }), () => marker)`; expect `killCalls === []`, `groupCalls === []`,
  `survivors === []`. This is the regression test for the CI failure.
- **(c) `T1` parametrised** over `{ENOENT, ESRCH}`: same fixture and assertions; the ESRCH arm
  installs the `statErrors` fault on the reaped leader's stat path after the leader has exited and
  clears it in a `finally`. Both arms must prove the consequence: group `SIGTERM` **and**
  `SIGKILL` dispatched, no direct signals, the stubborn member dead, `survivors === []`.
- The four `T-new*` fixtures stay **untouched** — they pin the fail-safe this fix must not weaken.

## Mutants (measure each; record the reds in the report)

| Mutant | Change | Must go red |
|---|---|---|
| M1 | `VANISHED_READ_CODES` → `{"ENOENT"}` | the two new `groupHasMembers` pins **and** recovery test (b) |
| M2 | revert `pidGone` to `read.code === "ENOENT"` only | its new unit test **and (c)'s ESRCH arm** — any arm that exercises `ESRCH` through `pidGone` is a `pidGone` tripwire. **`T1`'s `ENOENT` arm stays GREEN**: that is the recorded proof the pre-existing `ENOENT`-only fixture was never M2's tripwire, so the new unit test is. (Spec correction 2026-12-05: the first draft said "(c)'s ESRCH arm must stay GREEN", which contradicts (c)'s own requirement that both arms prove the consequence — measured by the implementer, corrected here.) |
| M3 | make an ambiguous inspection read as empty (`return false` instead of `undefined`) | the four `T-new*` fixtures |

## Acceptance commands (run all; report the counts)

```
npx tsc --noEmit
node scripts/check-imports.mjs
npx vitest run src/__tests__/proc.test.ts src/__tests__/recovery.test.ts
npx vitest run
```

`check-test-budget.mjs --flow` is the conductor's merge-gate step, not yours.

## Out of scope (do not do)

- No reporting change: no new log field, no `survived` shape change (decision Q3 = A).
- No sweep of the already-deterministic fixtures, no mechanised guard (Q4 = C).
- **Do not** reorder `verifyDeath` to "ownership before group emptiness". After a leader's pid is
  reused our orphans keep the old pgid, so a pgid number can still name our tree; the four `T-new*`
  fixtures pin that fail-safe.
- No new export from `src/proc.ts`.

## Constraints

- Work **only** in this worktree (`fix/644-vanished-errno`); never the cockpit checkout.
- Commit atomically: the `src/proc.ts` policy + its doc comments, then the tests + the fixture-header
  rule. Keep the diff surgical; flag (do not fix) out-of-scope SOLID/DRY violations.
- Report: files changed, exactly which tests ran with counts, the three mutants' measured results,
  and anything the spec left ambiguous.
