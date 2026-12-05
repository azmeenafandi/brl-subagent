# 0030. Remove Jev from the development process

- **Status:** Accepted
- **Date:** 2026-12-06
- **Issues:** #655
- **Supersedes:** ADR 0018 §2–§3 (the Jev dispatch-line pre-spawn gate and provenance log), ADR 0020 (`noJev` handler validation), and ADR 0025 (Jev level as observation, model-aware arm, outcome sidecar, and `--calibrate`).
- **Amends:** ADR 0019 — removes the Jev dispatch-line check from the list of `processChecks`-gated mechanisms; the umbrella flag stands for the durable-shape auto-switch (ADR 0018 §1 / ADR 0022 / ADR 0024), engineering-bar injection (#421), and the dispatch-header / signed-brief gate (#606). ADR 0022 is collateral (cites ADR 0018 in metadata only) and is untouched.

## Context

The Jev thinking-level classifier entered the development process as an advisory check (Rule 22) and grew into a multi-layer apparatus across `src/`, the merge gate, the review-record generator, CI, and the dispatch templates: pre-dispatch refusal (`src/dispatch-line.ts`), a `noJev` bypass parameter on `delegate_task`, a 3,767-line provenance/calibration script (`.pi/skills/worktree/jev-check.mjs`), a shared ledger reader (`scripts/lib/provenance-ledger.mjs`), merge-gate checks `(e)` and `(f)`, two CI steps, a `loop-state.mjs` ledger section, a 443-line advisory reference, and `${jev}` slots in every project-local template.

ADR 0025 had already demoted the thinking level itself to an observation because the model, not the classifier's level, dominated outcomes. What remained was a high-ceremony risk-class and provenance loop that produced recurring maintenance friction without matching defect prevention — culminating in `proof-and-resume` friction rows 245, 246 (brief prose diverging from `jev-check` / `review-record.mjs` flags) and 251 (exact-label lookup reusing a stale `recheck-<pr>` confidence across three review records while check `(f)` passed on row existence).

Tier A (keeping `jev-check.mjs` and `provenance-ledger.mjs` as optional tools while only dropping enforcement) would have preserved ~4,500 LOC of dead tooling, CI steps, and test-budget pins while still forcing every review-record and merge-guard edit. Issue #655 chose **Tier B + Tier C**: complete removal of the pre-dispatch refusal, `noJev`, merge-gate checks `(e)`/`(f)`, provenance/recheck machinery, CI steps, ritual prose, and project-local `${jev}` slots, executed in two units (Unit 1 C1 code/gate/CI removal in PR #656; Unit 2 C3 ritual/docs/contracts/ADR/CHANGELOG removal).

## Decision

### 1. Complete removal of Jev machinery and ritual

- **Pre-dispatch & schema (Unit 1, PR #656 → `7851c17`):** `src/dispatch-line.ts` and its two test suites are deleted; `noJev` is removed from `delegate_task`'s schema, params, pre-flight, mode runners, and retry/registration pins. `noJev` was dev-only behind `brl-subagent.processChecks` (ADR 0019), never documented in `AGENT.md` or `README.md`, and had zero external callers; removal is a documented plumbing change, not a semver break.
- **Merge gate, record generator, tooling & CI (Unit 1, PR #656 → `7851c17`):** `.pi/skills/worktree/jev-check.mjs`, `scripts/lib/provenance-ledger.mjs`, their tests, and the `review-logs/` fixtures are deleted. `merge-guard.sh` retires checks `(e)` and `(f)` while adding `Risk class: C1|C2|C3` parity inside `check_record` (A3). `scripts/review-record.mjs` and `scripts/lib/record-fields.mjs` drop `jev-recheck:`, `--log`, and `--shape-only`; a review record now carries three required machine-checked fields (`Reviewed head:`, `Verdict:`, `Risk class:`) plus optional `conductor-verified:` / `Superseded head:`. `scripts/loop-state.mjs` drops §4 (ledger tail) and `--last`. Both `jev-check` CI steps are removed from `.github/workflows/ci.yml`.
- **Ritual, contracts & references (Unit 2):** `.pi/skills/worktree/references/jev-advisory.md` is deleted (its normative history lives in this ADR; its operational classifier snippet is deliberately gone). Rule 22 and all Jev clauses are removed from `.pi/skills/worktree/SKILL.md` and `references/{review-dispatch,rule-notes,sprint-end-ritual}.md`. The `${jev}` slot is removed from all five tracked `.pi/brl-subagent/templates/*.md` files, and `jev-recheck:`/`--log` instructions are removed from `.pi/brl-subagent/presets/project-reviewer.md` and the two review templates. `.development/FRICTION_DISPOSITIONS.md` rows 35 and 73 transition to `stale`. Local gitignored `.pi/jev-*.log` / `.pi/jev-dispatch-exceptions.txt` files are never copied into the tracked repository.

### 2. Leading `jev:` line consequence (A1)

`src/dispatch-header.ts` narrowed `BLOCK_LINE_RE` from `/^(dispatch|brief|jev):/` to `/^(dispatch|brief):/` and removed `jev:` from the header refusal text. Consequently, a brief whose block **leads** with a `jev:` line now produces an empty header block and is refused as a **missing dispatch header** (with zero `jev` text in the refusal); `dispatch:` must be the first non-blank line. This behavior is pinned by a dedicated test in `src/__tests__/dispatch-header.test.ts`.

### 3. Accepted loss (A2)

Nothing now audits whether a pi dispatch was ever calibrated for thinking level or risk class before spawning, and nothing records a per-dispatch calibration provenance row. That is the deliberate cost of Tier B. What survives is `.development/investigations/jev-calibration-log.md` — preserved as a historical archive (with an archive banner, read by nothing) — alongside the surviving merge gate `(a)/(b)/(c)/(d)/(g)` and explicit `Risk class: C1|C2|C3` review-depth classification (Rule 10).

### 4. Gate self-retirement (A4)

Because the cockpit checkout runs the gate that merges PRs into `dev`, the gate retired itself in two steps: **the last recheck line was the one that deleted the recheck.**

1. **Unit 1 (PR #656 → `7851c17`):** merged through the cockpit's *pre-change* `merge-guard.sh` (which still enforced checks `(e)` and `(f)`). Its review record (reviewed `approve-with-nits` by `openrouter/meta/muse-ember`, C1, record sha256 `4fb730df…`) was therefore written by the cockpit's *pre-change* `scripts/review-record.mjs --log …` against the live provenance ledger.
2. **Unit 2 (this PR):** after PR #656 merged and `dev` was pulled into the cockpit, Unit 2 merges through the post-pull cockpit `merge-guard.sh` running checks `(a)`, `(b)`, `(c)`, `(d)`, `(g)` and `Risk class:` only — the dogfood run and the first PR in this repository's history to reach `dev` without a provenance check.

### 5. What survives untouched

Removing Jev does not weaken any other process or safety guardrail:

- the mandatory `dispatch:` header and signed-brief contract (`briefs/<slug>.md`, #606);
- the `brl-subagent.processChecks` umbrella flag (`src/project-flags.ts`, ADR 0019), durable-shape auto-switch and timeout drop (ADR 0018 §1, ADR 0022, ADR 0024), and engineering-bar injection (#421);
- the worktree guard and `brl-subagent.backgroundGuard` (ADR 0029);
- `handoff-verify`, the handoff index format (#607), and the private-path leak guard (`check-repo.sh`);
- `merge-guard.sh` checks `(a)` CI, `(b)` PR number, `(c)` verdict, `(d)` reviewed-head / `conductor-verified:`, `(g)` PR evidence & test-budget flow, and `Risk class: C1|C2|C3`;
- the standing maintainer PIN that plan critiques run at `thinkingLevel: "medium"` (2026-11-07);
- docs guards (`docs-arch`, `docs-decisions`), vocabulary guard, contract-tracking guard, and historical `.development/FRICTION_LOG.md` rows.

## Consequences

- Dispatches in this repository no longer require a `jev:` line and have no `noJev` escape; `dispatch:` header and signed-brief enforcement remain active.
- Review records require `Reviewed head:`, `Verdict:`, and `Risk class:` (plus optional `conductor-verified:` / `Superseded head:`), authored by `scripts/review-record.mjs` with no ledger dependency.
- ~6,000+ lines of dead tooling, tests, fixtures, CI steps, and ritual prose leave the repository, along with the recurring provenance/transcription friction class.
- Accepted ADRs 0018, 0019, 0020, and 0025 remain append-only with header markers pointing here; ADR 0022 is untouched.

## Evidence

- **Unit 1 merge:** PR #656 merged to `dev` as `7851c17` (suite green: 158 files / 3,658 tests, 65 modules).
- **Point-of-use verification (Rule 9 / issue #655 DoD #1):** after pulling `1f97758` and reloading the running dev-checkout extension, the conductor ran two live probes:
  1. `dispatch: probe` with **no** `jev:` line → **accepted**, subagent ran and returned `1f97758`/`dev`;
  2. a task with **no dispatch header at all** → **still refused** (`missing dispatch header`).
- **Archived history:** `.development/investigations/jev-calibration-log.md` (archive banner added; read by nothing) and `.development/investigations/issue-655-jev-removal-spec-2026-12-05.md`.
