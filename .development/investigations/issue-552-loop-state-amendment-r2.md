# #552 — resolve focused critique findings

The conductor approves these narrow corrections under the maintainer's 2026-11-30 13:57 delegated
authority; this does not claim the maintainer personally read them. The first critique returned
needs-work on input shape and was corrected in r1; the second returned needs-work on four points
below. Both verdicts remain as recorded. In keeping with the maintainer's three-round maximum and
request to minimize friction, proceed after recording these concrete corrections; no third plan
critique is needed. The independent implementation review must test them at the candidate head.

1. **Stale handoff vs durable facts.** Extend the simulated drop to leave a stale, clearly labeled
   `Next action:` and independent PR/worktree facts showing implementation complete and review next.
   The output must present both, with prose explicitly unverified, so the operator can recognize the
   conflict without another command. A mutation that suppresses either the stale declaration or the
   contrary PR/worktree fact must fail the selected `simulated drop` test. Do not invent a definitive
   stage from prose; this is a report for human reconciliation.
2. **Handoff boundary cannot hide older relevant artifacts.** At each stage transition, commit/push
   the handoff per the existing protocol rather than leave the cockpit dirty. The reader must show
   the handoff-commit boundary and identify bank/review files newer than it **and** older accessible
   bank/review artifacts, labeled as older, because a still-relevant artifact can precede a transition
   commit. Enumerate metadata only, never content or symlink targets. If listing is capped or cannot
   be completed, explicitly name the omitted/unavailable portion and return incomplete (2), never
   claim a complete snapshot. Test a bank or review file created before the transition commit and
   verify it is visible; a mutant that hides older files must fail that test. These are mtime-based
   observations, not proof of causal relevance or freshness.
3. **PR inventory completeness.** Request a large explicit PR limit rather than GitHub CLI's default
   30; if the limit is reached and completeness cannot be established, label that section truncated
   and return incomplete (2). A stub fixture must provide more than 30 distinct open PRs and the
   test must assert a later one is present. A mutation that silently drops entries after 30 must fail.
4. **Candidate-head attribution.** Commit the candidate before capturing the suite/PR evidence; run
   and record the named tests at that committed SHA, then verify the PR evidence against its actual
   head. Any later head change requires re-running affected tests and evidence. A receipt from the
   previous SHA must be refused, not accepted as evidence for a changed head.

All original read-only, partial-failure, synthetic-drop labeling, no-live-issue-mutation, independent
review, gate and explicit post-merge closure conditions remain. If any required acceptance cannot be
verified, report cannot-check and do not close #552.
