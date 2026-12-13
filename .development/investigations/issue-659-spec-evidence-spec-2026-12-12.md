# Spec — Issue #659: Mechanical spec-evidence verifier (`spec-evidence`)

- **Base:** `dev @ 47686cc` · **Target branch:** `feat/659-spec-evidence` (commit this spec on the feature branch as `.development/investigations/issue-659-spec-evidence-spec-2026-12-12.md`, not on `dev`)
- **Risk class:** **C2** — adds a new CI-wired verifier under `scripts/` + `scripts/lib/`, updates the `scripts` reachability floor pin in `scripts/__tests__/test-budget.test.ts`, and updates tracked plan-critique / skill docs. Zero changes to `src/` (no Rule 6 release checkpoint or extension reload).
- **Objective:** Close `#659` (`spec-evidence` recurring twice in `#655`) mechanically by shipping `scripts/spec-evidence.mjs` + pure `scripts/lib/spec-evidence.mjs` with two layers:
  1. **Layer 1 (static spec-lint):** zero-execution lint catching vacuous grep dialects, GFM table-escaped grep patterns, bare `vitest -t` (`#591`), raw `grep | wc -l` (`#504`), and raw unverified `git grep` count claims outside a `spec-evidence` block.
  2. **Layer 2 (declarative `git grep` recomputer):** `--emit`, `--plan`, and `--check` over structured `<!-- spec-evidence:begin -->` blocks using validated `spawnSync("git", ["grep", ...])` argv (zero shell execution), enforcing both a **base-tree negative control** (`base-hits > 0` for removal claims) and **HEAD count / bucket reconciliation**.
- **Hard constraints (untouched):** `src/**`, `package.json`, `.pi/skills/worktree/merge-guard.sh`, `.development/ARCHITECTURE.md`, `.development/decisions/`, archived historical specs under `.development/investigations/*spec*.md`, `scripts/pr-evidence.mjs`, `scripts/handoff-verify.mjs`.

---

## Recon & measured baseline (`dev @ 47686cc`)

All touchpoints and controls verified directly on `dev @ 47686cc`:

| Surface / Fact | Location | Measured on `dev @ 47686cc` |
|---|---|---|
| Top-level `scripts/*.mjs` floor | `scripts/__tests__/test-budget.test.ts:948` | `19/19` (`ls -1 scripts/*.mjs \| wc -l` = `19`; `floorCorpus: "top"` in `scripts/check-test-budget.mjs:117`) |
| Shared `InputError` | `scripts/lib/handoff-claims.mjs:81` | `export class InputError extends Error {}` (already imported by `scripts/pr-evidence.mjs:53`) |
| CI workflow | `.github/workflows/ci.yml:23-25,83` | `actions/checkout@v7` uses `fetch-depth: 0`; last script check is `check-changelog.mjs` on line 83 |
| Spec diff `origin/main...dev` | `.development/investigations/` | `0` files changed since `v2.9.3` (`3c6a839`) |
| Prose rules & broken pointer | `.pi/skills/worktree/references/spec-evidence.md:53` | References non-existent *"spec skeleton"* |
| Plan-critique bindings | `.pi/brl-subagent/templates/plan-critique.md:57`, `.pi/brl-subagent/presets/project-plan-critic.md:28` | Both cite `references/spec-evidence.md` |

> **Historical controls measured on `dev @ 47686cc` (quoted from `#655` / `#504`):**
> - `#655` Defect #1 (`0ac9f12`): `git grep -inE 'noJev\|dispatch-line\|parseDispatchLine' 0ac9f12 -- src/` → `0` hits (vacuous), vs unescaped alternation `noJev|dispatch-line|parseDispatchLine` → `122` hits on `0ac9f12`, `1` hit on `dev`.
> - `#655` Defect #2 (`d6d3033`): `git grep -inE 'jev|recheck|provenance-ledger' d6d3033 -- src/__tests__/ scripts/__tests__/ .pi/skills/worktree/__tests__/` → `31` hits on `d6d3033` (refutes `= 0`), `288` hits on `0ac9f12`.
> - `#504` pipe-to-`wc` failure mode: `git grep --no-such-flag foo -- src/ 2>/dev/null | wc -l` and `git grep -inE '[unclosed' -- src/ 2>/dev/null | wc -l` both print `0` and exit `0`.

