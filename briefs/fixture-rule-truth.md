# Brief — the fixture rule that is not true (`fs-mock.ts`'s registry), and the guard that keeps it true

Slug: `fixture-rule-truth` · grilled 2026-12-05, one question at a time, four decisions.
Origin: `.development/FRICTION_LOG.md` row 244 (`test-flake-diagnosis`) — the residual of #644 / PR #645.
Ship shape: **one unit**, one PR (PR-only trace, no issue), test files + one comment, two commits.

## Want

> "Re-examine friction-log row 244 (`test-flake-diagnosis`, `recovery.test.ts` "#299 review A1 … reused pid"),
> codegraph-first, then grill the maintainer on the design decisions the facts raise, then produce a fix plan
> (signed brief + spec with a `## Recon` section) for approval before any dispatch."
> — the maintainer's direction, relayed in this session's handover.

The four design questions were then answered by the maintainer as the letter `B`, in order: unit scope
(test-truth only), exemption handling (make the two incidental sites deterministic, keep the three
principled ones), mechanism (a guard over the fixture's existing read log), and public trace (PR only).

The point of the unit: the #644 fix is complete, but the same PR wrote a rule into
`src/__tests__/fixtures/fs-mock.ts` whose own registry is **factually wrong**, so the next
`/proc`-test author reads a false statement and the next flake re-opens row 244 in a new shape.

## Facts

Sources: `codegraph` = `codegraph_explore` answers 2026-12-05 at `dev @ 98dbe59` (bounded: 6 calls,
`maxFiles` ≤ 2, symbols named); `probe` = the `probe-244-recon-r2` read-only subagent, run at
`xhigh`, every claim carrying `file:line` (its report is in `.pi/output/agent-0c85a99a-*.jsonl`);
`gh` = the CLI.

| # | Fact | Source |
|---|---|---|
| F1 | `VANISHED_READ_CODES = {ENOENT, ESRCH}` (`src/proc.ts:100`) behind `statFieldsVanished` (`:108`), honoured by **both** `groupHasMembers` (`:283`) and `pidGone` (`:390`). #644's shipped half is fixed in the tree, not just in the PR body. | codegraph |
| F2 | `src/proc.ts` is the **only** `/proc` reader in `src/` (`PROC_ROOT` `:33`; reads `:124` stat, `:315` environ, `:405` readdir). Every other `/proc` mention in `kill-escalation.ts`, `runner.ts`, `sanitize.ts`, `types.ts`, `recovery-engine.ts`, `recovery.ts`, `boot-recovery.ts` is a comment or type doc. No second ENOENT-only reader exists. | probe Q3 |
| F3 | The reused-pid test (`src/__tests__/recovery.test.ts:1371-1410`) is deterministic in its subject: `groupHasMembers: () => false` at `:1397`; its fixture claim runs through the bounded `expectEmptyGroup` (`:1389` → `:903-913`). The #643 phantom-survivor path is gone. | probe Q1; codegraph `:903` |
| F4 | Residual failure for that test: a **persistent** ambiguous scan (EACCES/EIO/parse anomaly/listing failure → `undefined`) reds it at `:912`; a transient one is absorbed by the 20 ms retry. | probe Q1; `src/proc.ts:266-292` |
| F5 | The fixture header's rule is **narrower** than the #644 spec claims. Header (`fs-mock.ts:23-36`): "a test that decides a KILL-PATH outcome from a LIVE `/proc` scan must not depend on a **single sample**", with reader probes allowed. Spec (`issue-644-vanished-errno-spec-2026-12-05.md:40-42`): "a test may not assert that a live `/proc` inspection completed". | codegraph `fs-mock.ts`; the spec file |
| F6 | The header's registry says *"three tests keep a single live sample AND assert a kill-path outcome"*. **Five do.** Unregistered: `recovery.test.ts:1026` (`"B4: reaps a 300ms-timeout child without the old fixed 5s wait"`, asserts `elapsed < 3000` at `:1039`) and `:2131` (`"cooperative timeout path: completes early with NO SIGKILL sent"`, asserts `elapsed < 2000` at `:2151`). The three named ones assert at `:1881`, `:1906`, `:1988`. | probe Q6; grep over `it("` titles + `toBeLessThan(` |
| F7 | The two unregistered sites depend on a live scan because `childTarget`'s default `verifyDeath` is `childExited(proc) && groupHasMembers(pid) === false` (`runner.ts:205-207`), and the escalation loop reads UNKNOWN as *not dead* and polls to the deadline. | codegraph `runner.ts` |
| F8 | The fixture seam already logs every `readFileSync` path (`fs-mock.ts:113`, `readPaths`), append-only until `resetFsMock`. A guard needs no new tooling. | codegraph `fs-mock.ts` |
| F9 | Exactly three `groupHasMembers(` call sites exist in `recovery.test.ts` — `:907` (inside `expectEmptyGroup`), `:1578` (mock-forced), `:1696` (live, the reader probe `withMembershipCase` keeps). `proc.test.ts`'s 26 sites are all mock-driven. | grep (text pattern), cross-checked against probe Q2 |
| F10 | `kill-escalation.ts:54` still describes `pidGone` as "`kill(pid,0)` sample + `/proc/<pid>/stat` ENOENT" — one code — while `:261` in the same file says #644 added the second. | probe drift list |
| F11 | No recurrence: 12 consecutive green CI runs since `3ec848b`; four historical occurrences of the `reused pid` failure (2026-10-25, 11-08, 11-14, 12-05); `.development/AUDIT.md:630` records an earlier "flake" that was itself a producer defect. | `gh run list`; `.development/AUDIT.md:630` |

Not established, and not relied on: the probe's claim that `readProcessGroup` (`proc.ts:163`) has no
production consumer — it was not independently verified; it is out of scope here either way.

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| Unit scope (Q1) | **Test-truth only** (F5, F6). F9/F10-class findings (silent narrowing in `findByMarker`, the misleading refusal at `session-manager.ts:1707`, no CHANGELOG entry for #644) are recorded and parked for their own unit. | The shipped defect is closed; what remains here is a false statement in the file the next `/proc`-test author reads. The parked items change operator-facing behaviour and deserve their own design and review, not a ride-along. |
| The two unregistered sites (Q2) | **Make them deterministic; keep the three registered ones.** A site whose proof fails falls back to registered-and-labelled, never silently registered. | The two are *incidental* scan dependencies — their subject is the early-exit timing, and the header's own sanctioned route ("force the state THROUGH this mock") makes them deterministic. The three are *principled*: their subject IS a real group emptying, and forcing would make them pass without exercising the cleanup. |
| What keeps the registry true (Q3) | **A guard in `recovery.test.ts` over `fsMockControl.readPaths`**: a real `/proc/<digits>/stat` read must be declared by that test via an explicit `declareLiveScan(...)` call. The guard **is** the registry. | The log already exists (F8); the scope is one file; it fails **forward** (a new live-scan test trips immediately) instead of backward (a reader notices the list is short). A repo-wide AST script would not have caught F6, which was a count in prose. Degradation if the coupling turns ugly: state the rule, name no tests. |
| Public trace (Q4) | **PR only**, no issue. | The public defect already has its number (#644/#645); this residual is repo-internal, and the dispositions ledger accepts `fixed <sha>` as evidence. |
| Guard keying (recorded, not asked) | An explicit in-test `declareLiveScan(kind, reason)` call, **not** a list of test titles. | A rename cannot silently shrink the list; the reason is readable at the site the rule binds. |
| CHANGELOG (F11c) | **Out of this unit.** | `CHANGELOG.md` is written at release, and this unit is not a release. |
| Spec reconciliation (F5) | An **amendment note** appended to the #644 spec, not a rewrite. | It is a merged historical artifact, and #644 set the precedent (`Spec correction 2026-12-05`). |
| F10 (stale `kill-escalation.ts:54`) | **In scope, comment-only.** | Same false claim, one file over, zero behaviour. |
| Cycle | Join the open `proof-and-resume` cycle; row 244's disposition is assigned at close. | The label is wayfinding, not a contract (the #644 precedent, Q5 there). |
| The drain mechanism (Q7, decided after review) | **A guarded test-only seam** — track in-flight
`void escalateKill` promises in `src/runner.ts` and expose `__awaitEscalationsForTest()`, following the existing
`isTestEnvironment()` pattern (`__setEscalationTimingForTest`, `__registerActiveChildForTest`). The whole-file
`afterEach` awaits it before `throwIfViolation()` and `resetFsMock()`, and `cooperative timeout path` awaits it
before computing `elapsed`. | Root cause (maintainer's review, conductor-reproduced): the `#546` live sweep is
not a leftover owner record — it is the `void escalateKill` of `cooperative timeout path` (and `timeout path`)
waking after `resetFsMock()`. A sleep-based drain (option A) is the same class of timing guess this unit removes;
fixing one test (option C) relocates the leak. Measured: declaration removed alone → `225 executed / 1 failed`;
declaration removed + an 80 ms drain → `225 executed / 225 passed`, 2/2. |

## Acceptance (what the implementation must satisfy)

- **The guard bites:** deleting one `declareLiveScan(...)` from a test that reads a live
  `/proc/<pid>/stat` fails the suite, and the failure names the offending path(s).
- **The guard does not cry wolf:** the full suite is green with every declaration in place, and a
  mock-forced test (e.g. `proc.test.ts`, `:1578`) needs no declaration.
- **The two conversions did not hollow their tests:** for each converted site, breaking the
  early-exit path under test must still redden its elapsed bound (measured, not asserted).
- **The header is true as written:** every live-scan exemption it describes exists, and the rule it
  states is the rule the guard enforces. It states the **mechanism**, not a count that ages.
- **Docs agree:** the #644 spec carries an amendment note naming the narrower rule; `kill-escalation.ts:54`
  names both vanished codes.
- **Diff shape:** test files + `fs-mock.ts` header + comments in `src/kill-escalation.ts` + one **test-only,
  `isTestEnvironment()`-guarded export** in `src/runner.ts` (decision Q7) + the spec amendment. No production
  behaviour change, no new production surface, no new script.
- **The `#546` blind spot is gone**, not justified: no describe-wide declaration remains, and the guard binds on all
  of that describe's tests. The whole-file `afterEach` drains in-flight escalations before the guard runs, so a
  cross-test leak is structurally impossible rather than masked.

confirmed: 2026-12-05 by Azmeen
