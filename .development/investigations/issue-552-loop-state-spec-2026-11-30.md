# #552 — resume-state reader

Approved by the conductor under the maintainer's verified 2026-11-30 13:57 delegation to approve
in-scope changes on their behalf; not a claim the maintainer personally reviewed this spec.
`jev: high (0.65) · C2 · worktree y`. One focused plan critique, not more than the maintainer's
three-round cap; do not add unrelated machinery.

## Recon (Rule 13 — codegraph @ de167e4)

- target: `createRepoProbe`
- callers(createRepoProbe): 4: `scripts/handoff-verify.mjs:486`, `scripts/__tests__/handoff-verify.test.ts:1,2065,2217`.
- impact depth 2: 7 symbols / 2 files: `scripts/handoff-verify.mjs`, `scripts/__tests__/handoff-verify.test.ts`.
- `recon.sh --grep` reported 0 hits because it only greps `src/**/*.ts`; this is a graph-gap in the grep delta, not an absence claim for the script symbol.
- #607's verifier reports claims, not the requested PRs, worktrees, provenance tail or bank/review inventory. `parseIndex` is available from `scripts/lib/handoff-claims.mjs`; `defaultRoot` is in `scripts/lib/scratch-root.mjs`. Do not mistake verifier success for a loop-state reader.

## Done

Implement a read-only Node command `node scripts/loop-state.mjs` and cite it in the worktree skill's
lifecycle step 0 for resuming after a drop. No npm dependencies, supervisor, auto-resume, changes to
`src/` or `presets/`, or unrelated issue work. Existing `In flight:` is already present; document that
it is set on unit start, updated at impl/review/gate/merge transitions, and cleared at close.

One invocation prints, with clear section labels and observation time:

1. Actual `dev` tip and cockpit worktree clean/dirty status, including untracked files.
2. Open PRs against `dev`: number, head SHA, check/CI state and mergeability; show GitHub's `UNKNOWN`, no checks, or unavailable states honestly rather than calling them green.
3. Every registered worktree: path, branch or detached state, HEAD and its individual clean/dirty status; preserve paths containing whitespace.
4. Last N provenance rows from `.pi/jev-lines.log`, in ledger order: timestamp, label and canonical recorded line. Default N=10; an explicit bounded count can be supplied. A missing/unreadable/malformed ledger is named, not reported as zero rows.
5. Bank files and review files newer by file mtime than the last handoff commit, with paths and times. Inspect metadata only, do not print their contents; explain the comparison boundary and that mtimes and concurrently changing artifacts are snapshots, not proof of a stage.
6. Last commit touching the handoff index or its pages, its commit time, and the current handoff's `Verified:` target. Also show declared `In flight:` and `Next action:` as **unverified prose**, not observed stage facts; this gives the reader a candidate next step to reconcile against the artifacts above. If a section has no data, distinguish that from an unavailable source.

A failed/missing `gh` must not prevent other sections from printing. Incomplete/unavailable sections
are explicitly named and the command exits 2 after emitting the partial report; a complete report
exits 0. Usage errors exit 2. These are reader statuses, not merge gates. It must not mutate git,
issues, worktrees, caches, handoff or logs. Inputs should allow isolated fixtures (repo and scratch
root overrides); defaults target the current repo and existing private scratch root. Avoid following
untrusted symlinks when enumerating scratch files; skip and report them. Never leak credentials.

## Evidence and stop conditions

- Real command plus hermetic test fixture: temporary git repo with clean and dirty registered
  worktrees (including a space in a path); stubbed `gh` returns an open PR with head, checks and
  mergeability; fixture ledger and bank/review files both older and newer than a controlled handoff
  commit. Assert all six sections against actual fixture facts. Use `require-executed` for tests.
- Missing `gh`, malformed/missing ledger, unreadable worktree or scratch root, and unknown check
  state each yield a named incomplete section and preserve the other sections. Positive empty data
  is distinguishable from an unavailable source. Mutate/drop at least one section or force an error
  and show its focused test fails; assert command exit 2 for incomplete data, not a clean 0.
- Simulate a drop in an isolated process: record a stage and its durable git/worktree/ledger/bank
  artifacts, terminate that process between stages, then run this command. Show the captured output
  alone identifies the next resume step and reconciles with the fixture's artifacts. Never kill the
  maintainer's session, access real PRs for mutations, or claim a real-harness drop was tested if it
  was only a synthetic conductor process. If the requested acceptance cannot be demonstrated, report
  cannot-check and do not close #552.
- Run the focused test, applicable existing tests and PR evidence at the actual head; record commands,
  counts and outputs. The independent reviewer tests the actual command and one negative control.
- No issue closes until the PR targets dev, the risk-appropriate review and (a)–(g) merge gate pass,
  and the issue is explicitly closed and re-queried after merge. No release or reload.
