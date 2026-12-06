# Spec — Issue #655: Remove Jev from the dev process (`jev-removal`)

- **Base:** `dev @ 0ac9f12` · **Branch:** `fix/655-jev-removal` · **Date:** 2026-12-06
- **Objective:** Complete removal of Jev from the dev process (**Tier B + Tier C**): pre-dispatch refusal, `noJev`, merge-gate checks `(e)`/`(f)`, provenance/recheck machinery, CI steps, ritual docs, project-local `${jev}` slots, and a superseding ADR 0030.
- **Hard constraints (untouched):** signed-brief contract, mandatory `dispatch: impl` header, `brl-subagent.processChecks`, worktree guard (`backgroundGuard`), `handoff-verify` + handoff index format, review gate `(a)`/`(b)`/`(c)`/`(d)`/`(g)`, test-budget flow + reachability floor, docs guards (`docs-arch`, `docs-decisions`), `.development/FRICTION_LOG.md` rows 243–252, and `AGENT.md`, `README.md`, `GLOSSARY.md`, shipped `templates/`, shipped `presets/`.

## Recon

```
## Recon (Rule 13 — codegraph @ 0ac9f12)
- target: `src/validate.ts` (file: src/validate.ts)
- impact(validate.ts, depth 2):
  - 52 affected symbols across 52 files
  - files: src/validate.ts, src/__tests__/background-fan-out.test.ts, src/__tests__/background-session-persistence.test.ts, src/__tests__/dispatch-header-gate.test.ts, src/__tests__/dispatch-line.test.ts, src/__tests__/dispatch-preflight.test.ts, src/__tests__/empty-tools-442.test.ts, src/__tests__/integration.test.ts …
- affected(src/validate.ts):
  - 74 test file(s)
  - src/__tests__/boot-recovery-factory.test.ts
  - src/__tests__/boot-recovery-import-failure-546.test.ts
  - src/__tests__/mode-runners-boundary.test.ts
  - src/__tests__/recovery-boot-notice.test.ts
  - src/__tests__/recovery-retry-after-boot.test.ts
  - src/__tests__/recovery-surface.test.ts
  - src/__tests__/recovery-visibility-bridge.test.ts
  - src/__tests__/recovery.test.ts
  - src/__tests__/run-registry.test.ts
  - src/__tests__/session-manager.test.ts
- grep delta: 83 raw hits for `validate` (incl. comments/strings) — record what grep added or the graph missed

## Recon (Rule 13 — codegraph @ 0ac9f12)
- target: `parseDispatchLine`
- callers(parseDispatchLine):
  - 3 caller(s)
  - src/validate.ts:437 (validatePreTask)
  - src/validate.ts:1 (validate.ts)
  - src/__tests__/dispatch-line.test.ts:1 (dispatch-line.test.ts)
- impact(parseDispatchLine, depth 2):
  - 24 affected symbols across 17 files
  - files: src/dispatch-line.ts, src/__tests__/dispatch-line.test.ts, src/validate.ts, src/__tests__/empty-tools-442.test.ts, src/__tests__/integration.test.ts, src/__tests__/project-flags.test.ts, src/__tests__/validate.test.ts, src/__tests__/dispatch-header-gate.test.ts …
- grep delta: 19 raw hits for `parseDispatchLine` (incl. comments/strings) — record what grep added or the graph missed

## Recon (Rule 13 — codegraph @ 0ac9f12)
- target: `noJev`
- callers(noJev): 0 caller(s)
- impact(noJev, depth 2): 2 affected symbols across 2 files — src/prelude.ts, src/validate.ts
- grep delta: 91 raw hits for `noJev` (incl. comments/strings) — record what grep added or the graph missed

## Recon (Rule 13 — codegraph @ 0ac9f12)
- target: `matchRow`
- callers(matchRow):
  - 6 caller(s)
  - scripts/review-record.mjs:320 (resolveRecheckLine)
  - .pi/skills/worktree/jev-check.mjs:540 (reportMatchRow)
  - scripts/review-record.mjs:490 (bindProvenanceRow)
  - .pi/skills/worktree/jev-check.mjs:1 (jev-check.mjs)
  - scripts/review-record.mjs:1 (review-record.mjs)
  - scripts/__tests__/provenance-ledger.test.ts:1 (provenance-ledger.test.ts)
- impact(matchRow, depth 2): 11 affected symbols across 5 files — scripts/lib/provenance-ledger.mjs, scripts/__tests__/provenance-ledger.test.ts, scripts/review-record.mjs, .pi/skills/worktree/jev-check.mjs, scripts/__tests__/review-record.test.ts
- grep delta: 0 raw hits for `matchRow` (incl. comments/strings)
```

