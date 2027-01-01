---
name: release
description: >
  Deterministic release playbook for brl-subagent: preflight, semantic release-audit,
  release branch cut, post-merge tag/reopen/draft-release, v3.0.0 release-notes contract,
  and maintainer publish/install handoff. Explicit maintainer invocation only.
disable-model-invocation: true
---

# Release Playbook

This is the single authoritative release playbook for `brl-subagent` (superseding the retired
`worktree/references/release-ritual.md`). It declares `disable-model-invocation: true` to enforce
**Conductor Decision Rule 1 ("No unprompted releases")** at the Pi runtime level: a release runs
only when the maintainer explicitly initiates it and names the version (or directs a hotfix).

Run `scripts/release.mjs` for every deterministic step — never re-type its git, npm, or GitHub
mutations by hand. Never auto-merge PRs, never auto-publish GitHub releases, never force-push,
never bypass npm 2FA staging, and never automate `pi update` or `/reload`.

## Canonical issue-closure policy

- **Close issues on `dev` merge.** GitHub only auto-closes issues from `Fixes #N` / `Closes #N`
  when a PR merges into the default branch (`main`). Task PRs target `dev`, so close resolved
  issues on `dev` merge with a receipt comment naming the merge commit and verification evidence.
- **Preflight flags stragglers.** `scripts/release-preflight.mjs` (`open-issue-stragglers`) scans
  every merged PR since the latest strict `vX.Y.Z` tag and flags any closing-keyword issue that is
  still `OPEN`. Close stragglers on `dev` before cutting.
- **Release PRs carry `Fixes #N` only for genuinely still-open cycle issues** (one `Fixes #N` per
  line; never comma-separated, never for already-closed issues).

## Workflow

### Stage 0 — Cycle-close decision & pre-prep metrics boundary

1. Confirm the target version `<X.Y.Z>` and whether this release closes the current cycle (or is an
   emergency `--hotfix` patch).
2. **Pre-prep metrics boundary (normal releases closing a cycle):** run the cycle-end ritual
   ([`../worktree/references/sprint-end-ritual.md`](../worktree/references/sprint-end-ritual.md))
   and capture `python3 .pi/skills/worktree/sprint-metrics.py` **before** dispatching any
   release-prep subagents (such as `release-audit`). Running metrics before release-prep dispatches
   keeps the session log and extension spawn log cleanly reconciled without mid-session
   `--reconcile-exception` workarounds.
3. **`--hotfix` mode:** emergency patch releases skip cycle-end metrics and semantic `release-audit`
   unless the maintainer explicitly requests them. All deterministic preflight checks still run.

### Stage 1 — Preflight & semantic `release-audit`

1. Run the composed, read-only release preflight from the clean cockpit (`dev`):
   ```bash
   node scripts/release.mjs preflight
   # Emergency hotfix:
   node scripts/release.mjs preflight --hotfix
   # Machine-readable report:
   node scripts/release.mjs preflight --json
   ```
   Preflight checks cockpit health (`check-repo.sh`), static/doc/tooling guards (`tsc`,
   `check-imports`, `check-vocabulary`, `check-contract-tracking`, `check-brief-usage`,
   `audit-scratch-instructions`, `check-changelog --branch dev`, optional `codegraph-check.py`),
   version inventory (`package.json` vs `package-lock.json` vs `README.md`), PR-vs-CHANGELOG
   coverage since the newest `vX.Y.Z` tag (accepting `## Unreleased` entries or valid
   `<!-- changelog-skip: #N reason -->` markers), all-cycle live `friction-disposition --check`,
   open-issue stragglers, packaging + managed-install smoke runs, and `release-audit.md` readiness.
2. **Semantic `release-audit` (mandatory for non-hotfix releases):** dispatch a read-only subagent
   with template `release-audit` (`.pi/brl-subagent/templates/release-audit.md`, `dispatch: docs`,
   `preset: project-docs`, structured `outputSchema`). Fix any reported `staleClaims`,
   `missingChangelogPrs`, or `docTargets` on `dev` (via PR) and re-run preflight until green.

### Stage 2 — Cut release branch, C3 review record, `merge-guard.sh`, and maintainer merge

1. Preview the cut with zero mutations:
   ```bash
   node scripts/release.mjs cut <X.Y.Z> --dry-run
   ```
2. Execute the deterministic cut once preflight is green and `release-audit` is complete (or pass
   `--hotfix` for emergency patches):
   ```bash
   node scripts/release.mjs cut <X.Y.Z> --audit-confirmed
   # Emergency hotfix:
   node scripts/release.mjs cut <X.Y.Z> --hotfix
   ```
   `release.mjs cut` enforces fail-closed preconditions before any mutation (clean `dev` synced
   with `origin/dev`, strict semver > current `package.json`, branch free, promotable
   `## Unreleased`, green preflight, and `--audit-confirmed` unless `--hotfix`), then:
   - cuts `release/vX.Y.Z` from `dev`;
   - runs `npm version <X.Y.Z> --no-git-tag-version`;
   - updates `README.md`'s `**Version:**` header and runs
     `node scripts/check-readme-test-count.mjs <report> --bump` + `--strict`;
   - renames `## Unreleased` → `## [X.Y.Z] - YYYY-MM-DD` in `CHANGELOG.md` (rename, never insert)
     and strips all `<!-- changelog-skip: ... -->` comments;
   - runs `node scripts/check-changelog.mjs --branch main`;
   - commits `chore: bump version to <X.Y.Z>` containing **only** `package.json`,
     `package-lock.json`, `README.md`, and `CHANGELOG.md`;
   - captures the suite report for the bump commit, emits `pr-evidence --base main`, pushes
     `release/vX.Y.Z`, and opens the release PR targeting `main` with `Fixes #N` only for genuinely
     still-open cycle issues;
   - **stops strictly before PR merge.**
