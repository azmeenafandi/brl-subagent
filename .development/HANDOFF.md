# Handoff

> Read §STATE → run the resume commands → open the pages you need.
> History: `.development/HANDOFF-ARCHIVE-*` and `.development/FRICTION_LOG.md` — never re-read it.

## STATE
Verified: aef2e23 (2027-01-01)
In flight: issue #739 (Policy v2) — PR #743 reviewed changes-requested at b02c0eb; awaiting user loop (review-743-r2)
Next action: #739 (open) — await user go on remaining review-743-r2 fixes, then re-review and gate
Index: verify `node scripts/handoff-verify.mjs` (0 drift) before acting → §Invariants·§Pointers·§Resume protocol · handoff/state.md · handoff/invariants.md
Cycle: dispatch-proof closed 2026-12-07T14:53:17Z

## Invariants
- private paths (owner channel, local `.pi/` state) are gitignored — never copy them into the repo; `check-repo.sh` guards leaks
- code changes go through a worktree; merge commits, never squash
- bank every dispatch to `<root>/bank/<label>.md` (private scratch root); push the handoff commit in the same turn
- a count lives in a page, never in this index — the suite total is the claim that ages
- `handoff-verify` is the authority, not the extension banner: reconcile on drift, capture on exit 2
- the gate reads the PR body, so a merged claim names an artifact (sha · record · report), never a promise
- one next action at a time; the board holds the queue

## Pointers
| Page | Holds |
|---|---|
| [state](handoff/state.md) | the mechanical snapshot: dev, install, board, suite, modules, ADRs, file sizes |
| [invariants](handoff/invariants.md) | the full invariant list, each with its reason and its source |
| [spec](investigations/issue-607-handoff-index-spec-2026-11-27.md) | this redesign, in full |
| [worktree skill](../.pi/skills/worktree/SKILL.md) | lifecycle, rituals, dispatch presets |
| [handoff reference](../.pi/skills/handoff/references/handoff.md) | the write contract for these pages |
| [pr skill](../.pi/skills/pr/SKILL.md) | the PR-body contract |
| [friction log](FRICTION_LOG.md) | where a rule-level defect is filed |
| [archive](HANDOFF-ARCHIVE-2026-11-27.md) | the archived handover history |

## Resume protocol
node scripts/handoff-verify.mjs     # 0 drift (or exit 2: capture the suite report first)
git status --short                  # clean tree
gh issue list --state open          # current board
