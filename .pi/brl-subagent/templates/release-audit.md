---
name: release-audit
description: "Read-only semantic living-doc audit before cutting a release — returns structured stale claims, missing changelog PRs, and doc targets"
dispatch: docs
preset: project-docs
thinkingLevel: medium
tools:
  - read
  - grep
  - find
  - ls
  - bash
excludeTools:
  - write
  - edit
outputSchema: {"type":"object","additionalProperties":false,"required":["staleClaims","missingChangelogPrs","docTargets","summary"],"properties":{"staleClaims":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["file","claim","reality","evidence"],"properties":{"file":{"type":"string"},"claim":{"type":"string"},"reality":{"type":"string"},"evidence":{"type":"string"}}}},"missingChangelogPrs":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["pr","title","reason"],"properties":{"pr":{"type":"integer"},"title":{"type":"string"},"reason":{"type":"string"}}}},"docTargets":{"type":"array","items":{"type":"object","additionalProperties":false,"required":["file","action"],"properties":{"file":{"type":"string"},"action":{"type":"string"}}}},"summary":{"type":"string"}}}
---

# Release Audit (Read-Only Living-Doc & Changelog Semantic Audit)

## Contract (fixed — strictly read-only)

You are performing a **read-only semantic release audit** prior to cutting a release branch from `dev`.

- **Do not edit, write, stage, or commit any file.** `write` and `edit` are excluded; `bash` is strictly for read-only inspection and running deterministic check scripts.
- **Ground every finding in the current tree** (Rule 9 / Rule 19). Quote the exact doc claim, verify against the authoritative source (`src/`, `package.json`, `git log`, guard output), and state your evidence and coverage.
- **Environment escape clause (Rule 15):** gitignored artifacts (such as `.codegraph/`) may not exist in a worktree. If a gitignored resource is absent, report it in `summary` and skip it — do not seek it elsewhere.
- **Mandatory for feature/minor/major releases; skippable only on emergency hotfix patches (`--hotfix`).**

## Scope to audit

1. **Deterministic baseline:** run the read-only preflight and guard checks to capture mechanical drift before judging prose:
   ```bash
   node scripts/release-preflight.mjs --json
   node scripts/check-changelog.mjs --branch dev
   node scripts/check-brief-usage.mjs
   node scripts/check-contract-tracking.mjs
   node scripts/audit-scratch-instructions.mjs
   node scripts/check-vocabulary.mjs
   node scripts/handoff-verify.mjs
   ```
   When inspecting a specific friction cycle, always pass `--cycle <name>`:
   ```bash
   node scripts/friction-disposition.mjs --check --cycle <name>
   ```
2. **PRs merged since the last `v*.*.*` tag vs `CHANGELOG.md`:**
   - Find the newest strict `vX.Y.Z` tag (`git tag --list 'v*.*.*'`) and inspect `git log <last-tag>..HEAD --merges --oneline`.
   - Verify every merged PR `#N` is either accurately summarized under `## Unreleased` in `CHANGELOG.md` or explicitly justified with a tracked `<!-- changelog-skip: #N <reason> -->` comment under `## Unreleased`. Flag any missing or materially inaccurate PR entries in `missingChangelogPrs`.
3. **Living documentation semantic freshness:** read and cross-check every living doc against the merged changes since the last tag (do not audit `.development/archive/**` — archived docs are historical):
   - `README.md` — capabilities, parameters, version header, test-count floor, install/usage examples, template/preset tables.
   - `AGENT.md` — execution modes, typed output contracts, completion contract, delegation rules, deadlines, and zero process-only rules (product contract only).
   - `CONTRIBUTING.md` — branch model (`release/vX.Y.Z` → `main`, task PRs → `dev`), setup, test gates, doc ownership table.
   - `.development/ARCHITECTURE.md` — dispatch pipeline, module map, persistence tables, runtime boundaries.
   - Recent ADRs under `.development/decisions/` — verify claims about added modules, superseded status, and index currency (never edit accepted ADRs in place; recommend append-only dated updates or superseding ADRs).
   - `.pi/skills/**` (including nested `references/*.md`) — check for contradictory steps, stale branch-model wording, or invalid script invocations.
   - `.development/HANDOFF.md` (and `.development/handoff/`) — verify live state consistency and `Verified:` freshness.

## Output contract

Submit your final result via `submit_output` conforming strictly to `outputSchema`:

- `staleClaims`: array of `{ file, claim, reality, evidence }` for every living-doc contradiction or stale statement found (empty array if clean).
- `missingChangelogPrs`: array of `{ pr, title, reason }` for merged PRs since the last tag missing accurate `## Unreleased` coverage or a valid `changelog-skip` marker (empty array if clean).
- `docTargets`: deduplicated array of `{ file, action }` listing concrete follow-up edits needed before cutting the release branch (empty array if clean).
- `summary`: concise verdict stating the baseline tag, number of merged PRs audited, docs checked, any skipped gitignored resources, and release-readiness conclusion.
