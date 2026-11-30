# #562 — reconcile three process acceptances

Status: proposed; maintainer approval required before delegation. Cycle: proof-and-resume.
Jev (spec classification): jev: low (0.82) · C3 · worktree n. Implementation will nevertheless run in a scratch worktree under the repository's cycle convention.

## Goal and acceptance

Close #562 only when each of its three sweep items has an actual, verifiable documentation or code receipt, and its original settle-handlers disposition row cites that receipt. No changes to runtime behavior, the grammar of Jev lines, unrelated historical dispositions, or other issues.

1. In `.pi/skills/worktree/SKILL.md` §Notes, document a safe long-comment workaround: `gh issue comment <issue> --body-file <file>` followed by `gh issue close <issue>` only when the comment succeeds; explicitly say these are two operations and a successful comment can remain if closing fails. Check installed `gh` help and do not create real issue comments in tests.
2. Add an identifiable heading in `.pi/skills/worktree/references/jev-advisory.md` describing canonical Jev provenance text and the observed parenthetical boundary. A parenthetical inside the numeric confidence (for example `jev: medium (0.70 — re-run) · C2 · worktree y`) is not the numeric grammar. Do not claim the parser rejects all trailing parentheticals: the dispatch regex can accept them, but an exact provenance-row match rejects extra text. Recommend leaving the emitted Jev line unchanged and putting explanation on a separate line. Demonstrate both cases without mutating a live ledger.
3. The missing-STATE behavior already names the missing heading and exits 2: `scripts/handoff-verify.mjs:521`, pinned by `scripts/__tests__/handoff-verify.test.ts:1683,1763`. Its original named diagnostic exists at `dc8055e`; #626 at `4e9d3be` adds `cannot check (no-state-section)`. Preserve the phrase `nothing mechanical to check`; the issue's acceptance is satisfied by the named missing heading and test. Do not change production code or claim this wording was removed.
4. Change only the three rows of `.development/FRICTION_DISPOSITIONS.md` for `gh-issue-close-no-comment-file`, `jev-parenthetical-rejected`, and `handoff-verify-no-state-message`: cite the exact new document headings using the existing `accepted → <path>::<heading>` grammar, or the existing fixed code SHA for the missing-STATE item. Ensure any issue column changes conform to the existing grammar; preserve the historical window and evidence.

## Evidence and falsifiers

- `gh issue comment --help` must show `--body-file`; `gh issue close --help` must show `--comment` and not claim a `--comment-file` flag. No real issue is commented or closed during the probe.
- A scratch provenance ledger must match the exact canonical line and refuse the same line with an appended parenthetical under `jev-check.mjs --match-row`; separately exercise the dispatch parser with the malformed confidence and its canonical control. A no-op or always-accept mutant must fail the relevant check.
- A temporary document without `## STATE` passed to `node scripts/handoff-verify.mjs --file <file>` must exit 2 and name the missing `## STATE`; the existing targeted vitest must pass. A mutant that removes the named-heading diagnostic must fail that test.
- Validate all three new disposition forms and heading/commit targets with the real ledger checker. Baseline caveat: before this unit `node scripts/friction-disposition.mjs --check --cycle settle-handlers` already fails on unrelated historical #548/#550/#556/#557/#558/#561 state/closure drift. Re-run and compare: no newly introduced failures, and each of the three #562 rows resolves as intended. Do not rewrite unrelated historical rows just to make the old-cycle check green.
- Run the focused tests applicable to changed artifacts and the repository's docs/contract checks. Report actual commands, output, and coverage boundaries; no claim of a green full historical ledger if unrelated failures remain.

## Execution and review boundary

After explicit maintainer approval of this spec and an appropriate plan critique, use a scratch worktree on a non-main/non-dev branch; commit the approved spec with the unit so it is auditable. Delegate implementation and review through the project presets and Jev provenance ritual. A PR targets dev, includes a closure receipt for #562 and no unrelated fixes, and must pass the existing merge gate and CI before merge. Notify at the unit boundary; do not close the issue on an unmerged claim.
