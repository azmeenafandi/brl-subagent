# #562 — critique amendment r2

The original spec and r1 remain unchanged. This amendment addresses the four `critique-562-r2`
major findings without changing the unit's scope. Acting under the maintainer's verified
2026-11-30 13:57 delegation to consider and approve subsequent changes on their behalf, the
conductor approves this amendment **for independent re-critique**; it is not a claim that the
maintainer personally reviewed these bytes, and implementation remains blocked on the critique.

## 1. Real provenance-audit negative control

Run `jev-check.mjs --log <fixture> --require-provenance` from a disposable cwd whose `.pi/jev-lines.log`
is the scratch ledger; `--log` does not accept a `--provenance` option. The event timestamp must be
after both the dispatch audit cutoff and provenance cutoff. With a syntactically valid canonical
dispatch and **no corresponding row**, assert exit **1** and a missing-provenance diagnostic; add
the matching row and assert exit **0**. This is the negative control for a disabled provenance
check, independent of the malformed-line control. With that row present, assert canonical and
trailing-parenthetical dispatches both exit 0, and malformed confidence exits 1. Name the actual
fixture, dates, command and statuses; no live provenance ledger is altered. A provenance check
that passes the missing-row fixture is a failure, not an accepted receipt.

## 2. Exact-match exit taxonomy

For `--match-row` against the scratch ledger, assert **0** for an exact match, **1** for an ordinary
non-match (including an appended parenthetical), and **2** for a missing or structurally malformed
ledger. Assert diagnostic/target as well as status, so a fixture error returning 2 cannot count as
a successful negative control. An always-match mutant must change the expected 1 to 0 and be killed.

## 3. Reconcile the old advisory as well as the new note

Correct the existing contradictory dispatch-audit statement in the Jev advisory's existing ledger
discussion: the audit matches the canonical substring it parses, not every character of the whole
dispatch line. The exact `--match-row` comparison remains distinct. The note-content test from r1
must assert that the corrected passage and new guidance agree, and must fail if the old false claim
is restored, in addition to the independent hollow-note mutations.

## 4. Closure timing

Clarify the original phrase “PR includes a closure receipt”: **before merge**, the PR links #562 and
presents the verified evidence supporting closure, without claiming that the issue is already closed.
**After merge**, the conductor performs and verifies the issue-close step from r1 and retains the
actual close/comment/state receipt in the handoff or a PR update. Neither a default-branch keyword
nor a pre-merge promise substitutes for the post-merge receipt.

## Next gate

An independent critic must assess the original, r1 and r2 together. A `needs-work` verdict or
cannot-check still blocks implementation; the full normal review, merge, issue-closure and release
boundaries remain unchanged.