*(Note: this unit adds new modules under `scripts/` and touches zero `src/**/*.ts` files, so `codegraph` / `docs:arch` are unaffected.)*

---

## Design

### 1. Security invariant (the `pr-evidence.mjs` rule)

**No text read from a spec file is ever executed by a shell.**
- `scripts/lib/spec-evidence.mjs` is 100% pure (zero `node:fs`, zero `node:child_process`, zero `eval`).
- `scripts/spec-evidence.mjs` is the only module that spawns processes, exclusively via `spawnSync("git", ["-C", root, ...argv], { encoding: "utf8" })` — never `sh -c`, never `shell: true`.
- Every `grep:` argument list parsed from a spec passes a strict allowlist tokenizer and pathspec validator before reaching `git`.

### 2. Declarative block grammar (`<!-- spec-evidence:begin -->` … `<!-- spec-evidence:end -->`)

Multiple blocks per spec are supported; every block carries a unique `id`. Live blocks sit at top-level Markdown — `scanBlocks` ignores fenced code blocks (` ``` ` / `~~~`) and `>` blockquotes so illustrative examples in specs and references never execute as live checks.

**Removal claim (`expect: 0`):**
```markdown
<!-- spec-evidence:begin -->
id: src-no-jev
base: 0ac9f123f6aa04cd5951a22afaf4ccd6062df579
grep: -inE 'noJev|dispatch-line|parseDispatchLine' -- src/
base-hits: 122
expect: 0
<!-- spec-evidence:end -->
```

**Classified non-zero claim (multi-unit / DoD-5 shape):**
```markdown
<!-- spec-evidence:begin -->
id: dod-5-test-dir-jev
base: 0ac9f123f6aa04cd5951a22afaf4ccd6062df579
grep: -inE 'jev|recheck|provenance-ledger' -- src/__tests__/ scripts/__tests__/ .pi/skills/worktree/__tests__/
base-hits: 288
expect: 31
buckets: negative-controls=6 · fixtures-history=13 · deferred-u2=12
<!-- spec-evidence:end -->
```

**Preservation invariant (`expect: 0` where `base-hits` is legitimately `0`):**
```markdown
<!-- spec-evidence:begin -->
id: no-console-log-regression
base: 47686cc...
grep: -nF 'console.log(' -- src/ ':!src/__tests__/'
base-hits: 0
expect: 0
control: preserve — invariant already holds on base; guards against regression
<!-- spec-evidence:end -->
```

**Field contract:**
- **`id:`** (required): slug `/^[a-z0-9][a-z0-9._-]*$/`, unique across all blocks in one spec (`duplicate-block-id`).
- **`base:`** (required): commit SHA or ref `/^[A-Za-z0-9._/~^][A-Za-z0-9._/~^-]*$/` (never starting with `-`). `--emit` writes the full 40-hex SHA; `--check` / `--plan` resolves via `git rev-parse --verify <base>^{commit}` (unresolvable ref → exit `2`).
- **`grep:`** (required): tokenized without a shell (supports `'...'` and `"..."` quotes; rejects unquoted shell metacharacters `;`, `&&`, `||`, `|`, `` ` ``, `$(`, `>`, `<`). Must follow `<flags> <pattern> -- <pathspec...>`:
  - **Allowlisted flags:** short flags (standalone or bundled) `-E`, `-G`, `-P`, `-F`, `-i`, `-w`, `-x`, `-n`, `-I`, plus repeatable `-e <pattern>`; long flags `--extended-regexp`, `--basic-regexp`, `--perl-regexp`, `--fixed-strings`, `--ignore-case`, `--word-regexp`, `--line-regexp`, `--line-number`, `--regexp=<pattern>`. Any other flag (e.g. `--no-index`, `-f`, `--file`, `-O`, `-c`, `-l`, `-v`) fails with `disallowed-flag`.
  - **Pattern:** at least one pattern (positional or via `-e`), also checked by Layer 1's dialect rule (`grep-dialect-pipe`) unconditionally — even when `control: preserve` is set.
  - **Mandatory `-- <pathspec...>`:** at least one pathspec after `--`. Each pathspec (after stripping optional `:!` / `:(exclude)` prefix) must be repo-relative (no leading `/`, no `..` path segment; `invalid-pathspec` otherwise).
