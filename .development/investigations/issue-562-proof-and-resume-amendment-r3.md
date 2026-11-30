# #562 — critique amendment r3

The original spec and amendments r1/r2 remain unchanged. This amendment addresses `critique-562-r3`
without expanding the unit. The conductor approves r3 **for independent critique** under the
maintainer's verified 2026-11-30 13:57 delegation to consider and approve subsequent changes within
this cycle; this does not claim the maintainer personally reviewed r3. `needs-work` or cannot-check
still blocks implementation, and the normal review and merge gates remain mandatory.

## 1. Portable approval record

Read `.development/investigations/issue-562-approval-record.md` in this worktree and recompute the
original, r1 and r2 SHA-256 values against its recorded paths. The record states the two owner decisions
and the conductor's delegated decisions without credentials or attestation text. It is explicitly a
conductor-authored record, not cryptographic proof of an identity. The conductor independently verified
the actual owner messages before acting; a reviewer without access to that verification must say so
rather than claim independent authentication. Do not search another checkout or private artifacts.
A missing record or digest mismatch is cannot-check and blocks implementation.

## 2. Audit normalization is rendering, not a literal substring

The dispatch audit parses fields and renders a canonical line before looking up provenance; a
canonical lookup is not necessarily a byte-for-byte substring of the dispatch. Extend the r2 scratch
CLI matrix with a dispatch confidence `0.70` and a valid ledger row containing literal `0.70`: assert
the missing-provenance exit **1** and diagnostic naming the rendered `0.7` lookup. Replace it with the
valid canonical `0.7` row and assert exit **0** for that dispatch. This is in addition to the cutoff,
missing-row, canonical, trailing-parenthetical, malformed-confidence and exact `--match-row` cases.
Correct existing advisory prose to describe parsed-field rendering before provenance lookup; the note
must distinguish this audit behavior from exact matching of a supplied line. Test the note for the
normalization rule, and make restoring the old literal-substring explanation fail the relevant test.

## 3. Independent receipt-target controls

For each of the three #562 disposition rows, make a separate disposable copy of the final ledger and
mutate **only that row's** receipt target: use a nonexistent heading for each of the two accepted
notes and a verified nonexistent SHA for the fixed diagnostic. Run the real
`node scripts/friction-disposition.mjs --check --cycle settle-handlers --ledger <copy>` for each.
Each must exit **1** and report the corresponding row's specific added missing-heading or
nonexistent-commit finding, relative to the unmutated final ledger. The existing 11 unrelated
historical findings mean exit 1 alone is vacuous: compare finding identities and ensure each expected
new finding is actually present. Do not modify the real ledger for mutations. The controls must fail
if the respective target-validation branch is disabled, and they do not purport to resolve the
unrelated historical failures.

## 4. Gate and evidence

A fresh independent critique assesses the original and r1–r3 together, verifies the prior findings
and states whether approval provenance was independently authenticable. Do not call the unit ready
if a required input is missing, a control is unexecutable or a genuine blocker remains. Record all
actual commands, exit statuses, diagnostics and mutant failures at the tested candidate head.
