# Spec — friction row 244 residual: make `fs-mock.ts`'s test rule true, and keep it true

Origin: `.development/FRICTION_LOG.md` row 244 (`test-flake-diagnosis`) — the residual of #644 / PR #645
`3ec848b`. Brief: `briefs/fixture-rule-truth.md` (four grilled decisions, all `B`).
Worktree: `fix/244-test-rule` (`../brl-subagent-wt-244`). This file is committed on that branch, not on `dev`.

Risk class: **C2** (tests + comments; no production behaviour). The dispatch line is minted by the
classifier at dispatch time — the #644 spec's "skip the plan critique" exception does **not** transfer
automatically to this unit.

## Recon

Rule 13 artifact, conductor-side, `dev @ 98dbe59` (the index was stale at `ad6fdb5`; `recon.sh`
refreshed it before answering — the refresh is part of the receipt):

```
## Recon (Rule 13 — codegraph @ 98dbe59)
- target: `src/__tests__/fixtures/fs-mock.ts` (file: src/__tests__/recovery.test.ts)
- impact(fs-mock.ts, depth 2):
  - 4 affected symbols across 4 files
  - files: src/__tests__/fixtures/fs-mock.ts, src/__tests__/engineering-bar.test.ts,
    src/__tests__/proc.test.ts, src/__tests__/recovery.test.ts
- affected(src/__tests__/recovery.test.ts):
  - 1 test file(s)
  - src/__tests__/recovery.test.ts
- grep delta: 10 raw hits for `fs-mock` (incl. comments/strings)

## Recon (Rule 13 — codegraph @ 98dbe59)
- target: `fsMockControl`
- callers(fsMockControl): 5
  - src/__tests__/engineering-bar.test.ts:1, src/__tests__/proc.test.ts:1,
    src/__tests__/recovery.test.ts:1
  - src/__tests__/fixtures/fs-mock.ts:74 (resetFsMock), :103 (buildFsMock)
- impact(fsMockControl, depth 2): 6 affected symbols across 4 files (same four)
- grep delta: 80 raw hits for `fsMockControl` (incl. comments/strings)
```

