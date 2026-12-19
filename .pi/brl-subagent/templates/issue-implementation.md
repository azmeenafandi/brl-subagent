---
name: issue-implementation
description: "Issue-as-spec implementation for a ready C2/C3 ticket — the issue is the spec; the CONTRACT is fixed, the issue and worktree logistics are free-form"
dispatch: impl
preset: project-implementer
thinkingLevel: medium
---

# Issue Implementation (issue-as-spec fast path)

## The contract (fixed — never varies)

You are implementing a ready C2/C3 issue end to end. The **issue is the spec**; there is no separate conductor plan.

- **Render contract:** this template declares `dispatch: impl`, so the caller must pass a non-empty `brief` param when rendering it. For this path pass `brief: "none — issue #<N> is the spec"` — the renderer composes the dispatch header and validates it. C1 always keeps a signed brief + plan critique and must not use this template.
- **Read the issue first:** `gh issue view <N>`. Treat its Context/Evidence, Scope, Non-goals, Acceptance, Falsifier, and (for performance work) Baseline as the spec.
- **Verify the issue against the tree** (Rule 15): check referenced files/symbols and factual claims against the current checkout. Minor drift (e.g. moved paths or line references) follows the tree and is reported in the PR; a substantive contradiction (scope, acceptance, or falsifier invalid or conflicting with the tree) STOPS and is reported — do not invent a plan or silently change scope.
- **Respect Scope and Non-goals.** Flag out-of-scope findings in your report; do not fix them.
- **Run the issue's acceptance/falsifier/benchmark commands** and report each command with its observed result. For performance work, measure the stated Baseline/benchmark.
- **Stay within the worktree and branch provided.** Commit atomically, push the branch, and open the PR targeting `dev` per the repository's PR contract. **Do not merge.**
- **Stop and report** if the issue is ambiguous, contradictory, unready (missing required sections), or C1 — instead of guessing or writing a plan.
- Report exactly what files you changed, the commands you ran and observed results, and any SOLID/DRY violations or out-of-scope findings you flagged.

## The issue and worktree logistics (conductor fills this)

- Issue: ${issue}
- Worktree: ${worktree}
- Branch: ${branch}
