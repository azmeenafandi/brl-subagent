# #562 — critique amendment r1

Status: proposed for maintainer approval. The original approved draft at
`.development/investigations/issue-562-proof-and-resume-spec-2026-11-30.md` remains byte-for-byte unchanged;
this amendment narrows its evidence and closure steps in response to `critique-562` (needs-work).
It changes neither the issue scope nor runtime behavior.

## 1. Jev parser and exact-match boundaries

The advice and evidence must distinguish three separate questions, not conflate them:

- A parenthetical *inside* the confidence, e.g. `jev: medium (0.70 — re-run) · C2 · worktree y`, is not the numeric confidence grammar.
- `jev-check.mjs --log <fixture> --require-provenance` extracts the canonical parsed substring. In the critic's scratch fixture both the canonical line and a line with a trailing `(re-run)` passed with provenance; the malformed confidence failed. Reproduce those three actual audit outcomes through the real CLI.
- `jev-check.mjs --match-row <label> <line> --provenance <fixture>` compares the supplied line exactly: canonical matches and the appended parenthetical does not. Exercise both through the real CLI; an always-match mutant must make the negative assertion fail.

The guidance recommends preserving the exact emitted provenance line and placing explanatory prose on a separate line. It must not claim that the dispatch audit rejects a trailing parenthetical. Report the fixture, commands, statuses and covered boundaries; do not touch the live provenance ledger.

## 2. Content evidence, not just heading existence

A heading alone is not a documentation receipt. Add a focused executable test for the two #562 notes, and run it through the project's normal Vitest runner. The test must assert, in their respective named sections:

- the supported `gh issue comment --body-file` then `gh issue close` workflow; the close happens only after comment success; and the two operations are not atomic, so a comment may remain if close fails;
- the three Jev distinctions in §1 and the recommendation to keep the emitted provenance line unmodified.

Give the test a scratch-document seam or equivalent so that deleting each note's required guidance while retaining its heading makes the targeted assertion fail; run those two mutations independently. Do not edit the real issue or a real ledger during negative controls. The existing friction checker additionally verifies that each cited heading exists, but it is not the content oracle.

## 3. Explicit closure after a dev-targeted PR

`main` is the default branch, so a `Fixes #562` link in a PR targeting `dev` is a useful trace, not proof of automatic closure. The conductor, after the PR is merged and its evidence and gate are reconciled, checks `gh issue view 562` and, if still open, closes #562 with a comment naming the merged PR and merge SHA. Re-query its state and record the result and receipt in the unit summary and handoff. Do not close before merge. Because the three disposition rows become `accepted`/`fixed`, set their issue cells to `—` where the checker requires it; keep the PR-to-issue link and final closure receipt outside those cells.

## 4. Named commands and non-vacuity

At the candidate head, run and report exit status and executed count for each relevant file separately:

```
node scripts/require-executed.mjs -- scripts/__tests__/process-notes-562.test.ts
node scripts/require-executed.mjs -- scripts/__tests__/handoff-verify.test.ts
node scripts/require-executed.mjs -- scripts/__tests__/friction-disposition.test.ts
node scripts/check-contract-tracking.mjs
node scripts/audit-scratch-instructions.mjs
git diff --check origin/dev...HEAD
```

The new notes test filename may be changed only if the reported command is changed with it. Each test selection must execute at least one test, not merely produce exit 0. Reproduce the named-heading diagnostic mutant and the always-match provenance mutant from the original spec, plus the two hollow-note mutants in §2; name each exact target and expected failure before running and record the observed result. A zero-selected-test mutant must be refused by `require-executed` rather than accepted. Record actual commands and outputs at the head tested; if a relevant source or tool is unavailable, report cannot-check.

Compare the actual `settle-handlers` ledger check before and after, by finding identity, not merely by total count: the current baseline has 11 unrelated historical issue-state/closure findings. The three changed rows must resolve to their intended headings or existing fix SHA without adding findings. Do not repair unrelated rows in this unit and do not describe the old-cycle ledger as green when those findings remain.

## Review and approval

This amendment is a proposed clarification to a previously approved spec, not a claim of existing approval. Obtain explicit maintainer approval before another plan critique or implementation dispatch. The critique must audit the original and this amendment together; a `needs-work` verdict is not approval to implement. Preserve all existing unit, review, gate, and release boundaries.