**What grep added that the graph could not** (text-pattern case, Rule 13's allowed one — a call counts):

- exactly **three** `groupHasMembers(` sites exist in `recovery.test.ts` — `:907` (inside
  `expectEmptyGroup`), `:1578` (mock-forced), `:1696` (live). The graph gives callers of the symbol, not
  the count per file, and the count is the claim the guard must keep true.
- **five** `elapsed` bounds in the file (`:1039`, `:1881`, `:1906`, `:1988`, `:2151`) against a header
  that says three. Titles: `B4: reaps a 300ms-timeout child…` (`:1026`), `a same-group member completes
  its SIGTERM cleanup…` (`:1848`), `group-empty fast path exits early…` (`:1890`), `returns as soon as
  instant-dying targets are dead…` (`:1968`), `cooperative timeout path: completes early with NO SIGKILL
  sent` (`:2131`).

**No graph gap found.** The two `## Recon` blocks and the grep deltas agree: one fixture file, four
consumers, one test file whose live-scan sites are countable.

## Design

### 1. The guard — the rule enforced, not described

`src/__tests__/recovery.test.ts` installs `buildFsMock` for the whole file, so **every**
`readFileSync` the suite performs is already logged in `fsMockControl.readPaths`
(`src/__tests__/fixtures/fs-mock.ts:113`). The guard reads that log:

- A test that reads a real `/proc/<digits>/stat` declares it: `declareLiveScan(kind, reason)` with
  `kind: "reader-probe" | "kill-path"` and a one-line `reason`. The declaration is the registry entry.
- An `afterEach` (integrated into the **existing** hook at `recovery.test.ts:~171`, not a second
  competing one) throws when `readPaths` contains `/proc/<digits>/stat` and the test declared nothing.
  The message names the paths and the rule.
- `resetFsMock()` and the declaration reset happen in the same hook, so a declaration cannot leak into
  the next test. A declaration that is never used is not an error (a site may be guarded by
  `if (!isProcAvailable()) return;`).
- Scope is **`stat` reads only**. `/proc/<pid>/environ` reads (`findByMarker`, ~14 sites) are out of
  scope by decision: the rule is about the group-empty decision, and `pidHasMarker`'s swallow-all is a
  separate, parked finding.

Sketch (mechanics may change; semantics may not):

```ts
type LiveScanKind = "reader-probe" | "kill-path";
let liveScan: { kind: LiveScanKind; reason: string } | undefined;

/** Declare that THIS test reads a real /proc/<pid>/stat ... */
function declareLiveScan(kind: LiveScanKind, reason: string): void {
	if (liveScan) throw new Error(`declareLiveScan twice: "${liveScan.reason}" then "${reason}"`);
	liveScan = { kind, reason };
}

// in the existing afterEach:
const liveStatReads = fsMockControl.readPaths.filter((p) => /^\/proc\/\d+\/stat$/.test(p));
const declared = liveScan;
liveScan = undefined;
resetFsMock();
if (liveStatReads.length > 0 && !declared) {
	throw new Error(
		`live /proc/<pid>/stat read without declareLiveScan(...): ${liveStatReads.join(", ")}\n` +
			`rule: src/__tests__/fixtures/fs-mock.ts header — stub the reader, bound the retry, or force through the mock`,
	);
}
```

Every existing live-`stat` test gets a declaration at its call site, e.g. `:441` (`readStartToken(process.pid)`),
`:521`, `:907`/`:1389` (the bounded `expectEmptyGroup` path), `:1516`, `:1696`, and the raw
`readProcessGroup` clone's sites (`:1198`, `:1233`, `:1261`, `:1488`, `:1695`, `:1867`, `:1932`) **if** the
clone's `readFileSync` goes through the mock (it imports `node:fs`, which is mocked here — verify, do not
assume). The implementer reports the resulting count; if it exceeds ~15, **report and propose a narrower
predicate rather than weakening the one above**, and say which sites were proposed for exemption.

### 2. The two unregistered sites — deterministic through the mock

`:1026` (assertion `:1039`) and `:2131` (assertion `:2151`) currently depend on a live scan completing
before their elapsed bound. Neither has an injection seam: `reapActiveChildren` builds
`childTarget(entry.proc)` internally (`src/runner.ts:328`) and the abort path builds
`childTarget(proc)` (`:797`), and `childTarget`'s default `verifyDeath` is
`childExited(proc) && groupHasMembers(pid) === false` (`:205-207`). So the **only** test-only route is
the fixture's own sanctioned one: force the state through the mock.

Constraint: the forced listing must **preserve every pid the test's other assertions depend on**
(`findByMarker` uses the same `readdirSync`). Preferred shape — list the pids the test already cares
about and force each listed pid's `stat` to a well-formed `NON_MEMBER_STATES` record (a `Z` line), so
`groupHasMembers` answers `false` without touching the kernel. Fallback — `dirEntries = []` **only if**
the test asserts nothing about the marker sweep; the implementer states which was used and why.