- **`base-hits:`** (required): non-negative integer. Recomputed via `git grep <flags> <pattern> <base> -- <pathspecs...>`.
  - If `declaredBaseHits !== actualBaseHits` → `stale-base-hits`.
  - **Negative-control rule:** if `expect === 0` and `actualBaseHits === 0` and no valid `control: preserve — <reason>` (with `>= 2` words, matching `merge-guard.sh` evidence-reason discipline) → **`vacuous-base-control`**!
- **`expect:`** (required): non-negative integer. In `--check` mode, recomputed against `HEAD` (`git grep <flags> <pattern> HEAD -- <pathspecs...>`); mismatch → **`stale-head-hits`**. In `--plan` mode, syntax-validated only (and output explicitly states `HEAD check deferred (--plan)`).
- **`buckets:`** (optional): `·`-separated `<label>=<non-negative-int>` entries. When present, every label matches `/^[a-z0-9][a-z0-9._-]*$/i` and `Σ counts === expect` (`bucket-sum-mismatch` otherwise).
- **`control:`** (optional): only `preserve — <reason>` (em-dash or `--` with non-empty `>= 2`-word reason). Never emitted automatically by `--emit` unless `--preserve "<reason>"` is explicitly passed.
- **Unclosed block:** `<!-- spec-evidence:begin -->` without matching `<!-- spec-evidence:end -->` → exit `2` (`unclosed-block`, matching `pr-evidence.mjs`).

### 3. Layer 1 — Pure static spec-lint (`lintSpec`)

Runs on every line **outside** `<!-- spec-evidence:begin -->`…`<!-- spec-evidence:end -->` blocks.

**Exemptions (explicit, deterministic):**
- Lines starting with `>` (blockquotes — quoting historical claims or defect reports, matching `pr-evidence.mjs`).
- Lines inside ` ```diff ` fenced code blocks (diffs quoting deleted bad commands).
- Comment-only lines (`^\s*#`) inside fenced shell blocks (`bash`, `sh`, `zsh`).

**Five static finding codes:**
1. **`grep-dialect-pipe`** — Across `git grep`, `grep`, and `rg` commands (both inline code spans and non-diff fenced blocks):
   - Pattern contains `\|` under `-E` / `--extended-regexp` / `-P` / `--perl-regexp` or `rg` (escaped literal pipe → vacuous).
   - Pattern contains unescaped `|` under `git grep` or `grep` **without** `-E`/`-P`/`--extended-regexp`/`--perl-regexp` and **without** `-F`/`--fixed-strings` (literal pipe in BRE → vacuous).
   - Pattern contains `|` or `\|` under `-F` / `--fixed-strings` (literal pipe in fixed-string search → vacuous).
   - *Control:* `git grep -in 'a\|b'` (BRE with `\|`) is **not** flagged (GNU BRE alternation works on Linux).
