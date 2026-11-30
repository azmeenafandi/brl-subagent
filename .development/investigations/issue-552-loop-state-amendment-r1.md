# #552 — implementation sequence and executable evidence

The maintainer-approved cycle delegates in-scope decisions to the conductor. The conductor approves
this clarification under that delegation (2026-11-30 13:57); this is not a claim of personal
maintainer review. The first critique misread the template's instruction to read the tracked spec as
the plan itself; supply the actual original and this amendment as the next critic's plan text. No
more than three plan critiques for the unit. Preserve #552's original six-section acceptance and the
previous spec; no unrelated scope.

## Implementation sequence

1. Implement `scripts/loop-state.mjs` as a read-only CLI. Parse optional `--root`, `--scratch-root`
   and `--last`; invalid args exit 2. Resolve the repo and gather the six independent sections from
   the sources named in the original spec. Run git/gh with argument arrays, not interpolated shell;
   parse worktree paths without whitespace splitting. Emit declared handoff prose as unverified,
   distinguish missing/unknown from genuinely empty, and after rendering all sections exit 2 if any
   required source is unavailable. Missing `gh` never suppresses the remaining sections.
2. Add `scripts/__tests__/loop-state.test.ts` using an isolated git repo, worktrees, stub `gh`, handoff,
   provenance and bank/review fixtures. Explicitly name the scenario tests `six-section fixture`,
   `partial source failures`, and `simulated drop` so each can be run independently. Use only
   throwaway repositories and files; no writes to the actual cockpit or live issues.
3. Add the lifecycle step-0 instruction and stage-transition `In flight:` discipline in the worktree
   skill. Keep the command read-only; no production extension changes or unrelated fixes.
4. Run focused tests and negative controls below at the actual candidate head, commit the result,
   open a PR targeting dev, then obtain an independent review and the existing merge gate. The
   conductor merges, closes #552 explicitly after merge and re-checks its state.

## Executable evidence and controls

Run `node scripts/require-executed.mjs -- scripts/__tests__/loop-state.test.ts`; each named scenario
must separately run at least one test via the same command plus `-t 'six-section fixture'`,
`-t 'partial source failures'`, or `-t 'simulated drop'`. Report each actual count and exit. The
fixture invokes `node scripts/loop-state.mjs --root <fixture-repo> --scratch-root <fixture-cache>`;
it compares all six sections to real fixture facts, including a dirty worktree with spaces, PR head
and checks, provenance order, timestamps and handoff target. A control that removes the reported PR
head must fail the `six-section fixture` assertion. A mutation that suppresses an unavailable `gh`
section or returns 0 must fail the `partial source failures` assertion. State each mutation target
and predicted failing assertion before running it in an isolated copy and report actual results.

For `simulated drop`, the fixture starts a separate subprocess representing a conductor, records the
stage and durable repo/ledger/bank artifacts, then terminates that subprocess before its next stage.
The test runs the real CLI and verifies that the output alone contains the declared candidate next
action and the independent facts needed to resume; removing the candidate action or an essential
artifact must fail the test. Do not imply this synthetic process is an actual Pi conductor; if the
real-harness acceptance cannot be established, report that boundary and do not claim it was tested.

Check real command partial output with missing `gh`, a malformed/missing ledger, and unavailable
worktree or scratch root; each remains explicit, returns 2, and preserves independently available
sections. An actual complete empty section must be distinguishable from unavailable. Run applicable
existing tests and candidate-head PR evidence; record commands, counts, and failures. The reviewer
independently executes the CLI and at least one negative control.