3. Write the C3 review record for the release PR and run the base-aware merge gate from the cockpit:
   ```bash
   node scripts/review-record.mjs --pr <n> --verdict approve --head <bump-sha> --risk C3 --findings -
   bash .pi/skills/worktree/merge-guard.sh <n> <review-record-path>
   ```
   `merge-guard.sh` automatically checks `pr-evidence` against `main` while measuring
   `check-test-budget.mjs --flow` against `dev` (`dev...HEAD`).
4. **Maintainer merges** the release PR into `main` using a **true merge commit** (never squash).

### Stage 3 — Post-merge automation, polish draft notes, and `HANDOFF.md`

1. Switch back to clean `dev` and run the idempotent, resumable post-merge command:
   ```bash
   node scripts/release.mjs post-merge <X.Y.Z> --dry-run
   node scripts/release.mjs post-merge <X.Y.Z>
   ```
   `post-merge` verifies `origin/main` is a true merge commit (2+ parents, refusing squash/bump
   commits), fast-forwards `dev` to `origin/main` and pushes (no-op if already done), re-opens an
   empty `## Unreleased` section on `dev` in its own commit and pushes (no-op if already present),
   tags `vX.Y.Z` on `<merge>` (never the bump commit; no-op if already on `<merge>`, fail closed if
   elsewhere) and pushes the tag, scaffolds v3.0.0-structured release notes (or reads
   `--notes-file <path>`), creates a GitHub **DRAFT** release (`--draft --target <merge>`; no-op if
   the draft already exists on `<merge>`), and prints the exact `<merge>` and `<reopen>` SHAs.
   If interrupted mid-step, re-running `post-merge <X.Y.Z>` safely resumes from the next unfinished
   step.
2. **Polish the GitHub draft release notes** to satisfy the v3.0.0 release-notes structure contract
   below (never publish raw `CHANGELOG.md` prose). You can also scaffold standalone notes at any
   time with:
   ```bash
   node scripts/release.mjs notes <X.Y.Z>
   node scripts/release.mjs notes <X.Y.Z> --out <file>
   ```
3. **Update `.development/HANDOFF.md` and `.development/handoff/state.md`** in a handoff-only commit
   on `dev` (`post-merge` intentionally never mutates `HANDOFF.md`). Capture the suite report on
   `dev` if needed, record the `<merge>` / `<reopen>` state and release checkpoint, verify with:
   ```bash
   node scripts/handoff-verify.mjs
   ```
   and push `dev` in the same turn.
4. **CodeGraph:** no release-time refresh step — the structural index tracks the cockpit (`dev`) and
   is refreshed at `dev` merges via `codegraph-refresh.sh`.

### Stage 4 — Maintainer publishes draft & approves npm 2FA staging

1. Tell the maintainer the draft release URL and `<merge>` SHA.
2. **Maintainer reviews and publishes** the GitHub draft release manually — never automated.
   Publishing triggers `.github/workflows/publish.yml` (OIDC trusted publishing with staged
   packages).
3. **Maintainer approves the staged package with 2FA** at npmjs.com → package → Staged Packages.
   Publishing on GitHub alone does not put the version live; the npm 2FA staging approval does.

### Stage 5 — Maintainer switches install & runs `/reload` (never automated)

**Only after npm staging approval** (switching earlier reverts the running extension to the previous
published version):

```bash
# If the local-path dev toggle (../worktree/references/local-development.md) was active:
pi remove /abs/path/to/brl-subagent-dev
pi install npm:brl-subagent

# Standard update for the published install:
pi update --extensions
# Then run /reload in Pi (always user-triggered — never automated).
```

Never leave both a local-path install and `npm:brl-subagent` loaded at the same time.

Log any release-ceremony friction in `.development/FRICTION_LOG.md` as it happens (ceremony friction
belongs to the next cycle; product defects surfaced in closed-cycle work are post-close findings on
the closed cycle).

## Canonical v3.0.0 release-notes structure contract

GitHub release notes are user-facing summaries — **never paste raw `CHANGELOG.md` prose**. Every
draft release follows the canonical `v3.0.0` structure:

```markdown
## vX.Y.Z — <short release title>

<1–2 sentence overview naming the headline release theme and notable follow-ups.>

### Added

- **<Feature name> (<key param/API>, ADR/issue).** Concise user-facing summary of what it unlocks
  and how it composes with existing modes.

### Changed

- **<Behavior or compatibility change>.** What changed, default posture, and whether existing
  callers keep their behavior.

### Fixed

- **<Bug or reliability fix> (#issue, PR #pr).** Concise root-cause and visible outcome.

### Upgrading

`pi update --extensions`. <Explicit migration guidance, or "No migration is required for existing
callers.">
```

- Omit an empty `Added` / `Changed` / `Fixed` subsection only during human polish before publishing;
  `scripts/release.mjs notes` and `post-merge` always emit all four headings as the structural
  scaffold.
- Keep `### Upgrading` concrete and always lead with `` `pi update --extensions`. ``.
