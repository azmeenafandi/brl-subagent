# Brief: issue-as-spec dispatch fast path (#678)

## Want

Next course of business is to finetune issue #678 to clearly define what constitutes as done. This involves creating a complete implementation plan. I need you to grill me for design decisions that requires maintainer input. Structure your questions to form high level decisions first. For subsequent decisions that you already know the optimum path, bake that in without requiring my input. Only grill me on decisions that genuinely have no obvious happy path.

## Facts

- Issue #678 (`gh issue view 678`, 2026-12-19) records the finding from #672/#676: a ready issue supplied what a conductor plan normally provides (evidence, scope, non-goals, acceptance, falsifier/benchmark), and proposes the issue-as-spec fast path, preset/template updates, an Issue Form, optional helpers, and open questions.
- `.pi/skills/worktree/SKILL.md:75` is Rule 7 (delegation threshold); `:266` is Rule 15 (spec environment verification); `:283` is Rule 16 (user review gate); `:357` is Rule 23 (dispatch header); `:386` records that Rule 22 was removed by ADR 0030; `:396-436` is the brief-writing contract; `:473-535` is the Lifecycle.
- `.pi/skills/worktree/references/autonomous-run.md:21-27` describes the per-unit loop (recon → spec → plan critique → worktree → implementer → reviewer → gate → merge → close → handoff).
- `.pi/extensions/worktree-guard/index.ts:562-563` defines the injected `REMINDER`; `:532-550` wires `before_agent_start`; `package.json:29-32` opts the repo into `processChecks` and `backgroundGuard: worktree-guard`. The extension is repo-local, tracked, and unshipped (`package.json:10-18` excludes `.pi/`).
- `.pi/extensions/worktree-guard/index.ts` notes `.pi/extensions/**` is protected even though `.pi/` is whitelisted; guard changes are code changes and go through a scratch worktree. Existing tests import `REMINDER` rather than duplicating its text (`.pi/skills/worktree/__tests__/worktree-guard.test.ts`; `src/__tests__/background-guard.test.ts`).
- `.github/ISSUE_TEMPLATE/` does not exist (`.github/` has `dependabot.yml`, `scripts/`, `workflows/`).
- `.pi/brl-subagent/` has 5 presets and 5 templates plus `README.md`, all tracked; `scripts/check-contract-tracking.mjs` enforces tracking, and `.pi/skills/worktree/__tests__` / `scripts/__tests__` include contract-tracking and guard checks. The contract-tracking test currently asserts the existing preset/template set and a total of >= 11 files.
- Existing `.pi/brl-subagent/presets/` (`project-implementer.md`, `project-reviewer.md`, `project-plan-critic.md`) and templates (`focused-review.md`, `plan-critique.md`) do not yet contain the issue-as-spec workflow, issue acceptance/falsifier verification, or issue-body plan critique instructions.
- `src/dispatch-header.ts:119-145` accepts `brief: none — <reason>` (literal `none`, em dash, non-empty reason); `src/validate.ts:354-362` warns on any `brief: none` escape and has no issue-reference special case; `src/templates.ts:120-185` requires a non-empty `brief` param when rendering a `dispatch: impl` template. No engine change is needed for the canonical issue-as-spec reason.
- `.pi/skills/worktree/SKILL.md:405-419` documents the four brief parts; a tracked brief must carry `## Want`, `## Facts`, `## Settled decisions`, and the final `confirmed:` line.
- `.development/HANDOFF.md` index conventions live in `.pi/skills/handoff/SKILL.md` and `references/handoff.md`; the handoff skill routes workflow work to the worktree skill and does not enumerate the dispatch path, so no handoff index change is required.

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Fast-path risk boundary | C2/C3 only; C1 always keeps a brief + plan critique | Bright line matching Rule 10 conservative default; covers #672/#676 while keeping highest-risk work on the full path |
| Rule 16 approval interaction | Approval of the unchanged issue text is approval to dispatch; conductor records the readiness check; any conductor edit to the ticket or new brief requires re-presentation | Keeps Rule 16 a real approval gate without a redundant second sign-off; prevents silent scope change |
| Issue template format | GitHub Issue Form YAML `.github/ISSUE_TEMPLATE/task.yml` with required fields | Strongest free structural enforcement; consistent rendered headings; blank issues stay allowed |
| Required readiness sections | Non-empty `Context/Evidence`, `Scope`, `Non-goals`, `Acceptance`, `Falsifier`; `Baseline` optional in the form and required for performance work | Matches #678's readiness proposal and supports the benchmark evidence the finding depends on |
| Fast-path discoverability | Add one concise pointer line to the worktree-guard `REMINDER` to the issue-as-spec path in `.pi/skills/worktree/SKILL.md` | Reminder is injected every turn; avoids `AGENTS.md` and duplicate policy |
| Optional helpers | Defer `scripts/issue-readiness.mjs` and the worktree/dispatch wrapper until friction recurs | Rule 11 default; Issue Form + conductor judgment covers current need; avoids speculative scripts/tests |
| Canonical dispatch-header escape | `brief: none — issue #<N> is the spec`; reuse existing generic escape parser and warning; no shipped engine change | Existing gate already accepts any non-empty reason; changing engine is unnecessary production surface |
| Unready/multi-unit/C1 routing | Unready C2/C3: fix the ticket and re-present, or write a brief + critique; multi-unit: split or use brief; C1: brief + critique | Preserves spec/plan/critique for uncertain, multi-unit, and high-risk work while keeping a ready ticket usable as spec |
| Implementer contradiction handling | Verify issue claims against the current tree; minor factual drift follows the tree and is reported; substantive contradiction stops and reports | Allows normal drift without inventing a plan or silently changing scope |
| Preset/template scope | Update `project-implementer`, `project-reviewer`, `project-plan-critic`, `focused-review`, `plan-critique`; add `issue-implementation` template; update README and contract-tracking inventory | #678's proposed changes, with reviewer/planner aligned to the originating issue and the apply path |
| Non-goals preserved | No `AGENTS.md`/`.pi/APPEND_SYSTEM.md`, no CI-polling instruction, no shipped extension prompt or `src/`/`presets/` behavior change, no release | Captured in #678; this is repo-local workflow tooling only |
| Handoff/index conventions | No handoff index or handoff-skill change | Handoff skill already points to the worktree skill; handoff state is a rotating snapshot, not durable workflow policy |
| Stale rule reference cleanup | Correct issue #678's “Rule 22” reference to Rule 16 (user review) and Rule 23 (dispatch header) | Rule 22 was removed by ADR 0030; documentation must cite live rules |