If neither route preserves what the test proves, the site is **registered and labelled** in the header
(decision Q2's fallback) — never silently registered, and never forced into a tautology.

### 3. The header tells the truth (and states a mechanism, not a count)

Rewrite the TEST RULE / REGISTERED EXEMPTION paragraphs of
`src/__tests__/fixtures/fs-mock.ts:23-47` so that:

- the rule is the **enforced** one: a test whose outcome depends on a live `/proc/<pid>/stat` read must
  declare it, and a `kill-path` declaration must justify why forcing would destroy the assertion;
- the flat "three tests" count and the title list are **replaced by the mechanism** (the guard) — a count
  in prose is what rotted here (F6), and this repo's own invariant says a count belongs in a page;
- the two converted sites are no longer presented as exemptions at all.

### 4. Doc truth

- `src/kill-escalation.ts:54` — one sentence: `pidGone` = `kill(pid, 0)` + `/proc/<pid>/stat`'s state,
  where a vanished read is `ENOENT` **or** `ESRCH` (`:261` in the same file is already correct).
  Comment only.
- `.development/investigations/issue-644-vanished-errno-spec-2026-12-05.md` — append a
  `Spec correction 2026-12-05` paragraph to §4 recording that the shipped rule is the narrower
  kill-path rule in the fixture header, not the blanket "a test may not assert that a live inspection
  completed" the spec wrote. **Append, never rewrite** (#644 set this precedent).

## Tests (exact, each with its negative control)

| # | Test | Expectation | Negative control (must redden it) |
|---|---|---|---|
| T1 | Full `recovery.test.ts` with the guard and every declaration in place | green | M1 — one `declareLiveScan` removed from a live-`stat` test: the guard throws naming that path |
| T2 | `proc.test.ts` (mock-driven, 26 `groupHasMembers(` sites) | green, **no** declarations needed | M1b — install a real `/proc/<digits>/stat` read into a `proc.test.ts` test without declaring: the guard throws (proves the guard is not file-specific by accident, i.e. it is the fixture log that speaks) |
| T3 | `it("B4: reaps a 300ms-timeout child without the old fixed 5s wait")` (`:1026`) | green; forces the empty group through the mock; declares `kill-path` **only if** it still reads a real stat | M2 — break the escalation's early exit under test: `:1039` reds |
| T4 | `it("cooperative timeout path: completes early with NO SIGKILL sent")` (`:2131`) | green; same forcing | M3 — same break: `:2151` reds |
| T5 | The three registered live-scan tests (`:1848`, `:1890`, `:1968`) | unchanged bodies; each declares `kill-path` with its reason | (no new control — they are the exemption, and T1's mutant proves the declaration is load-bearing) |
| T6 | A reader probe that keeps one live sample (`:1696`) | unchanged; declares `reader-probe` | M1 covers it |

## Mutants (apply, measure, revert; report the executed counts)

| Mutant | Change | Must go red |
|---|---|---|
| M1 | Remove `declareLiveScan(...)` from the test that reads a live `/proc/<leader>/stat` for a `true` assertion (`:1696`'s `withMembershipCase` probe, or `:1516`) | that test, via the guard, with the path named |
| M1b | Add an undeclared real `/proc/self/stat` read to a `proc.test.ts` test | that test, via the guard |
| M2 | In `src/kill-escalation.ts`, make `escalateKill`'s poll loop unable to exit early (skip the `targets.every(verifyDeath)` break) — measured, then reverted | `:1039` (`elapsed < 3000`) — **and only** the converted assertions, so the same mutant documents that T3 did not become a tautology |
| M3 | Same mutant, second measurement | `:2151` (`elapsed < 2000`) |
| M4 (control, not a killer) | With the conversions in place, install a persistent ambiguous stat fault (`statErrors` EIO on every listed pid) for the converted tests only | they must stay green (the scan is out of the picture); a red means the conversion did not take |

Vitest exits **0** when a filtered title matches nothing — every filtered row runs through
`node scripts/require-executed.mjs -- <vitest args…>` and quotes its `N executed / N passed` line.

## Acceptance commands (run all; paste the counts)

```
npx tsc --noEmit
node scripts/check-imports.mjs
npx vitest run src/__tests__/recovery.test.ts src/__tests__/proc.test.ts
npx vitest run                       # full suite, via the worktree's node_modules symlink
node scripts/check-test-budget.mjs --report vitest-report.json   # if the suite writes one here
```

`check-test-budget.mjs --flow` is the conductor's merge-gate step, not yours.

## Out of scope (do not do)

- **F9-class (silent narrowing):** `pidHasMarker`'s catch-all `false`, `findByMarker`'s listing-failure
  `[]`, and the reason downgrade to `owner-dead` / `already-interrupted`. Parked for its own unit.
- **F10-class (false refusal):** `src/session-manager.ts:1707` holding the refusal only for
  `classifyOwner === "alive"`. Parked.
- **No CHANGELOG entry** for #644 or this unit — `CHANGELOG.md` is written at release.
- `recovery.test.ts:1055` — a fresh `findByMarker` sample used as a **signal target** with no guard
  around the sample. Flagged, not fixed: it is a different rule (target acquisition, not the scan rule).
- Do not add a production seam (no `deps` parameter on `reapActiveChildren` / `attachAbortHandler`).
- Do not touch the three registered tests' bodies, the four `T-new*` fixtures, or any production
  behaviour.
- Do not weaken the guard's predicate to make a site pass; report the site instead.

## Constraints

- Work **only** in this worktree (`fix/244-test-rule`); never the cockpit.
- Commits: (1) the guard + the two conversions + every declaration; (2) the header rewrite, the
  `kill-escalation.ts:54` sentence, the spec amendment. Commit per step; do not amend across.
- Keep the diff surgical. Flag (do not fix) anything out of scope that you notice.
- Report: files changed with line counts, the declaration count, exactly which tests ran with counts,
  the four mutants' measured results, which forcing route each conversion used, and anything this spec
  left ambiguous.

## Spec correction 2026-12-05 (appended — existing text above is unchanged)

**M3 is not a valid killer.** `it("cooperative timeout path: completes early with NO SIGKILL sent")`'s
`expect(elapsed).toBeLessThan(2000)` settles on the child's exit ~60 ms in, well before `escalateKill`'s
poll can matter: across three runs each it measured **61–62 ms** with the M2 mutant applied and **61–64 ms**
without the conversion (the reviewer's three runs: 62 / 61; the author's: 61 / 64; a recheck on the review
host, converted and unmutated: 61, 61, 61, 61) — the numbers move with host load, the conclusion does not.
A broken
early exit cannot redden that bound, so the mutant table's **M3 row is withdrawn** — the conversion at
that site is not proven by an elapsed bound and no longer claims to be. The conversion is retained
anyway, for a different reason: it removes a live read from a path that does not need one, which M4
proves (a persistent EIO stat fault on every listed pid leaves the test green — the scan is out of the
picture). Retained, but **not declared**: the test now reads no live `/proc/<pid>/stat`, so it carries no
`declareLiveScan(...)`. The general lesson the row mis-stated: an elapsed bound only reddens a mutant when
the measured interval is dominated by the path under test.

**The enforcement count is 31 tests / 27 declarations** (measured by the conductor at `63b8b04` and
recorded here), not
the ~15 the design section anticipated — the raw `readProcessGroup`/`process.pgrp` clones do read through
the mocked `node:fs`, so their sites are live-scan sites too. Per `kind`, at `63b8b04` the split was
**23 `kill-path` / 4 `reader-probe`**; the #546 describe-level declaration relabelled in this commit moves
it to **24 `kill-path` / 3 `reader-probe`**, still 27. And the guard enforces a **weaker** claim than the
rule the header states: it catches an *undeclared* live `/proc/<pid>/stat` read — it cannot tell whether
that read decided a kill-path outcome, and it says nothing about a single sample (the bounded retry at
`expectEmptyGroup` declares exactly because it is bounded, not because it is exempt). "A test that decides
a kill-path outcome from a live scan must not depend on a single sample" is therefore a **human check**,
and the place it happens is the `kind` + `reason` at the declaration site: `kill-path` requires the
reason to justify why forcing would destroy the assertion, and a `reader-probe` reason must say why no
kill decision rides on the read. The guard keeps the registry from being silently short; it cannot keep
each `reason` honest, and this spec should not be read as claiming otherwise.
