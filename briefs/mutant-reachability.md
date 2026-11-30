# Brief: mutant reachability and independent evidence (#597)

## Want

"I think #562, #597 and #552 would be good enough. Anything you need to grill me for the design decision in #597?"

## Facts

- #597 describes two mutants that could not go red because an earlier return prevented reaching the mutated predicate; its falsifier is an unreachable mutant refused at critique (`gh issue view 597`, 2026-11-30).
- The current evidence rules require each mutant to name a measured killer but do not prescribe a reachability sentence; the critic is instructed to flag evidence that cannot fail (`.pi/skills/worktree/references/spec-evidence.md:13-15`; `.pi/brl-subagent/presets/project-plan-critic.md:28`; independent probe `probe-six-relevance`, 2026-11-30).
- C3 ordinarily permits a conductor-only review (`.pi/skills/worktree/SKILL.md:586-588`); the review record is read by the merge gate (`.pi/skills/worktree/references/review-dispatch.md:186-188`).
- The current record checker reads and validates a review record; its parsed fields include the reviewed head (`scripts/review-record.mjs:445-478`; `scripts/lib/record-fields.mjs:277-289`; CodeGraph exploration, 2026-11-30).
- #628 remains open for process checks reading the child's cwd for background delegations (`.development/handoff/state.md:8-9`); the cross-cwd boundary must be verified in the design, not assumed fixed.

## Settled decisions

| Decision | Answer |
| --- | --- |
| Unit declaration | Every new project implementation unit has one machine-readable declaration before dispatch. It names the planned mutants and explains their reachability, or states a reason no mutant applies. The existing `brief: none` escape does not remove this requirement. |
| Critique | An independent plan critic checks every mutant-bearing unit, including C3, before implementation. A demonstrably unreachable mutant is rejected; a claim about code not yet executable may be provisional but must be measured before merge. For a no-mutant declaration, the reviewer judges the stated reason. |
| Implementation evidence | Each retained mutant has a passing unmutated baseline and a failing mutated run. Record the target, command, expected failure and observed failure; an unrelated failure does not count. A green or unexecutable mutant blocks approval unless resolved or removed from the plan with a reason. |
| Independent reproduction | A reviewer other than the implementer reproduces at least one mutant for every mutant-bearing unit, including C3. A C3 unit with no applicable mutant retains conductor-only review and records the reason. The reviewer receipt identifies the implementer and independent reviewer or run. |
| Mechanical gates | Before implementation, refuse a missing required declaration or reachability explanation; before merge, require the measured evidence and reviewer receipt. The checker verifies required artifacts and states, while critic and reviewer judge substance. It does not claim that filled fields prove reachability, execution, identity, or completeness of the declared mutant list. |
| Refusal and cannot-check | A missing required declaration, known unreachable mutant, or failed reproduction is a refusal. Unreadable artifacts, unavailable reviewer identity, and indeterminate rollout status are cannot-check. Neither permits proceeding. |
| Artifact binding | Keep planned declarations and reachability claims in a tracked spec or associated tracked declaration. Keep implementation measurements in a separate receipt bound to the candidate head, and the reviewer receipt in the existing review-record location; retain an auditable target, result and reviewed-head summary in the PR record. |
| Changes | Changes to the mutant declaration or reachability claims invalidate the relevant critique and require re-check before implementation continues; unrelated prose changes do not. A changed PR head requires refreshed measurements and independent reproduction before merge. |
| Scope and rollout | Apply to new process-checked implementation units in this repository, including scratch worktrees, not unrelated extension users. Known units dispatched before the rule lands are grandfathered; an indeterminate rollout status requires explicit recorded maintainer disposition, never a silent exemption. |
| Cross-cwd boundary | If ownership cannot be established, report cannot-check instead of silently skipping. If the #628 boundary cannot be enforced within the cycle, leave #597 open rather than ship a gate that silently misses those dispatches. |
| Cycle candidates | The maintainer selected #562, #597 and #552 for the planned cycle; this confirmation does not approve an implementation spec, dispatch, release, or issue closure. |

confirmed: 2026-11-30 by Azmeen (maintainer)