2. **`table-escaped-grep`** — A Markdown table row (`^\s*\|`) containing a `git grep`, `grep`, or `rg` command whose quoted pattern contains `\|` (the exact GFM table-escape footgun from `#655` Defect #1). Shell pipes between commands outside the grep pattern (e.g. `` `nl -ba f \| sed -n 1p` ``) are **not** flagged.
3. **`bare-vitest-filter`** — A `vitest` invocation (`vitest run ...` / `npx vitest ...`) carrying `-t` or `--testNamePattern` on a line that does **not** invoke `require-executed.mjs` (`#591`).
4. **`piped-grep-wc`** — A `git grep`, `grep`, or `rg` command piped into `wc -l` (`|` or `\|` followed by `wc` with `-l`) unless routed through `run.sh` or preceded by `set -o pipefail` in the same fenced block (`#504`).
5. **`unverified-grep-count`** — A line outside `spec-evidence` blocks (and outside blockquotes / `diff` fences) that contains a `git grep` command **and** a count claim on the same line (e.g. `= 0`, `→ 0`, `0 hits`, `0 matches`, `0 lines`, `0 active ...`, `zero ... hits/assertions`, `N hits/lines/matches`, `exits 1 (0 hits)`). Fix: emit a `spec-evidence` block via `--emit`, or move historical/defect commentary into a `>` blockquote.

### 4. CLI interface (`scripts/spec-evidence.mjs`)

```text
usage: spec-evidence.mjs
  --emit  --id <slug> --expect <n> [--base <ref>] [--buckets <k=v,...>] [--preserve <reason>] -- <git-grep args…>
  --plan  (<spec-file>... | --diff <base>...<head>) [--json]
  --check (<spec-file>... | --diff <base>...<head>) [--json]
```

- **Exit codes** (matching `pr-evidence.mjs` and `.development/handoff/invariants.md`):
  - `0` — clean (all static rules pass; all blocks verified; `--diff` with 0 touched spec files prints `spec-evidence: no spec files changed in <range> — nothing to check` and exits `0`).
  - `1` — one or more Layer 1 or Layer 2 findings (every finding printed with `file:line [code] (id): detail`).
  - `2` — usage error, unreadable file, unclosed block, unresolvable git ref, missing `git`, or `git grep` exit `>= 2` (bad regex / bad pathspec — never conflated with `0` hits!).
- **`--diff <range>` scoping:** runs `git diff --name-only --diff-filter=AM <range> -- '.development/investigations/*spec*.md'`, so deleted/renamed specs never trigger missing-file errors and historical untouched specs are never re-checked.
- **`SCOPE` line (printed on every `--check` / `--plan` verdict):**
  > `out of scope by design: semantic test strength, mutant reachability (#597), and prose contradictions between sections are not mechanical`

### 5. CI, floor pin, and doc touchpoints

1. **`.github/workflows/ci.yml`** — add one step after `check-changelog.mjs`:
   ```yaml
   # Spec evidence guard (#659): verify PR-touched specs under .development/investigations/*spec*.md.
   # Gated to non-release PRs (base != main): task PRs targeting dev are checked against their PR head,
   # while release PRs (dev -> main) do not retroactively re-check older specs whose repo state moved.
   - name: Spec evidence (PR-touched specs)
     if: ${{ github.event_name == 'pull_request' && github.base_ref != 'main' }}
     run: node scripts/spec-evidence.mjs --check --diff "${{ github.event.pull_request.base.sha }}...HEAD"
   ```
2. **`scripts/__tests__/test-budget.test.ts:948`** — re-point `scripts` floor `["19", "19"] → ["20", "20"]` with comment citing `#659` (`scripts/spec-evidence.mjs` imported by `scripts/__tests__/spec-evidence.test.ts`).
3. **`.pi/skills/worktree/references/spec-evidence.md`** — add a concise `## Mechanical check (scripts/spec-evidence.mjs)` section documenting `--emit`, `--plan`, `--check`, and the five static lint rules; replace the broken line-53 *"spec skeleton"* bullet with the actual CI and plan-critic bindings.
4. **`.pi/brl-subagent/templates/plan-critique.md:57` & `.pi/brl-subagent/presets/project-plan-critic.md:28`** — add running `node scripts/spec-evidence.mjs --plan <spec>` as the mechanical first step of the evidence audit.
5. **Living-prose guards:** verify zero banned vocabulary (`worker`) and zero durable-artifact `/tmp` references in all touched `.pi/**` files (`check-vocabulary.mjs`, `audit-scratch-instructions.mjs`, `check-contract-tracking.mjs`).

---

## Tests (exact matrix, each with its negative control)

All tests live in `scripts/__tests__/spec-evidence.test.ts` (imports both `scripts/lib/spec-evidence.mjs` and `scripts/spec-evidence.mjs` directly, satisfying the `scripts` reachability floor).

| # | Case | Expectation | Negative control (must redden it) |
|---|---|---|---|
| T1 | **Layer 1 — `grep-dialect-pipe` matrix** | Refuses `-E`+`\|`, `-P`+`\|`, `rg`+`\|`, BRE+`|`, `-F`+`|`/`\|`; **accepts** `-E`+`|` and GNU BRE alternation (no `-E`, escaped pipe) | M1: drop BRE unescaped-`|` branch → T1 BRE case fails; M2: drop `-E`+`\|` branch → T1 `#655` Defect #1 case fails |
| T2 | **Layer 1 — `table-escaped-grep` + non-false-positive** | Refuses a Markdown table row whose inline `git grep` pattern carries an escaped pipe; **accepts** a Markdown table row with an escaped shell pipe between non-grep commands (`nl` piped to `sed`) | M3: widen rule to flag any escaped pipe in a table → shell-pipe control fails |
| T3 | **Layer 1 — `bare-vitest-filter` & `piped-grep-wc`** | Refuses bare `vitest` with `-t` / `--testNamePattern` and raw `git grep` piped to `wc -l`; **accepts** `vitest -t` wrapped in `scripts/require-executed.mjs` and grep piped under `set -o pipefail` or `run.sh` | M4: drop `require-executed` exemption or drop `bare-vitest-filter` check → T3 fails |
| T4 | **Layer 1 — `unverified-grep-count` + exemptions** | Refuses `#655` DoD-5's raw `git grep` + `= 0` claim and raw `git grep` + `(0 hits)` outside blocks; **accepts** the same lines inside a `>` blockquote or `diff` fence | M5: remove `unverified-grep-count` check → T4 raw-claim case fails; drop blockquote exemption → T4 quote case fails |
| T5 | **Layer 2 — block parser & security allowlist** | Parses single & multi-block specs, rejects unclosed block (exit 2), duplicate `id`, missing keys, shell metacharacters (`;`, `$(`, `\|`), disallowed flags (`--no-index`, `-f`, `-O`, `-v`), absolute/`..` pathspecs | M6: allow `--no-index` or `;` in tokenizer → T5 security refusal fails |
| T6 | **Layer 2 — base negative control & `control: preserve`** | Refuses `expect: 0` with `base-hits === 0` (`vacuous-base-control`); **accepts** `expect: 0` with `base-hits > 0` or explicit `control: preserve — <reason>` (while still rejecting dialect bugs under `preserve`!) | M7: delete `vacuous-base-control` branch → T6 vacuous removal case passes instead of failing |
| T7 | **Layer 2 — HEAD recompute & bucket sums** | Refuses `stale-head-hits` (claimed `0`, actual `31` — `#655` Defect #2), `stale-base-hits`, and `bucket-sum-mismatch` (`6+13+10 !== 31`); **accepts** reconciled `31` with `6+13+12=31` | M8: skip `HEAD` count comparison or skip bucket sum check → T7 fails |
| T8 | **Layer 2 — `--plan` vs `--check` two-stage lifecycle** | On a temp git repo where `HEAD === base` (pre-impl): `--plan` exits `0` (verifies static lint + `base > 0`, defers `HEAD`); `--check` exits `1` (`stale-head-hits`). After removing the term in commit 2: `--check` exits `0` | M9: have `--plan` skip base-tree `git grep` → T8 vacuous-on-base `--plan` case fails to reject |
| T9 | **Real hermetic CLI (`mkdtemp` git repo) — `--emit` round-trip & `--diff`** | `--emit` prints deterministic block that `--check` passes (`exit 0`); `--emit --expect 0` on vacuous pattern exits `1` (`vacuous-base-control`); `--diff <base>...HEAD` checks only Added/Modified `*spec*.md`, skips deleted specs, exits `0` when 0 specs touched | M10: `--diff` omits `--diff-filter=AM` → deleted-spec test exits `2` instead of `0` |
| T10 | **Exit-2 "cannot check" contract** | Unreadable spec file, unresolvable `base` ref, broken regex in `git grep` (exit `>= 2` from git), bad CLI flags all exit **`2`**, never `0` or `1` | M11: treat `git grep` exit `2` as `0` hits → T10 broken-regex case exits `0`/`1` instead of `2` |
| T11 | **Dogfood self-check** | Running `node scripts/spec-evidence.mjs --check .development/investigations/issue-659-spec-evidence-spec-2026-12-12.md` on this spec itself exits `0` | Any broken row introduced into this spec reddens T11 / CI |

---

## Mutants (apply, measure with `require-executed.mjs`, revert)

Every mutant below sits on a directly reachable predicate (no shadowing guard above it) and must be measured with `node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/spec-evidence.test.ts -t "<case>"`:

| Mutant | Site in `scripts/lib/spec-evidence.mjs` or `scripts/spec-evidence.mjs` | Must redden |
|---|---|---|
| M1 | Delete the BRE unescaped-`|` branch in `checkGrepDialect` | T1 (BRE literal-pipe case) |
| M2 | Delete the `-E`/`-P`/`rg` `\|` branch in `checkGrepDialect` | T1 (`#655` Defect #1 case) |
| M5 | Skip `unverified-grep-count` scan in `lintSpec` | T4 (`#655` DoD-5 raw claim case) |
| M6 | Remove flag allowlist rejection in `parseGrepCommand` | T5 (`--no-index` / shell-injection cases) |
| M7 | Delete `expect === 0 && actualBase === 0 && !preserve` check in `compareBlock` | T6 (`vacuous-base-control` case) |
| M8 | Delete `actualHead !== block.expect` check in `compareBlock` | T7 (`stale-head-hits` / `#655` Defect #2 case) |
| M11 | Treat `git grep` exit `2` identically to exit `1` (0 hits) in `createGrepProbe` | T10 (broken regex exit-2 case) |

---

## Acceptance commands (run at candidate `HEAD`)

```bash
npx tsc --noEmit
node scripts/check-imports.mjs
node scripts/require-executed.mjs -- npx vitest run scripts/__tests__/spec-evidence.test.ts scripts/__tests__/test-budget.test.ts .pi/skills/worktree/__tests__/script-guards.test.ts
node scripts/spec-evidence.mjs --check .development/investigations/issue-659-spec-evidence-spec-2026-12-12.md
node scripts/suite-report.mjs --capture
node scripts/check-test-budget.mjs --report <captured-report>
node scripts/check-test-budget.mjs --flow --base dev --head HEAD
node scripts/audit-scratch-instructions.mjs
node scripts/check-contract-tracking.mjs
node scripts/check-vocabulary.mjs
node scripts/check-changelog.mjs --branch dev
```

---

## Test-budget estimate

Flow rule: `allowance = 120 + 2 × max(Δsource, 0)` per surface (`src`, `scripts`, `skills`).
- **`scripts`:** `scripts/spec-evidence.mjs` (~220 LOC) + `scripts/lib/spec-evidence.mjs` (~320 LOC) → `Δsource ≈ +540`, allowance `≈ 1,200` test LOC; `scripts/__tests__/spec-evidence.test.ts` ≈ `550–700` LOC → **`within`** (no `Test budget:` override needed). Reachability floor updates `scripts 19/19 → 20/20`.
- **`src` / `skills`:** `Δsource = 0`, `Δtest = 0` → **`within`** (`.pi/skills/worktree/references/spec-evidence.md` is `.md`, outside `skills` source extensions `.sh/.py/.mjs`).

---

## Out of scope / Rollback

- **Out of scope:** executing arbitrary bash from specs; modifying `merge-guard.sh`; retro-fixing the ~25 archived specs under `.development/investigations/`; checking mutant reachability (`#597`); checking prose self-contradictions between spec sections.
- **Rollback:** Two-way door — reverting the merge commit removes `scripts/spec-evidence.mjs`, `scripts/lib/spec-evidence.mjs`, its test file, the single CI step, and the doc pointers with zero runtime or `src/` impact.

---

## Definition of done

1. `scripts/spec-evidence.mjs` + `scripts/lib/spec-evidence.mjs` implement Layer 1 static lint (all 5 codes) and Layer 2 declarative `git grep` recomputation (`--emit`, `--plan`, `--check`, `--diff`) with zero shell execution and the `0`/`1`/`2` exit contract.
2. Both `#655` failure shapes (vacuous `-E` `\|` pattern and claimed `= 0` vs actual `31` hits) are caught mechanically and pinned by regression tests + measured mutants.
3. `.github/workflows/ci.yml` runs `spec-evidence --check --diff` on PR-touched spec files (non-release PRs), and this unit's own spec passes it (`dogfood`).
4. Full suite, `check-test-budget` (`scripts 20/20`, flow `within`), `check-imports`, `check-vocabulary`, `audit-scratch-instructions`, `check-contract-tracking`, and `check-changelog` are green at `HEAD`.

### Live dogfood evidence (verified by `spec-evidence --check`)

<!-- spec-evidence:begin -->
id: drop-dangling-spec-skeleton
base: 47686cc2de6132862e4bc17d63e186f7132b9db2
grep: -nF 'spec skeleton' -- .pi/skills/worktree/references/spec-evidence.md
base-hits: 1
expect: 0
<!-- spec-evidence:end -->
