# #562 — critique amendment r4

Original spec and r1–r3 remain unchanged. After four critiques, the maintainer directed a maximum
of three critique rounds going forward. The conductor records the two remaining findings below as
resolved by direct evidence and the corrected fixture requirement, under the maintainer's explicit
cycle delegation. No fifth plan critique will be dispatched. This is not a claim that the maintainer
personally reviewed this amendment, or that critique-r4 returned ready.

## 1. Named, reached test-suite mutant

In a disposable copy of the candidate head, target `checkGrammar`'s `accepted` branch in
`scripts/friction-disposition.mjs`: change its unique `if (!docCache.get(key))` condition to
`if (false && !docCache.get(key))`, disabling the `bad-accepted` finding while leaving parsing and
other checks intact. The named killer is the existing test in
`scripts/__tests__/friction-disposition.test.ts`, case 7, “refuses a missing path and a missing
heading, and accepts a heading with :: and backticks.”

Before any implementation, the conductor measured this control on an archived copy of `cfa6fe5`:
`node scripts/require-executed.mjs -- scripts/__tests__/friction-disposition.test.ts -t 'refuses a missing path and a missing heading'`
passed **1/1** unmutated. With the specified one-condition mutant the same selection exited **1**
with **1 executed / 1 failed**; direct verbose Vitest named that test and reported
`expected [] to deeply equal [ 'bad-accepted' ]` at the missing-path assertion. This establishes
reachability at `cfa6fe5` only, not at the eventual implementation head. Re-run both baseline and
mutant at the final candidate head in an isolated copy and report those actual results. A test run
that fails for another reason, executes zero tests, or stays green does not kill this mutant.

The r3 three individual bad-receipt CLI controls remain separate and must still identify the added
finding rather than merely observe the legacy ledger's existing nonzero status.

## 2. Missing-provenance fixture

For the r2 missing-row audit control, populate the scratch ledger with at least one unrelated,
syntactically valid provenance row. A header-only ledger is a structural error (exit 2), not the
required missing-matching-row finding (exit 1). The matching-row restoration must still pass.

## 3. Confidence example scope

The `0.70` row in r3 is a deliberately hand-crafted, noncanonical boundary fixture, **not** a claim
that the current Jev formatter emits a trailing zero or that its precision fix regressed. The
formatter rounds to at most two decimal places and strips trailing zeroes (`0.70` emits `0.7`);
PR #371 introduced the formatter and #596 consolidated it. The unit documents the existing
parse-and-render audit versus exact-match distinction and does not change Jev precision.

## Gate

The conductor checked the two r4 findings: §1 names and measures the previously unstated test-suite
mutant; §2 fixes the missing-row fixture's structural prerequisite, independently observed in
critique-r4. Under the maintainer's explicit critique cap, do not dispatch a fifth plan critique.
The prior `needs-work` verdict remains recorded unchanged; the independent implementation reviewer
must review these resolutions and re-run their controls at the candidate head. Any unresolved
blocker or unavailable required input still blocks merge, and the normal review and merge gates apply.