## Done / acceptance

- `.github/ISSUE_TEMPLATE/task.yml` exists with the required Issue Form fields; blank issues remain enabled; `Baseline` is optional.
- Worktree SKILL, autonomous-run reference, presets, and templates are consistent with the settled decisions and contain no contradictory fast-path or stale Rule 22 language.
- `project-implementer` can be dispatched from a ready C2/C3 issue with only issue, worktree, and branch logistics, using `dispatch: impl` + `brief: none — issue #<N> is the spec`, and stops on ambiguity or substantive contradiction.
- Reviewer and focused-review instructions verify against the originating issue's acceptance, non-goals, and falsifier/benchmark; plan critic explicitly covers the fallback and may critique an issue body.
- `issue-implementation` template is tracked, listed in README, and its rendered dispatch block accepts the canonical escape via the caller `brief` param.
- Worktree-guard `REMINDER` carries the pointer and the guard tests/checks pass; no release is required.
- Repo guards and suite are green (`audit-scratch-instructions`, `check-contract-tracking`, `check-brief-usage`, `check-vocabulary`, `npx vitest run`, typecheck as applicable), with a targeted probe of the rendered template and reminder output.
- No production `src/` or shipped `presets/` behavior change; PR targets `dev`, references #678, and manual issue closure follows Rule 8 after merge.

confirmed: 2026-12-19 by azmeen