### Recon reconciliation & graph gaps (`git grep` @ `0ac9f12`)
- **`noJev` gap (0 graph callers vs 91 `.ts` + 1 `.json` hits):** `git grep -c noJev -- src/` accounts for all 91 `.ts` hits across 11 prod files (`validate.ts:12`, `background-pipeline.ts:4`, `mode-prologue.ts:4`, `prelude.ts:4`, `history.ts:3`, `index.ts:3`, `mode-runners.ts:3`, `delegate-handler.ts:2`, `params.ts:1`, `schema.ts:1`, `terminal-notifier.ts:1`) and 4 test files (`dispatch-line.test.ts:31`, `dispatch-line-enforcement.test.ts:18`, `retry-pins.test.ts:2`, `s6-seams.test.ts:2`), **plus** `src/__tests__/fixtures/registration-surface-876bb5d.json:1` (invisible to `recon.sh --grep`'s `--include='*.ts'`).
- **`parseDispatchLine` delta (19 hits = exact match):** `src/dispatch-line.ts:1`, `src/validate.ts:2`, `src/__tests__/dispatch-line.test.ts:16`.
- **`matchRow` / `provenance-ledger.mjs` gap (0 `recon.sh --grep` hits):** `recon.sh:194` greps `src/` only, so `scripts/` and `.pi/` return 0. Running `git grep -c provenance-ledger -- scripts/ .pi/` adds **two callers `matchRow` missed**: `scripts/loop-state.mjs:47` (imports `parseProvenanceLog`, `StructuralError` for §4) and `.pi/skills/worktree/__tests__/script-guards.test.ts:87` (copies `provenance-ledger.mjs` into scratch and asserts CI's `JEV_STEP`).
- **Hidden repo-wide couplings (`git grep` outside `src/`):** (1) **`.pi/brl-subagent/`** (tracked project-local contract, NOT shipped `templates/`/`presets/`): all 5 templates carry `${jev}` on line 9; `project-reviewer.md`, `adversarial-review.md`, `focused-review.md` instruct `jev-recheck:` + `--log`. (2) **`.development/FRICTION_DISPOSITIONS.md:35,73`** point `accepted →` at `jev-advisory.md` and `review-dispatch.md` (`friction-disposition.test.ts` Case 15 checks row 35 on disk!). (3) **`scripts/__tests__/process-notes-562.test.ts`** reads `jev-advisory.md` directly. (4) **`scripts/__tests__/test-budget.test.ts:935,993`** pin `src 66/66` and `SKILLS_SOURCE_LOC = 9829`. (5) **`.pi/skills/worktree/run.sh:467–498`** replays `s4-no-recheck.md` and `recheck-592.log` (`risk-weaker-than-recheck`).

## Measured surface (re-confirmed 2026-12-06 @ `0ac9f12`)

Reproduced by:
```bash
wc -l src/dispatch-line.ts src/__tests__/dispatch-line*.test.ts .pi/skills/worktree/{jev-check.mjs,merge-guard.sh,run.sh,references/jev-advisory.md} scripts/{review-record.mjs,loop-state.mjs,verify-dispatch-header.mjs,lib/provenance-ledger.mjs,lib/record-fields.mjs,__tests__/provenance-ledger.test.ts} .pi/skills/worktree/__tests__/provenance-match-row.test.ts .development/investigations/jev-calibration-log.md
git grep -inE 'jev|noJev|dispatch-line|parseDispatchLine' -- 'src/' ':!src/__tests__/' | wc -l # 75 lines / 14 files (use cut -d: -f1 | sort -u | wc -l)
```

| Layer | Re-confirmed contents | Measured @ `0ac9f12` | Delta vs `81a80be` (issue #655) |
|---|---|---|---|
| Pre-dispatch (`src/` prod) | `dispatch-line.ts` (144) + `validate.ts`, `dispatch-header.ts`, `project-flags.ts`, `index.ts`, `schema.ts`, `params.ts`, `prelude.ts`, `mode-prologue.ts`, `history.ts`, `mode-runners.ts`, `delegate-handler.ts`, `background-pipeline.ts`, `terminal-notifier.ts` | 75 match lines / 14 files (+144 LOC deleted module) | +3 lines / +1 file (`dispatch-header.ts` `BLOCK_LINE_RE`, `project-flags.ts`, `index.ts` counted) |
| Pre-dispatch (`src/__tests__/`) | `dispatch-line.test.ts` (382), `dispatch-line-enforcement.test.ts` (723), `registration-surface-876bb5d.json` + 11 test files | 163 match lines / 14 files (+1,105 LOC deleted tests) | +11 lines (fixture + `dispatch-header*` + `runtime-vocabulary`) |
| Merge gate + recorder + resume | `merge-guard.sh` (1,594), `review-record.mjs` (780), `record-fields.mjs` (564), `provenance-ledger.mjs` (275), `loop-state.mjs` (704), `verify-dispatch-header.mjs` (529), `run.sh` (520) | 117 lines / 5 `scripts/` prod + 107 lines / 16 `scripts/__tests__/` (incl. 8 `review-logs/` fixtures) | `loop-state.mjs` §4 & `run.sh` U1 newly surfaced; core LOC unchanged |
| Tool + script tests | `.pi/skills/worktree/jev-check.mjs` (3,767), `provenance-ledger.test.ts` (241), `provenance-match-row.test.ts` (175), `script-guards.test.ts` (7 hits) | 3,767 + 416 = 4,183 LOC deleted | Unchanged; `script-guards.test.ts` newly surfaced |
| CI | `.github/workflows/ci.yml:83–87` (`jev-check --selftest`, `jev-check --ledger`) | 2 steps (4 lines) | Unchanged |
| Project-local contract | `.pi/brl-subagent/presets/project-reviewer.md` + 5 templates (`adversarial-review`, `focused-review`, `plan-critique`, `debug-task`, `design-proposal`) | 19 lines / 6 files | **Missed in issue** (shipped `templates/`/`presets/` are 0; `.pi/brl-subagent/` is tracked) |
| Docs / ritual / handoff | `SKILL.md` (36), `jev-advisory.md` (443), `review-dispatch.md` (28), `rule-notes.md` (5), `sprint-end-ritual.md` (2), `HANDOFF.md` (4), `handoff/invariants.md` (2), `FRICTION_DISPOSITIONS.md` (rows 35, 73), `process-notes-562.test.ts` (12) | 153 skills-doc lines / 5 files + 443 deleted + 13 handoff + 12 test | `process-notes-562.test.ts` & `FRICTION_DISPOSITIONS.md` newly surfaced |
| ADRs | `0018`, `0019`, `0020`, `0025` + `README.md` (`0022` is **collateral** — only cites 0018 in metadata; no Jev logic) | 4 affected + index (29 → 30) | Confirmed `0022` NOT superseded |

## Tier decision: Tier B + Tier C

**Choose Tier B + Tier C** (complete removal of requirement, machinery, CI, ritual, and ADRs). **No hard blockers found.**
- **Why not Tier A:** keeping `jev-check.mjs` (3,767 LOC) and `provenance-ledger.mjs` (275 LOC) on disk still forces every review-record / merge-guard entanglement edit while preserving ~4,500 LOC of dead tooling, CI steps, and `script-guards`/`test-budget` pins.
- **`noJev` API reading (Entanglement #3, re-confirmed):** `package.json` publishes `src/` verbatim, so `noJev` is in the shipped `delegate_task` schema. It is dev-only behind `processChecks` (ADR 0019), never documented in `AGENT.md`/`README.md`, and has zero external callers. Removal is a **C2 plumbing change + `CHANGELOG.md` line**, not a semver break.
- **Local gitignored files (Entanglement #6):** `.pi/jev-dispatch-exceptions.txt` (6.5 KB), `.pi/jev-lines.log` (60 KB), `.pi/jev-outcomes.log` (16 KB) exist only in the cockpit (covered by `.pi/*`). Leave untouched in cockpit until Unit 1 merges (cockpit's old gate reads them for Unit 1's own merge), then delete locally. **Never** copy `.pi/jev-lines.log` into the tracked repo. `.development/investigations/jev-calibration-log.md` (140 LOC) stays as historical archive once its CI step is removed.

## Unit split (2 PRs, 1 unit per PR)

### Unit 1 (PR 1) — Remove Jev pre-dispatch, `noJev`, gate `(e)`/`(f)`, machinery & CI — **Risk class: C1**
- **Why C1:** modifies `merge-guard.sh` (merge gate), `scripts/review-record.mjs` (lock/verify/check), and `scripts/lib/record-fields.mjs` (gate field parity). `src/` removal is C2; higher class wins.
- **Bootstrapping (Entanglement #2):** merges gated by the cockpit's existing `merge-guard.sh` **(a)–(g) including (e)/(f)** (conductor runs the final Jev classification + `recheck-<pr>`). Rule 6 release checkpoint triggers after merge because `src/` changed (user `/reload` or release).
- **Files deleted (13):** `src/dispatch-line.ts` (−144), `src/__tests__/dispatch-line.test.ts` (−382), `src/__tests__/dispatch-line-enforcement.test.ts` (−723), `.pi/skills/worktree/jev-check.mjs` (−3,767), `scripts/lib/provenance-ledger.mjs` (−275), `scripts/__tests__/provenance-ledger.test.ts` (−241), `.pi/skills/worktree/__tests__/provenance-match-row.test.ts` (−175), `scripts/__tests__/fixtures/review-logs/*` (8 files, −40).
- **`src/` edits (13 prod + 12 test/fixture):**
  - `src/validate.ts`: drop `dispatch-line` import, `ValidateConfig.noJev`, `COERCED_PRIMITIVE_RE`/`NoJevVerdict`/`readNoJevReason`, and the `parseDispatchLine` block inside `if (isProcessChecksEnabled(config.cwd))` — **`checkDispatchHeader` stays intact**.
  - `src/dispatch-header.ts`: narrow `BLOCK_LINE_RE` to `/^(dispatch|brief):/` and drop `jev:` from line 170 error text. **A1:** a task leading with `jev: ...` before `dispatch:` now has an empty header block and is refused naming the dispatch header, with no `jev` string in the refusal text — pinned by a dedicated test row in `dispatch-header.test.ts`.
  - `src/schema.ts`, `src/params.ts`, `src/prelude.ts`, `src/mode-prologue.ts`, `src/history.ts`, `src/mode-runners.ts` (×3), `src/delegate-handler.ts`, `src/background-pipeline.ts` (×2), `src/terminal-notifier.ts`, `src/index.ts`, `src/project-flags.ts` (comment only): remove `noJev` plumbing/types/comments.
  - `src/__tests__/`: update `fixtures/registration-surface-876bb5d.json` (drop `noJev`), `retry-pins.test.ts:439` (drop `"noJev"`), `runtime-vocabulary.test.ts:74–79` (drop `src/dispatch-line.ts|worktree` allowlist), `project-flags.test.ts:118` (assert `missing dispatch header`), `s6-seams.test.ts:697,746` (drop `noJev`), `thinking-level-443.test.ts:480`, `dispatch-header.test.ts` + `dispatch-header-gate.test.ts` (replace T13 Jev test with negative control: opted-in dispatch with `dispatch: probe` and **no `jev:` line** passes), `unit-pre-pass.test.ts`, `dispatch-preflight.test.ts`, `resolve-params.test.ts`, `background-pipeline-boundary.test.ts` (strip Jev fixtures/comments).
  - `scripts/verify-dispatch-header.mjs`: strip `const JEV` from all cases.
- **Gate / review-record / tooling / CI edits (Entanglement #1):**
  - `scripts/lib/record-fields.mjs`: drop `FIELD.recheck`, `RECHECK_RE`, `recheckRisk`, `recheckProblems`, `recheck`/`recheckRisk` from `parseRecord`, `missing-recheck`/`malformed-recheck`/`risk-weaker-than-recheck` from `checkRecord`, `recheck` from `validateSpec`/`canonicalSpec`/`renderRecord`, `findings-overshadows-recheck` from `verifyRendered`. **Keep** `FIELD.risk` (`Risk class: C1|C2|C3`), `RISK_CLASSES`, `RISK_RANK`, `missing-risk`/`malformed-risk`, `findings-overshadows-risk`, and all `(b)/(c)/(d)`/`--verify` rules.
  - `scripts/review-record.mjs`: drop `provenance-ledger.mjs` import (inline 3-line `describe(error)`), `DEFAULT_LEDGER`, `resolveLedgerPath`, `resolveRecheckLine`, `bindProvenanceRow`, `--log`, `--shape-only`, `--recheck` branch, `spec.recheck`/`spec.log`, `prior.recheck`/`line-mismatch`, recheck stderr line, `--provenance` hint. Update `USAGE`/`CHECK_USAGE`. **Keep** `--pr`, `--verdict`, `--head`, `--risk`, `--findings`, `--conductor-verified`, `--out`, `--new-head`, `--check`, `--verify`, `--break-lock`, atomic replace & private-root locking intact.
  - `.pi/skills/worktree/merge-guard.sh`: update header/`usage()` (keep `(a)`, `(b)`, `(c)`, `(d)`, `(g)`; note `(e)`/`(f)` retired in #655); remove `JEV_LOG*`, `JEV_PROVENANCE*`, `record_recheck`, `RE_RECHECK`, `PROVENANCE_READER_FAILURE`, `provenance_has_recheck`, `recheck_decision`, `check_recheck`, `check_dispatch_audit`, `--provenance`, `--shape-only`, and their `run_guard`/`run_record_check` calls; **A3:** check `Risk class: C1|C2|C3` inside `check_record` for full-gate parity with `--check-record` (with a failing fixture omitting `Risk class:` asserting full-gate `check_record` fails naming `Risk class`, and a mutant removing `record_risk` from `check_record` that reddens that case); update `--selftest` (remove lines 1132–1228 `(f)` block; update `--check-record` cases to test `malformed-risk`/`missing-verdict`; update offline `run_guard` case to assert `(a)/(b)/(c)/(d)/(g)` present and `(e)/(f)` absent).
  - `scripts/loop-state.mjs`: drop `provenance-ledger.mjs` import, `sectionLedger` (§4), `--last` flag; renumber to 5 sections (`1. dev tip`, `2. open PRs`, `3. worktrees`, `4. bank/review artifacts`, `5. handoff`).
  - `.pi/skills/worktree/run.sh`: remove `s4-no-recheck` from U1 failing-fixture loop (keep `s5-fused-fields` & `s6-findings-bank`); replace U1 `risk-weaker CLI` (`:492–498`) with a `review-record.mjs` refusal case (`findings-overshadows-verdict` → exit 1).
  - `.pi/skills/worktree/sprint-metrics.py`: annotate `"missing jev dispatch line"` (`:211`) with `# historical — reads session logs written before #655`; switch selftest `REFUSAL_TEXT` (`:625`) to `"missing dispatch header: ..."`.
  - `.github/workflows/ci.yml`: delete lines 83–87 (`jev-check --selftest` & `jev-check --ledger`).
  - **Tests & docs-guard pins moving in Unit 1:**
    - `scripts/__tests__/review-record.test.ts`: remove `describe("...RESOLVED from the ledger (#596)")` (U1-1..U1-10 + 3 rows, lines 410–609), remove `risk-weaker-than-recheck` (`:372`), trim malformed-recheck from `:388`, flip `S4 (#484)` (`:640`) to **positive control** (`s4-no-recheck.md` now **passes** `--check` & `--verify`!), update `S5` (`:644`, expects `malformed-risk` only) and `S6` (`:648`, no `missing-recheck`), update golden record (no `jev-recheck:`), drop `--log` from all write/check calls.
    - `scripts/__tests__/loop-state.test.ts`: update 6→5 sections; drop `--last` and ledger tests (`:368,443,457,592`).
    - `.pi/skills/worktree/__tests__/script-guards.test.ts`: remove `LEDGER_MODULE_REL`, `jev-check.mjs` case, `JEV_STEP` from `SELFTEST_STEPS`.
    - `scripts/__tests__/test-budget.test.ts`: re-point `src` floor `["66","66"] → ["65","65"]` (`:935`, `scripts` stays `["18","18"]` because `floorCorpus: "top"` excludes `scripts/lib/`), re-point `SKILLS_SOURCE_LOC` (`:993`, `9829 →` measured post-edit count).
    - `.development/ARCHITECTURE.md`: run `npm run docs:arch` (drops `dispatch-line.ts` row, `66 → 65` modules).
- **Estimated Unit 1 delta:** ~+140 / −6,050 LOC across ~40 files.

### Unit 2 (PR 2) — Remove Jev ritual, docs, project-local contract, handoff invariants; add ADR 0030 & CHANGELOG — **Risk class: C3**
- **Why C3:** docs, skill references, project-local markdown templates/presets, ADR 0030, `CHANGELOG.md`, disposition ledger cleanup, and removing dead-doc assertions in `process-notes-562.test.ts`.
- **Bootstrapping (A4):** merges through the **post-pull cockpit** `merge-guard.sh` running **(a), (b), (c), (d), (g)** only (NOT ungated — gated without `(e)`/`(f)`, dogfooding the new gate). Note for Unit 1's own merge: PR 1's review record must be written by the **cockpit's** pre-change `scripts/review-record.mjs --log <abs ledger> …` (never the review worktree's copy, which deletes `--log`/`jev-recheck:`), because the cockpit's pre-pull `merge-guard.sh` still enforces `(f)`.
- **Files deleted (1):** `.pi/skills/worktree/references/jev-advisory.md` (−443).
- **Files added (1):** `.development/decisions/0030-remove-jev-from-dev-process.md` (+~65).
- **Files edited (15):**
  - `.development/decisions/README.md`: run `npm run docs:decisions` (`29 → 30` decisions).
  - `CHANGELOG.md`: `## Unreleased` entry naming removed `noJev` parameter on `delegate_task`, removed `merge-guard.sh` checks `(e)`/`(f)`, and deleted `jev-check.mjs` / `provenance-ledger.mjs`.
  - `.pi/skills/worktree/SKILL.md`: remove Rule 22, `jev-advisory.md` ref, `jev-check.mjs` script entry, Jev clauses in Lifecycle step 7, plan-critique note, Adversarial review section, `run.sh` selftest note; state explicitly that `processChecks`, `dispatch:` header, signed brief, worktree guard, `handoff-verify`, and gate `(a)`–`(d)`+`(g)` remain untouched.
  - `.pi/skills/worktree/references/review-dispatch.md`, `rule-notes.md`, `sprint-end-ritual.md`: remove Jev/`jev-recheck:`/`--log`/`--provenance`/`jev-dispatch-exceptions` prose; rewrite record contract to 3 fields (`Reviewed head:`, `Verdict:`, `Risk class:`).
  - `.pi/brl-subagent/presets/project-reviewer.md` & 5 templates (`.pi/brl-subagent/templates/{adversarial-review,focused-review,plan-critique,debug-task,design-proposal}.md`): remove `${jev}` line 9 and `jev-recheck:`/`--log` instructions.
  - `.development/HANDOFF.md` & `.development/handoff/invariants.md`: drop `(f) reads the provenance ledger…` and `.pi/jev-lines.log` clause (keep private-channel/`check-repo.sh` security invariant!).
  - `.development/FRICTION_DISPOSITIONS.md`: update rows 35 & 73 disposition cell to `stale` and append `→ #655 ADR 0030 (2026-12-06) deleted jev-advisory.md` / `→ #655 ADR 0030 (2026-12-06) removed jev-recheck heading` to their evidence cells; `FRICTION_LOG.md` untouched.
  - `.development/investigations/jev-calibration-log.md`: add two-line archive banner (`Archived: Jev was removed from the dev process in #655 (ADR 0030). This file records dispatches 2026-10 to 2026-12 and is read by nothing.`).
  - `scripts/__tests__/process-notes-562.test.ts`: remove `ADVISORY`/`JEV_HEADING`/`jevNoteFindings` tests; keep `ghNoteFindings` tests intact.
- **Estimated Unit 2 delta:** ~+130 / −700 LOC across 17 files.

## Evidence rows (command · pass state · fail state · negative control)

| Unit | Claim | Command | Pass state | Fail state (and negative control / mutant) |
|---|---|---|---|---|
| U1 | Opted-in dispatch without `jev:` is accepted; `dispatch:` header still enforced; leading `jev:` refused as missing header (A1) | `node scripts/require-executed.mjs -- npx vitest run src/__tests__/dispatch-header.test.ts src/__tests__/dispatch-header-gate.test.ts src/__tests__/project-flags.test.ts` | Exit 0; `>0` executed; `dispatch: probe` with no `jev:` returns `valid: true`; `jev: medium (0.7) · C2 · worktree y\ndispatch: impl` refused naming dispatch header with zero `jev` in refusal text | Exit 1; **neg control:** same `dispatch: probe` (no `jev:`) **fails** on `0ac9f12` with `missing Jev dispatch line`; `jev: ...\ndispatch: impl` parsed non-empty header on `0ac9f12`. **Mutant:** remove `checkDispatchHeader` call in `validate.ts` → kills `dispatch-header-gate.test.ts` |
| U1 | `noJev`, `parseDispatchLine` & `dispatch-line` gone from `src/` & schema (repaired — `spec-evidence-cannot-fail` fix: previous `\|` under `-E` matched a literal pipe and could never fail) | Per-term check (below, no `-E` pipe escape) + `npx tsc --noEmit` + `node scripts/require-executed.mjs -- npx vitest run src/__tests__/registration-surface.test.ts src/__tests__/retry-pins.test.ts` | Per-term counts at `d6d3033`: `noJev all=0 prod=0`, `parseDispatchLine all=0 prod=0`, `dispatch-line all=1 prod=0` (sole hit: `src/__tests__/import-convention.test.ts:42` pin-history comment); `tsc` exit 0; vitest exit 0 (`>0` executed) | Any `prod > 0`, any `noJev`/`parseDispatchLine` hit in `src/`, any non-comment `dispatch-line` hit, or schema drift fails `registration-surface.test.ts`. **Old-tree control (`0ac9f12`):** same loop prints `noJev all=95 prod=41`, `parseDispatchLine all=19 prod=3`, `dispatch-line all=9 prod=5` |
| U1 | Record without `jev-recheck:` writes, checks, verifies, locks, closes | `node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/review-record.test.ts` | Exit 0; `>0` executed; `s4-no-recheck.md` passes `--check` & `--verify`; lock/supersede/`--break-lock` pass | Exit 1; **neg control:** `s4-no-recheck.md` **fails** on `0ac9f12` (`missing-recheck`). **Mutant:** drop `missing-risk` check in `record-fields.mjs:checkRecord` (reached on every call) → kills `s5-fused-fields` & malformed-risk tests |
| U1 | `merge-guard` runs `(a)`–`(d)`+`(g)` without `(e)`/`(f)` + full-gate `Risk class:` parity (A3); `run.sh` & `sprint-metrics` green | `bash .pi/skills/worktree/merge-guard.sh --selftest && bash .pi/skills/worktree/run.sh --selftest && python3 .pi/skills/worktree/sprint-metrics.py --selftest` | All 3 exit 0; offline `run_guard` prints `(a)/(b)/(c)/(d)/(g)` and **never** `(e)`/`(f)`; full-gate `check_record` fails on missing/malformed `Risk class:` naming `Risk class` | Any case fails (exit 1); **neg control:** record omitting `Risk class:` fails full-gate `check_record`. **Mutant (A3):** delete `record_risk` read in `merge-guard.sh:check_record` → reddens the missing-`Risk class:` selftest case |
| U1 | `loop-state` (5 sections), `verify-dispatch-header`, `script-guards`, `docs:arch`, `test-budget` green | `node scripts/verify-dispatch-header.mjs --all && node scripts/docs-arch.mjs && node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/loop-state.test.ts .pi/skills/worktree/__tests__/script-guards.test.ts scripts/__tests__/test-budget.test.ts` | All exit 0; `docs-arch` prints `65 modules`; `test-budget` prints `src 65/65, scripts 18/18` | Exit 1/2 if any deleted module/CI step is still referenced or pins lag |
| U1 | Full suite + CI checks + flow budget | `node scripts/suite-report.mjs --capture && node scripts/check-test-budget.mjs <report> && node scripts/check-imports.mjs && node scripts/check-vocabulary.mjs` | Exit 0 across all; DoD #5 test-dir grep classifies 0 Unit-1 live assertions (see §Evidence audit below) | Any non-zero exit, or any class `(c)` live Jev assertion outside Unit 2's `process-notes-562.test.ts` |
| U2 | ADR 0030 indexed, `FRICTION_DISPOSITIONS`, `process-notes-562`, scratch & contract guards green | `node scripts/docs-decisions.mjs && node scripts/audit-scratch-instructions.mjs && node scripts/check-contract-tracking.mjs && node scripts/check-vocabulary.mjs && node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/friction-disposition.test.ts scripts/__tests__/process-notes-562.test.ts` | All exit 0; `docs-decisions` prints `30 decisions`; Case 15 exits 0 | Exit 1 if `FRICTION_DISPOSITIONS.md:35` still points to deleted `jev-advisory.md` (**neg control:** deleting `jev-advisory.md` without updating row 35 reddens Case 15!) |
| U2 | Tracked templates render with no `jev` param | `node -e` calling `resolveTemplate` on all 5 `.pi/brl-subagent/templates/*.md` with no `jev` param | All 5 resolve with `ok: true` and no unresolved `${jev}` | Refused / unresolved `${jev}` (**neg control:** on `0ac9f12`, all 5 contain `${jev}` on line 9) |
| U2 | Post-Unit-1 `merge-guard` clears Unit 2 without `(e)`/`(f)` | `bash .pi/skills/worktree/merge-guard.sh <pr2> <record>` (from cockpit after Unit 1 lands) | Exit 0; prints `(a)/(b)/(c)/(d)/(g)` only, zero `(e)`/`(f)` | Exit 1/2 if any Jev path remains in cockpit gate |

### Evidence audit commands (repaired against `spec-evidence-cannot-fail`, `d6d3033`)

**1. Per-term `src/` removal check (replaces vacuous `\|` under `-E`):**
```bash
for t in noJev parseDispatchLine dispatch-line; do
  printf '%-18s all=%s prod=%s\n' "$t" \
    "$(git grep -n -i -- "$t" -- src/ | wc -l)" \
    "$(git grep -n -i -- "$t" -- 'src/' ':!src/__tests__/' | wc -l)"
done
```
- **Pass (`d6d3033`):** `noJev all=0 prod=0` · `parseDispatchLine all=0 prod=0` · `dispatch-line all=1 prod=0` (`src/__tests__/import-convention.test.ts:42` pin-history comment).
- **Fail / old-tree control (`0ac9f12`):** any `prod > 0`, any `noJev`/`parseDispatchLine` hit, or any non-comment `dispatch-line` hit; on `0ac9f12` prints `noJev all=95 prod=41`, `parseDispatchLine all=19 prod=3`, `dispatch-line all=9 prod=5`.

**2. Test-directory Jev audit (DoD #5 — enumerates all hits instead of claiming `= 0`):**
```bash
git grep -inE 'jev|recheck|provenance-ledger' -- src/__tests__/ scripts/__tests__/ .pi/skills/worktree/__tests__/
```
Measured at `d6d3033`: **31 lines across 7 files** (old-tree control `0ac9f12`: **288 lines across 31 files**):
- **(a) Negative controls asserting *absence* of Jev / `jev-recheck:` — 6 lines / 2 files:** `src/__tests__/dispatch-header.test.ts:51,52,56` (3 lines, A1 leading-`jev:` refused with zero `jev` in refusal text); `scripts/__tests__/review-record.test.ts:412,413,414` (3 lines, S4 passes `--check` & `--verify` with no `jev-recheck:`).
- **(b) Fixture content & historical comments — 13 lines / 5 files:** `scripts/__tests__/fixtures/review-records/s4-no-recheck.md:4,5` (2), `s5-fused-fields.md:4,6,16` (3), `s6-findings-bank.md:4,5,16` (3); `scripts/__tests__/review-record.test.ts:6` (1); `scripts/__tests__/test-budget.test.ts:967,968,973,995` (4).
- **(c) Live assertions that must die — 12 lines / 1 file (0 Unit 1 defects; 12 deferred to Unit 2):** `scripts/__tests__/process-notes-562.test.ts:7,21,22,54,55,56,57,80,81,94,95,102` (asserts `.pi/skills/worktree/references/jev-advisory.md`, deleted in Unit 2). **Unit 1 pass:** class `(c) = 0` outside `process-notes-562.test.ts`. **Unit 2 pass:** class `(c) = 0` everywhere (19 lines / 6 files remaining, all class `(a)`/`(b)`). **Fail:** any unclassified hit, any Unit-1 class `(c)` hit, or any class `(c)` hit post-Unit-2.

## Blast radius / what could go wrong

- **Dead `noJev` / schema snapshot drift:** leaving `noJev` in `registration-surface-876bb5d.json`, `retry-pins.test.ts`, or `params.ts` breaks registration/retry pins or leaves a dead schema param. Mitigated by `git grep -i noJev -- src/` = 0 hits + full `tsc` + vitest.
- **Orphan imports after deleting `provenance-ledger.mjs`:** `review-record.mjs` imports `describe` from it and `loop-state.mjs` imports `parseProvenanceLog`/`StructuralError` from it. Both are explicitly addressed in Unit 1 and covered by their test suites.
- **Record contract regression:** stripping `jev-recheck:` must NOT weaken `(b)` PR, `(c)` verdict, `(d)` reviewed-head/marker evidence, `Risk class:`, atomic replace, or lock recovery. Verified by `review-record.test.ts` + `merge-guard.sh --selftest`.
- **Gate silent skip:** removing `(e)`/`(f)` must not disturb `(a)/(b)/(c)/(d)/(g)` or `FAIL_REASONS` aggregation. Verified by offline `run_guard` selftest + mutant.
- **Hidden guard failures:** `script-guards.test.ts` (asserts CI `JEV_STEP`), `test-budget.test.ts` (`src 66/66`, `SKILLS_SOURCE_LOC = 9829`), `friction-disposition.test.ts` Case 15 (`FRICTION_DISPOSITIONS.md:35`), `process-notes-562.test.ts` (`jev-advisory.md`), and `.pi/brl-subagent/templates/*.md` (`${jev}` slot). Every one is mapped into its unit.
- **Leak risk:** `.pi/jev-lines.log` must never be copied into the tracked tree; `.pi/*` in `.gitignore` stays untouched.

## Test-budget estimate

Flow rule: `allowance = 120 + 2 × max(Δsource, 0)` per surface (`src`, `scripts`, `skills`).
- **Unit 1:** `src` Δsource ≈ −210, Δtest ≈ −1,080 (allowance 120 → **within**); `scripts` Δsource ≈ −450, Δtest ≈ −520 (allowance 120 → **within**); `skills` Δsource ≈ −4,000, Δtest ≈ −175 (allowance 120 → **within**).
- **Unit 2:** `scripts` Δsource = 0, Δtest ≈ −40 (allowance 120 → **within**); `src`/`skills` Δtest = 0 (**within**). No `Test budget:` override required on either PR.

## Docs plan

- **`.development/ARCHITECTURE.md` (Unit 1):** `npm run docs:arch` deletes `dispatch-line.ts` row (`:86`), module count `66 → 65`.
- **`.development/decisions/` (Unit 2):** add `0030-remove-jev-from-dev-process.md` (`# 0030. Remove Jev from the development process`, Status: `Accepted`, Date: `2026-12-06`, Issues: `#655`; supersedes ADR 0018 §2–§3, ADR 0020, ADR 0025; amends ADR 0019's list of `processChecks`-gated checks; notes ADR 0022 is untouched; accepted ADRs stay append-only). Must explicitly state: **A1** leading `jev:` line consequence; **A2** accepted loss (no per-dispatch Jev audit and no record of "was this dispatch ever calibrated", alongside what survives: calibration log archive + `(a)/(b)/(c)/(d)/(g)`); **A4** how the gate retires itself (PR 1's record written by the cockpit's pre-change `review-record.mjs`, PR 2 merged through the post-pull cockpit gate). Run `npm run docs:decisions` (`29 → 30`).
- **`CHANGELOG.md` (Unit 2):** `## Unreleased` bullet naming the removed `noJev` parameter on `delegate_task`, removed `merge-guard.sh` checks `(e)`/`(f)` (+ deleted `jev-check.mjs`/`provenance-ledger.mjs`), **A1** (*a brief that leads with a `jev:` line is no longer recognised as a header block; put `dispatch:` first*), and noting surviving guards are untouched.
- **`.development/HANDOFF.md` & `.development/handoff/invariants.md` (Unit 2):** drop `(f) reads the provenance ledger…` and `.pi/jev-lines.log` clause (keep private owner-channel / `check-repo.sh` security invariant). Update `handoff/state.md` (`65 modules, 30 ADRs`) during normal post-merge handoff reconciliation.
- **`.pi/skills/worktree/merge-guard.sh` (Unit 1):** update header/usage to document `(a)`–`(d)`+`(g)` only, note `(e)`/`(f)` retired by #655 / ADR 0030, drop `jev-recheck:` from record requirements.

## Definition of done (verbatim from issue #655)

1. *"A dispatch with no `jev:` line is not refused, and no option (`noJev` or otherwise) exists to escape a check that no longer exists."* — Proved by `dispatch-header-gate.test.ts` (opted-in `dispatch: probe` with no `jev:` passes; red on `0ac9f12`) + `git grep -i noJev -- src/` (0 hits) + `registration-surface.test.ts`.
2. *"`merge-guard` runs (a)–(g) without (e)/(f), and a review record without a `jev-recheck:` line verifies, locks and closes."* — Proved by `merge-guard.sh --selftest`, `review-record.test.ts` (`s4-no-recheck.md` + lock/verify/break-lock), and Unit 2 merging through cockpit `merge-guard.sh` without `(e)`/`(f)`.
3. *"No CI step runs `jev-check`; the script is either deleted or explicitly documented as unused."* — Proved by `.github/workflows/ci.yml` diff + `test ! -e .pi/skills/worktree/jev-check.mjs` + `script-guards.test.ts`.
4. *"A superseding ADR records the decision, and `CHANGELOG.md` names the removed parameter and the removed gate checks."* — Proved by `.development/decisions/0030-remove-jev-from-dev-process.md`, `node scripts/docs-decisions.mjs` (`30 decisions`), and `CHANGELOG.md` `## Unreleased`.
5. *"The suite is green, and no test asserts a Jev line, a provenance row, or a recheck binding."* — Proved by `node scripts/suite-report.mjs --capture` exit 0 + the DoD #5 test-dir grep (`git grep -inE 'jev|recheck|provenance-ledger' -- src/__tests__/ scripts/__tests__/ .pi/skills/worktree/__tests__/`): at `d6d3033` **31 lines / 7 files** = **6** class `(a)` negative controls + **13** class `(b)` fixtures/comments + **12** class `(c)` in Unit 2's `process-notes-562.test.ts` (**0** Unit-1 live assertions; drops to **0** class `(c)` after Unit 2; old-tree control `0ac9f12`: 288 lines / 31 files).

## Resolved decisions (conductor approval r2, 2026-12-06)

1. **2-unit split — approved.** Unit 1 = `src/` + gate/machinery/CI (C1); Unit 2 = docs/ritual/ADRs/templates (C3).
2. **`FRICTION_DISPOSITIONS.md` rows 35 & 73 → `stale` — approved.** Disposition cell `stale` with evidence `→ #655 ADR 0030 (2026-12-06) …` (`FRICTION_LOG.md` untouched).
3. **`Risk class:` in `merge-guard.sh` full gate — approved (A3).** Added inside `check_record` with a failing selftest fixture and a verified `record_risk`-deletion mutant.
4. **`BLOCK_LINE_RE` narrowed to `^(dispatch|brief):` — approved (A1).** Leading `jev:` refusal pinned in `dispatch-header.test.ts` and documented in ADR 0030 + `CHANGELOG.md`.
5. **Historical artifacts — approved.** `jev-calibration-log.md` gets a two-line archive banner (Unit 2); `sprint-metrics.py:211` keeps `"missing jev dispatch line"` with `# historical — reads session logs written before #655`, while its selftest `REFUSAL_TEXT` switches to `"missing dispatch header"`.
6. **Accepted loss & gate retirement (A2, A4).** Recorded in ADR 0030 (Unit 2); PR 1's review record is authored by the cockpit's pre-change `scripts/review-record.mjs`, and PR 2 merges through the post-pull cockpit gate.
