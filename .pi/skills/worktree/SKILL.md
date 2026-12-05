---
name: worktree
description: >
  Worktree lifecycle management for brl-subagent development. Use when creating
  a git worktree for a delegation task, preparing it for a subagent, cleaning up
  after a PR merge, checking the cockpit (dev) checkout's health, running the
  cycle-end ritual (recurrence escalation + trust metrics + environment sweep — a CYCLE boundary,
  NOT a worktree close), cutting a release, OR before implementing any change to
  src/ or presets/ (all code changes go through a worktree).
---

# Worktree Framework

The conductor (not the subagent) owns the worktree lifecycle. This skill is the
playbook; the scripts in this directory are the enforcement. Run the scripts —
never re-type their logic by hand. Full design:
`.development/WORKTREE_FRAMEWORK.md`; process rules 9-21 are in this skill.

## References

- [`references/rule-notes.md`](references/rule-notes.md) — Team Agreement rule narratives (incidents, war stories).
- [`references/release-ritual.md`](references/release-ritual.md) — the release ritual (steps 1-10).
- [`references/local-development.md`](references/local-development.md) — npm dogfooding + the dev toggle (`-ne -e`).
- [`references/review-dispatch.md`](references/review-dispatch.md) — the adversarial-review brief content + calibration.
- [`../pr/SKILL.md`](../pr/SKILL.md) — the PR-body contract (Summary / Evidence / Merge Danger / Fixes), size-thresholded.
- [`references/jev-advisory.md`](references/jev-advisory.md) — Rule 22: pre-dispatch thinking-level calibration via the Jev classifier (advisory; snippet included).
- [`references/friction-log-ritual.md`](references/friction-log-ritual.md) — the friction log ritual.
- [`references/sprint-end-ritual.md`](references/sprint-end-ritual.md) — the cycle-end ritual: Rule 11 recurrence escalation + trust metrics + the bounded environment sweep.
- [`references/autonomous-run.md`](references/autonomous-run.md) — the autonomous-run contract: grant shapes, decision rights, the freeze ritual, delegation, reporting.
- [`references/spec-evidence.md`](references/spec-evidence.md) — the five rules that make a spec's evidence able to fail (the #557 class), and the falsifier that proves it.

## Team Agreement (invariants)

1. **The cockpit (`dev`) checkout's `node_modules` is the SHARED source of
   truth — pristine.** Worktrees symlink to it; never run `npm install`/`npm ci`
   in the cockpit during delegation work. If deps appear missing, run
   `check-repo.sh` and report — do not patch.
2. **Dependency management is repo-level only.** `worktree-prep.sh` is the only
   sanctioned provisioning path. **Dependency-bump worktrees (any task that
   will touch `package.json`/`package-lock.json`) ALWAYS pass `--force-isolated`.**
   After a bump merge into `dev`, refresh the shared tree with `npm ci` in the
   cockpit once no worktree is linked against the stale lockfile; worktrees
   prepped before the bump must be re-prepped with `worktree-prep.sh <path>
   --force-isolated`. The cleanup script warns when the shared tree is stale.
3. **Subagents consume, never provision.** A subagent hitting a missing dep or
   broken artifact mid-task REPORTS it and stops — never creates, reinstalls,
   or touches the cockpit checkout.
4. **Tracked docs/tools materialize; state does not.** Since #247,
   `.development/**` and the `.pi` TOOLS (`.pi/skills/**`, `.pi/extensions/**`)
   are TRACKED — they materialize in every worktree; specs MAY ask a subagent to
   read them. Still gitignored (and absent from worktrees): `.codegraph/`
   (the structural index — conductor-side only, ADR 0016), `.pi` session state
   (`output/`, `subagents/`, `subagent-logs/`, `subagent-tmp/`, `sessions/`),
   the extension state under `.pi/brl-subagent/` (`state.json`, …),
   `REVIEW_*.md`, `.tmp/`. The dispatch contract in that directory — `presets/`,
   `templates/` and its `README.md` — is TRACKED since #514 and does materialize,
   which is the point: a dispatch reads the same text in a clean checkout, a new
   machine and a worktree. **Subagents
   NEVER see gitignored files** — specs must
   never ask them to read or edit those; environment-dependent instructions get
   an escape clause: "if X is not available in your worktree, report and skip —
   do not seek it elsewhere."
5. **ALL code changes go through a branch + worktree — even small fixes.**
   Direct-to-main commits are never acceptable. If you are about to modify
   `src/` or `presets/` and you are NOT in a worktree, STOP — create one first.
6. **Release checkpoint for extension-code changes.** Since v2.3.5 the daily
   install is the **published npm package**, so merged extension code is NOT
   active until a **release**: bump → GitHub release → CI stages → maintainer approval
   on npm → `pi update --extensions`. After merging a change that alters the
   running extension, the conductor STOPS, states the release checkpoint, and
   waits; changes that never reach the running extension (docs, tests, tooling)
   are complete at merge. For live verification of unmerged work use the
   local-path dev toggle (`references/local-development.md`) + `/reload`; never
   load two copies. The reload or update is ALWAYS user-triggered — never
   automate it.
7. **Delegation threshold — the conductor is a project manager, not an
   implementer.** Implementation, probes/investigations, adversarial reviews,
   and code drafts go to subagents with a precise spec; the conductor holds
   sequencing, review of subagent output, rituals, and judgment calls. Tripwire
   before opening any file to implement or analyze: "could I write a spec for
   this?" — if yes, delegate it. Exceptions: tiny ritual/doc edits in repo
   docs/tools (this skill, `.development/`), and tasks where the conductor
   already holds irreplaceable context (e.g. mid-review steering).
8. **"Fixes #N" in commit + PR bodies.** GitHub only auto-closes issues on the
   magic keyword. "issue #N" or "part of #N" does NOT close. Every commit/PR
   that fully resolves an issue uses `Fixes #N` (or `Closes #N`) in the body.
9. **Verify outputs, not existence (Rule 9).** After any process/tooling
   change, verify what the mechanism actually PRODUCES, not just that it runs —
   run the probe, check the output, and verify at the POINT OF USE. Mandatory
   for every C1/C2 change: dispatch a real probe and observe the result. For
   user-visible output, verification must confirm VISIBILITY end-to-end — the
   probe asks "what does the user see?" not just "did the mechanism execute?".
10. **Risk-calibrated review (Rule 10).** Classify every change BEFORE
    reviewing: C1 (state/concurrency/teardown/security) → full adversarial
    review; C2 (logic/API/cross-module) → focused review; C3
    (display/docs/config) → conductor diff read. No ritual without a
    classification. Reversibility is the tiebreaker; new evidence during review
    can reclassify.
11. **Recurrence escalation (Rule 11).** At cycle end, count friction classes.
    Any class with ≥2 occurrences AND not resolved → P0 for the next cycle,
    with a fix direction (`fix: mechanical | judgement`, default mechanical —
    build the check, not the prose). At cycle close the count is recorded, not
    remembered: every class — and every friction row in the cycle's window —
    gets exactly one disposition in `.development/FRICTION_DISPOSITIONS.md`
    (`P0 #N` / `fixed <sha>` / `folded into #N` / `accepted → <file>::<section>` /
    `stale`), rendered by `scripts/friction-disposition.mjs`. The cycle is not
    closed until `node scripts/friction-disposition.mjs --check --cycle <name>`
    exits 0. `accepted` names a file and a section; an intention is not a
    disposition.
12. **Environment before theory (Rule 12).** When something breaks, check the
    environment FIRST (installed SDK version vs lockfile, extension sync, reload
    currency, the session log / run entries audit trail), THEN theorize about
    code. When delegating a debugging task, instruct the subagent to check the
    environment first.
13. **Graph-first scoping (Rule 13) — code exploration starts with CodeGraph.**
    **No exception.** Any code-exploration task — a C1/C2 spec, an ad-hoc
    question, a design discussion, a review — starts with CodeGraph, not grep.
    Manual `grep`/`rg`/`find` is allowed only when CodeGraph cannot answer with
    sufficient detail: a text pattern, a doc/prose string, a config value, or a
    gap you record as a finding. Say which case it is; **"grep is faster" is not
    a case** — on 2026-11-04 a grep recon missed the four `LiveSubagent` test
    fixtures that `codegraph explore` named in one call, and the miss surfaced
    at red-test time instead of design time.

    Before writing a spec for any C1/C2 change, the CONDUCTOR also runs
    `bash .pi/skills/worktree/recon.sh <symbol|file> [--file <src>] --grep`
    (conductor-side only; subagents never see the index, rule 4) and PASTES its
    output into a `## Recon` section at the top of the spec. **No C1/C2 spec
    dispatches without that section** — the maintainer's spec approval rejects a
    spec that lacks it. (This rule's own history: "consult before grep" was an
    intention with no artifact for months and was skipped by default; the
    artifact IS the fix.)
    - The section records BOTH views: the graph's structure (callers, impact,
      affected tests) + the **grep delta** (what grep added or the graph missed).
    - **A graph gap is a FINDING, never a silent skip.** `recon.sh` refreshes a
      stale index itself (1 s); if the refresh fails, or an answer is empty or
      wrong, record that in the Recon section explicitly — never quietly fall
      back to grep.
    - **Terminal-call-boundary verification (issue #330).** A spec claim that
      rests on a function's **ordering, filtering, or return shape** is verified
      through the **terminal call boundary** — the actual `return`/`await` that
      produces the value — not just the symbol. The #330 shape: `getRunEntries`
      reads its store then `return cleanupRuns(...)`, so a spec built on the
      symbol alone described a partial read the function never returns. Resolve
      the value's real producer before trusting the claim; if you cannot, record
      it as a graph gap.
    - **Structural questions → CodeGraph — the SOLE structural index** (ADR
      0016). Underneath `recon.sh`: `codegraph callers <symbol>`, `codegraph
      impact <symbol>` (file nodes by basename, e.g. `runner.ts`), `codegraph
      query <terms>`, `codegraph affected <file>`; refresh with
      `codegraph-refresh.sh` at every merge (lifecycle step 7);
      `codegraph-check.py --repo-root <path>` for freshness. CLI-only,
      conductor-side, watcher off, never a hook (#230). The model can also read
      the graph directly: a machine-local MCP server (`.pi/mcp.json`, gitignored)
      exposes the single `codegraph_explore` tool (`serve --mcp --no-watch`,
      `DO_NOT_TRACK=1`) — a reading convenience only; anything a spec or test
      pins still comes from `recon.sh`.
    - **Enforced for refactor PRs** via the review brief's `Structural closure`
      (`review-dispatch.md`): moved/renamed/deleted exports carry `recon.sh` callers +
      impact, reconciled against the PR diff.
    - **Interactive recon — the commands that are not artifacts.**
      `codegraph explore <area>` for a first pass over an unfamiliar area
      (blast radius + verbatim source in one call — cap the output);
      For a **named** symbol prefer the question form
      `codegraph explore "who calls <symbol>?"` — 1.6.4+ answers with the
      definition and every use site in ~40 lines instead of an area query's
      hundreds. When an answer carries `⚠ <file> changed on disk after it was
      last indexed`, run `codegraph sync` before pinning those line numbers.
      `codegraph node <symbol>` for source + the caller/callee trail in one
      call; `codegraph callees <symbol>` for what a function does downstream
      (`callers`/`impact` only see who calls it); `codegraph context <task>` to
      build a task map. These are for reading; anything `recon.sh` prints, or a
      test pins, still uses the `-j` commands.
      **Two CLI traps.** `codegraph upgrade` classifies any install under
      `/node_modules/` as npm and shells out to `npm install -g` — here npm's prefix
      is root-owned (EACCES), and a writable one would leave a second owner beside
      the pnpm shim; the bump is `pnpm add -g @colbymchenry/codegraph@<v>`, and
      `upgrade` is never run. And `codegraph node --file <path>` answers "No indexed
      file matches" for a file that *is* indexed, when the path is written against
      the wrong root (a `scripts/__tests__/…` file asked for as
      `src/__tests__/…`): resolve it by basename first (`codegraph files --tests`),
      not by path.
      **Selection:** area/first pass → `explore` (or `recon.sh --explore "<area>"`
      for the freshness gate + a cap); one symbol → `node`; upstream →
      `callers`/`impact`; downstream → `callees`; test set → `affected <changed
      files>` (not a whole-module basename); task map → `context`.
    - **Doc concept / cross-document questions → grep + `docs-arch` + the ADRs**
      — the deterministic fallback. graphify is retired (ADR 0016); no LLM sits
      on the doc-navigation path.
14. **Route, don't hand-roll (Rule 14 — dispatch router).** Every dispatch goes
    through the router table — classify the task shape, then use the matching
    preset + template.

    | Task shape | Preset | Template |
    |---|---|---|
    | Adversarial review (C1: state/concurrency/security) | project-reviewer | adversarial-review |
    | Focused review (C2: logic/API) | project-reviewer | focused-review |
    | Debug / breakage investigation (Rule 12) | dev-agent | debug-task |
    | Design investigation / solution proposal (options + recommendation) | project-proposer | design-proposal |
    | Implementation (spec-driven) | project-implementer | — |
    | Docs (verify facts, surgical) | project-docs | — |
    | General work (no match) | dev-agent | — |

    Default: dev-agent + no template — the safe fallback, never wrong.

    **Every brief banks its state (issue #401).** An IMPLEMENTATION brief names
    the bank `<root>/bank/<label>.md` (`<label>` = the dispatch label) and
    instructs: "append your working state before each major step / commit".
    `<root>` is `~/.cache/brl-subagent` — the private root of #512: mode 0700,
    ours, every ancestor non-writable, and (Linux) refused `tmpfs` — so the
    append goes through the helper CLI, which creates the directory at 0700 and
    the file at 0600 with `O_NOFOLLOW`:

    ```bash
    printf '%s\n' '<note>' | node scripts/scratch-root.mjs append bank/<label>.md
    ```

    Reviews bank `<root>/review-<n>/findings.md` the same way, and plan
    critiques bank the same `<root>/bank/<label>.md` shape
    (#512/#513; `references/review-dispatch.md`). **A bank in a system temp
    directory is the one thing this convention refuses** (#513): `/tmp` does not
    survive a reboot, and a resume is exactly the case where the machine may
    have gone down. The bank is what a drop leaves behind: the
    transport auto-retry's resume block points the replayed run at it, so a
    reconnect re-reads instead of redoing. A second transport death is NOT
    retried again — that completion notice carries the change-shape rule
    (`references/autonomous-run.md`), and the settle row records `attempt` and
    `resumeOf`, so the lineage is in the log rather than inferred from spawn
    adjacency. Implementation briefs also restate
    **commit-per-step**: commit + push each green step, so the retry's
    `git log` is the progress report (the 2026-10-06 `connection-drop-grind`
    lesson — eight dead runs, ~3 minutes lost).

    **The project-local contract is tracked and outranks the shipped text
    (#513, #514).** `.pi/brl-subagent/templates/*.md` and
    `.pi/brl-subagent/presets/*.md` are project-local and resolved BEFORE the
    shipped files at dispatch time (`src/templates.ts`, `src/presets.ts` — the
    shipped copy is the fallback, not the default), so since #514 they are
    TRACKED: a clean checkout, a new machine and a contributor's worktree all
    dispatch the bytes the repository reviewed. Two consequences a conductor
    has to hold: (a) **editing the shipped template or preset is not
    enforcement** — the project-local copy wins no matter what the shipped file
    says; (b) **a new contract file must be tracked** — a personal variant
    belongs to the user-global tier (`~/.pi/agent/brl-subagent/`), and
    `.pi/brl-subagent/README.md` states the set, the precedence and the rules.
    The two checks:

    ```bash
    node scripts/audit-scratch-instructions.mjs      # the whole contract: .pi/skills + the presets + the templates; exits 1 on a hit
    node scripts/check-contract-tracking.mjs         # every *.md under .pi/brl-subagent is tracked (and not missing from disk); exits 1 otherwise
    ```

    The audit prints its corpus, its exclusions and the rule it applied, so a
    verdict is auditable; it never writes the files it names. The tracking
    check is the "never silently untracked" clause: an untracked `*.md` in the
    contract directory, or a tracked one missing from disk, fails — exit 1, one
    line each, naming the file and the fix.
15. **Spec environment verification (Rule 15).** Before dispatching any
    delegation, verify that every file, directory, and resource referenced in
    the spec exists in the subagent's WORKTREE (the cockpit is a different
    environment — gitignored files like `.codegraph/` and `.pi` session state
    do NOT materialize there; since #247 `.development/` and the `.pi` tools do
    — rule 4's ignore list is the scoping boundary). References must be SYMBOLIC
    (function names, module names, error messages), never absolute (line
    numbers). Specs must include escape clauses for missing resources ("if X is
    not available in your worktree, report and skip — do not seek it
    elsewhere"). EPISTEMIC CLAUSE: the spec must designate the authoritative
    source of truth for its own claims and must never assert ground truth it
    cannot guarantee. The spec is a mechanism — Rule 9 applies to it.
    **DELETION/RENAME SWEEP (issue #173):** when a spec DELETES OR RENAMES a
    module, the removal map must include the **module name and its import
    path**, and must cover: static imports, dynamic `import()`, fixture/allow
    lists, and string dispatch. Confirmed by the tests, never by the map — the
    suite is the backstop, not the oracle.
16. **User review gate (Rule 16).** No delegation beyond trivial ritual work
    (sync, reload, index refresh) may be dispatched without explicit user
    approval of the spec. The conductor presents the spec (or a batch), the user
    reviews, the user approves — THEN the conductor dispatches. "Looks solid"
    does not mean "dispatch now". This gate is non-negotiable.
17. **Reviewer independence (Rule 17).** Independent adversarial reviews must be
    dispatched with IDENTICAL specs, neither reviewer knowing the other exists —
    no path to the other's findings file, no "you may read it for context", no
    hint another review exists. If cross-reading is intended, label it
    EXPLICITLY as a verification pass ("check this findings file for errors"),
    not as an independent review.
18. **Termination triage + retry taxonomy (Rule 18).** On ANY unexpected
    subagent termination (failed/stopped/error status not initiated by the
    conductor), the FIRST response is a question to the user — "did you stop it
    (not meeting expectations, looping, wrong direction), or should I
    investigate?" — before troubleshooting, before classification, before any
    re-dispatch. A user abort is spec-quality signal: capture WHY (looping /
    wrong problem / too slow / budget) and feed it into the next dispatch's
    framing. NEVER re-issue an identical spec after a termination without the
    user's confirmation of the cause. Retry vocabulary is layered and never
    interchangeable: (a) pi transport retries — automatic, 3× staggered by
    default, INSIDE the provider call; (b) extension retryRunId (background
    re-spawn, #98); (c) conductor re-dispatch — a fresh delegation; (d) user
    retry — not a thing for a connection-interrupted agent. Correct responses to
    a surfaced connection error: triage question first, then delay or fallback
    model. **Dispatch-parameter clause:** NEVER set a timeout in the sense of a tight clock — completion time is
    unknowable, and a time-limited agent risks losing all its work. FOREGROUND dispatches: omit the timeout
    (no default cap). BACKGROUND dispatches: pass an explicit timeout of `7200000` (**2h — maintainer cap,
    2026-10-11**) instead
    of omitting — background runs default to a 30-minute deadline (`DEFAULT_BACKGROUND_DEADLINE_MS`, applied as
    `spawn.timeout ?? DEFAULT_BACKGROUND_DEADLINE_MS`), which cut the #295 review's mutation probes on
    2026-10-09. The 2h cap is ~8–10× the observed p90 of successful dispatches; the banking convention
    (`<root>/bank/<label>.md`) makes a cap-hit cheap to resume. The bound is the user's monitor + the worktree
    oracle, never a tight clock.
19. **Coverage assertion (Rule 19 — the partial-read class).** A search or read
    whose silent truncation or filter boundary is read as completeness is this
    project's most recurrent defect class. Whenever a search, read or filter
    feeds a COUNT, an INVENTORY, or a SPEC:
    - **Print and reconcile the coverage.** Show the matched range/count and
      check it against the expectation, or read the artifact directly.
    - **For filters — dates, categories, literal forms, file types — state the
      boundary.** A pattern that silently misses is indistinguishable from a
      corpus that lacks the item.
    - **For specs, read the WHOLE issue** — symptom, root cause AND the
      fix-direction list.
    - **Prefer reading to searching for small, bounded artifacts** (a
      fix-direction list, a ritual's steps, a reference file). Grep finds; it
      does not prove completeness.
    - **Every guard states its coverage.** "What this check does NOT see"
      belongs in the check itself — output or docstring.
    - **Coverage statements travel with the claim.** Any read/search-derived
      finding, report or verdict carries its coverage line (query, count/range)
      — the report/finding/probe templates require it.
20. **Target assertion (Rule 20 — the probe/mutation class).** A probe or
    mutation aimed at a site chosen without verifying it is the site under test
    produces a misleading reading. Before running:
    - **Name the target by unique surrounding context** — not the bare line or
      field name. If the pattern appears more than once, say which one and why.
    - **State the expected failure signature BEFORE running.** A mutation that
      should kill a test must fail that specific test.
    - **Scope the run to the specific test file**, not the full suite — a green
      targeted run is the signal to re-check the target.
21. **Claims cite their evidence (Rule 21 — the conductor's own coverage).** A
    conductor message that asserts state, liveness, or elapsed time is a claim
    like any other: name the command/result behind it, or mark it as unverified.
    - **Time** → measure it (`date`), state the value ("7m25s") — never a
      guessed escalation ("17+ minutes").
    - **Liveness** → the run-status surface or the user-visible monitor. **Never**
      infer death from a settle-time artifact: `.pi/output/agent-<id>.jsonl` is
      written when a run SETTLES, so a frozen file says nothing about a live run.
      The incremental `<root>/review-<n>/findings.md` findings file is the live artifact.
    - **State** ("nothing is in flight", "the tree is clean") → the command that
      showed it.

22. **Thinking-level calibration (Rule 22 — the Jev level is an OBSERVATION).** Before writing a
    spec or dispatch, classify the task **blind** (task text only) with the Jev classifier and
    record the result in the spec and the dispatch:
    `jev: <level> (<conf>) · <C1|C2|C3> · worktree <y|n>`. **The level is a recorded observation,
    not a gate input** (#468): run whatever level you judge right for the task and the model — no
    ≥2-level deviation reason, no "below Jev" review note, and no artifact/review floor is
    required, because none of them is checked. The **risk class** is what still gates: `C1|C2|C3`
    sets review depth (the table below), and a review's `jev-recheck:` may not classify the change
    riskier than the record declares. If `codemode`/Jev is unavailable, record
    `jev: unavailable` and proceed — never block
    a dispatch on the classifier. **Advisory on the LEVEL** — the conductor (and the
    maintainer's spec approval) still decide — but **blocking on PRESENCE** in a project
    that opts in: a `package.json` carrying `{"brl-subagent": {"processChecks": true}}`
    makes `delegate_task` reject a dispatch whose task has no usable line (the rejection
    carries the exact form and the command that prints it), for foreground and background
    alike. `jev: unavailable` is an accepted form; the stated escape is
    `noJev: "<reason>"`, which proceeds and surfaces the reason as a warning. Print every
    line from the classifier's **raw response**, and pass the **whole codemode response object**:
    `--classifier '<response>' --label <name>` (a hand-built `--line '<json>' --label` is refused
    without `--legacy-line`, which acknowledges a conductor-assigned line), so the provenance log
    records that a CLASSIFIER produced it. The writer refuses a payload without `api`, `model`, a
    numeric `timestamp` and a non-zero `usage` (`totalTokens`, or the `input`/`output` pair), so the
    four-field `{level, conf, risk, worktree}` summary is broken input (exit 2) — a **tripwire against
    a forgotten call, not authentication**: a typed payload satisfying the four rules passes, and no
    row records which of the two it was. `--log --require-provenance` (run by `merge-guard.sh`) fails a
    line nobody printed, because the format check alone passes an invented confidence
    (2026-10-31: `medium (0.70)` dispatched, the classifier had said `high (0.32)`).
    **Record the model and what happened** (#468): `--model <provider>/<id>` adds a `model:` column,
    `--classifier-model-aware '<raw answers>'` adds the second arm's `level-model:` answer (it needs
    `--model`; it never prints a second line and never blocks a dispatch), and `--settle <label>
    --kind impl|review|probe --outcome done|failed|stopped|unknown [--verdict …] [--nits N] [--attempt
    N] [--cause transport|manual]` appends the outcome to `.pi/jev-outcomes.log` — the last two as
    optional keyed columns saying which attempt did the work when a transport retry inherited the
    label (#616). `--calibrate` then compares both arms against the
    dispatched level — and prints **counts only** below 20 eligible implementation rows.
    Snippet + the 2026-10-10 backtest (98 dispatches,
    $0.0034: it flags over-leveling, raises reviews — `review-test-hygiene-r2`, which
    caught the #308 regression, was called high→xhigh) live in
    `references/jev-advisory.md` — **build the task text from its input template and record
    the outcome in its calibration log** (`.development/investigations/jev-calibration-log.md`).
    **The ritual is checkable (issue #366):** `jev-check.mjs --line '<classifier-json>'`
    prints the exact line (a level without a confidence is rejected), and
    `jev-check.mjs --ledger <log>` fails any row dated on/after 2026-10-12 whose Jev cell
    carries neither a confidence nor a gap marker — **a bare level is a finding**. CI runs
    both beside the test-budget guard; a review brief that omits the jev-line check is
    itself a process gap (`references/review-dispatch.md`).
    **The dispatch itself is audited too:** `jev-check.mjs --log` reads the local subagent log
    and fails every `Background agent spawned` task dated on/after 2026-10-28 whose payload has
    no valid line — the ledger cannot see a skip because its rows are written afterwards. It is
    conductor/merge-time only (the log is local, not CI-visible) and `merge-guard.sh` runs it.

23. **The dispatch header (Rule 23 — no code from an unagreed plan).** A project that opts into
    `{"brl-subagent": {"processChecks": true}}` makes every dispatch open with a block. The block is
    **the first content** — the first non-blank line of the task — and it is three lines at most:

    ```
    dispatch: impl | review | probe | docs
    brief: <slug>             (required when dispatch: impl)
    brief: none — <reason>    (the stated escape; reason non-empty)
    ```

    - **One token per line.** `dispatch: impl   # note` is refused: an ambiguous declaration is not a
      declaration. The rejections quote the three lines verbatim, so you never have to guess.
    - **The block is first.** A title, a preamble or a quoted example above it ends the block, and a
      task whose block is not first is refused naming that rule. Blank lines before it are fine.
    - **The Jev line may still appear anywhere.** Rule 22's parser scans every line and takes the
      first valid one, so `jev:` inside the block and `jev:` at the bottom both work — existing
      dispatches keep passing, and the block does not have to hold it.
    - **`impl` needs a brief, or a stated escape.** `brief: <slug>` names `briefs/<slug>.md` in the
      dispatch cwd's tree; it must exist there and satisfy the brief contract below (`commit the brief
      before cutting the worktree` is the fix when it does not — a stale base does not carry it).
      `brief: none — <reason>` proceeds and **surfaces the reason as a warning**, so an escape is
      recorded, never silent.
    - **The header is never a routing input.** Auto-route classifies the BODY only (§3b of #606):
      `dispatch: review` cannot select `code-reviewer` for a body that says "write tests".
    - **Templates carry it in frontmatter.** `dispatch:` in a template's frontmatter is validated as
      an enum (`impl | review | probe | docs`) and prepended at render; a template with no field is
      refused only where the project opted in, and an `impl` template requires the caller's
      `brief` param.

    A rule an author cannot find is a rule that will be omitted, so the brief-writing half ships here
    too.

    ### Writing a brief

    Path: `briefs/<slug>.md` in the repository (tracked, so it materialises in every worktree).
    Slug: `^[a-z0-9][a-z0-9-]{0,63}$` — lowercase, single path component, no dots, no separators; the
    token `none` is reserved for the escape. Four parts are required of an author; the gate enforces
    three of them (#606 §2 lists three predicates — `## Facts` is the fourth part of the contract, and
    provenance is a judgement a reviewer audits, not a regex), and a brief failing an enforced one is
    refused before the dispatch spawns:

    1. **`## Want`** — at least one line of the human's own words outside fences. The `confirmed:`
       marker does not count as content, and neither does a fenced block (a fence is not body text).
    2. **`## Facts`** — what the conductor looked up, each with its source (a subagent's report, a
       `codegraph_explore` answer, a file path + line). Facts are never the human's job.
    3. **`## Settled decisions`** — a table with a non-blank **decision** cell and a non-blank
       **answer** cell per row. When nothing needed settling, write the zero-decision form
       `none — <why>` instead; an empty row, or `none —` with no reason, is refused.
    4. **`confirmed: <YYYY-MM-DD> by <name>`** — the last non-blank line, with no `<…>` placeholder
       left in it. This is a **record, not authentication**: the gate checks that a brief claims to be
       confirmed, not that the human typed it. Treat it as evidence to audit.

    ```markdown
    ## Want

    Make the factory's front door enforceable: no code from an unagreed plan.

    ## Facts

    - `src/validate.ts:409` is the one pre-spawn seam (`codegraph_explore`, 2026-11-28).
    - The Jev line parser scans every line, so a later `jev:` still satisfies Rule 22.

    ## Settled decisions

    | Decision | Answer | Rationale |
    | --- | --- | --- |
    | Gate scope | the code-writing dispatch only | review/probe/docs need no brief |
    | Escape | `brief: none — <reason>`, warned | a silent pass is what we are removing |

    confirmed: 2026-11-28 by azmeen
    ```

    The interview that produces the brief is `.pi/skills/grill/SKILL.md` — the frontier, one round at
    a time, and the confirmation that ends it.

## Conductor decision rules

Where a check is a **chokepoint** (the verdict parser, the merge guard, the pins) it holds; where
enforcement is a **prose reminder or a conductor step** it drifts. The 2026-10-31 audit of ADRs
0001/0003/0009 found the decisions that still failed were exactly the ones left to conductor
discretion — so they are written here, in substance and with their chokepoint named. These are
process rules: they live in `.pi/skills/**` and `.development/`, **never in `AGENT.md`** (which
ships as product documentation — see `CONTRIBUTING.md`).

1. **No unprompted releases.** The cycle-end ritual ends at *"cycle complete — ready when you
   say"*. A version is named only when the maintainer asks for one, or a defect forces it. The
   `§STATE` Next actions say "release on the maintainer's go" (`references/handoff.md`), and the
   close row says `release: the maintainer's call` (`references/sprint-end-ritual.md`) — the
   *proposal* is what we removed, never the tag.
2. **No deadline ⇒ durable path.** A missing deadline is not permission to move fast; it means
   verify first, act once: background, banked, commit-per-step. Foreground is only for a probe
   whose answer the next step needs inline. This is enforced in code, not just here, in a project
   that opted into its own process checks — two outcomes, one rule (the run must not be killable by
   its own deadline):
   - **the shape can move**: a `high`/`xhigh` dispatch with `background: false` and an explicit
     `timeout` is auto-switched to background (the 30-minute default applies) — ADR 0018;
   - **the shape cannot move** (an effective `always`, or an omitted `background` that the
     `writes`/`always` default keeps foreground): the explicit `timeout` is dropped and the run
     STAYS foreground, where there is no default deadline, so nothing kills it — ADR 0022. This is
     Rule 18's dispatch-parameter clause mechanized: foreground dispatches omit the timeout.

   `force: true` keeps the explicit timeout on either arm. A short foreground timeout loses the
   run's work, because foreground runs persist nothing. This checkout opts in via its tracked
   `package.json` (`brl-subagent.processChecks: true`); users' projects have no such field, so their
   explicit shape and timeout stand. The flag is maintainer process tooling and is never documented
   as a user-facing feature.
3. **"Done" carries its falsifier.** Every completion names the check that would prove it wrong,
   or says "unverified". The PR body's `Verification:` line is where that is written (`pr` skill
   §2); the review record cites it.

## Lifecycle

```
0. ORIENT       read `.development/HANDOFF.md` §STATE (the handoff extension also
                injects it at session start / after compaction), then VERIFY its
                claims with the commands it names — the snapshot describes the
                tree it was written for, not necessarily HEAD (`Verified:`).
                Stale? reconcile before starting work. Contract:
                `.pi/skills/handoff/references/handoff.md`.
                RESUMING AFTER A DROP? Run `node scripts/loop-state.mjs`: it
                prints the six durable observations (dev tip + cockpit status,
                open PRs, every worktree, the ledger tail, bank/review
                artifacts on BOTH sides of the last handoff commit, and the
                declared `In flight:`/`Next action:` as UNVERIFIED prose).
                Exit 2 means a source could not be read — not that the tree is
                wrong; reconcile the prose against the facts before resuming.
1. PRE-FLIGHT   check-repo.sh                 (cockpit checkout; stop on failure)
2. CREATE       git worktree add <path> <branch>
3. PREP         worktree-prep.sh <path> [--force-isolated if bump]  (symlink/install + smoke test)
4. DELEGATE     task with cwd = <path>; subagent commits, pushes, opens PR (body per the pr skill)
5. REVIEW       adversarial review (REVIEW_*.md lives in worktree, gitignored)
6. USER LOOP    review → revisions → approve
7. MERGE        **run `merge-guard.sh <pr> <review-record.md>` first — it is the gate:**
                (a) `gh pr checks` has no failing/pending check, (b) the record names
                `#<pr>`, (c) its last `Verdict:` is approve/approve-with-nits, (d) the
                PR's CURRENT head sha is in the record or a `conductor-verified:` line
                says how the post-verdict commit was verified, (e) `jev-check --log` is
                green, (f) the record carries a `jev-recheck:` line (the classifier's
                answer on the DISPATCH text, run at review time; the writer RESOLVES it
                from the ledger's newest `recheck-<pr>` row — #596) with that provenance
                row, and a `Risk class:` no weaker than the recheck, and
                (g) the PR BODY's `pr-evidence` block recomputes
                (`pr-evidence --check --pr <n>`) — skipped as `(g) not applicable` for a
                body with no block and no count. Any
                failure blocks and lists every reason. The run echoes `pr #<n>`, the
                RESOLVED record path and `record sha256: <hash>` first, so the conductor
                can confirm the gate read the bytes the reviewer produced. Then merge commit to
                `dev` (PRs target `dev`; `dev → main` is the release-time merge commit.
                Never squash — per-issue commits must survive so release notes can read
                them. Never merge a task PR straight to `main`.) Then run
                `codegraph-refresh.sh` — the canonical structural index
                (cockpit/dev) is refreshed AT EVERY MERGE; explicit invocation
                only, never a hook (#230). The refresh asserts coverage AND
                freshness (`indexed_at_commit == HEAD`, OR the delta since it
                touches no `src/**/*.ts` — docs/tooling commits are not
                staleness; `index_state = complete`). CodeGraph is the SOLE
                structural index (ADR 0016);
                graphify is retired.
8. CHECKPOINT   release checkpoint for extension-code changes — conductor
                pauses for the user (rule #6; docs/tests/tooling: none)
9. CLEANUP      worktree-cleanup.sh <path>   (UNCONDITIONAL — auto-derives the branch;
                deletes local + remote heads, never dev/main. Applies to EVERY
                worktree of the unit — implementation AND review worktrees)
10. VERIFY       (rule #9) at the point of use — for C1/C2 changes dispatch a
                live probe and confirm the behavior, verifying what the
                mechanism PRODUCES, not that it exists. Under npm dogfooding
                the installed extension is the RELEASED version, so on-disk
                parity with main is checked at release time (tarball vs the
                tagged commit), not after every merge.
```

The `In flight:` line is the one STATE field with a transition rule: set it when a unit
starts, update it at each impl → review → gate → merge transition, and clear it
(`nothing`) at close. It stays a DECLARATION, never a fact — `loop-state` prints it
beside the worktree/PR facts and labels it unverified prose.

## Dispatch presets (never guess)

Implementation dispatches use the repo-local **`project-implementer`** preset — it carries the SOLID/DRY
quality bar (S/O/L/I/D + the two-occurrence DRY threshold) and the "flag, never fix, code you were not asked
to touch" rule. The shipped **`dev-agent`** preset has no quality bar; do not use it for implementation work.
Reviews use **`project-reviewer`** (its mirror of the same bar, with the required
`SOLID/DRY violations flagged: N` verdict line); plan critiques use **`project-plan-critic`**.

**Pinned: plan critiques run at `thinkingLevel: "medium"`** (maintainer decision, 2026-11-07 — the measured
cost/performance optimum for terra) **regardless of what Jev answers.** This is a standing PIN, not a
per-dispatch judgement: do not escalate a critique because Jev says `high` or `xhigh`, and the dispatch
needs no justification for `medium`. The Jev line is still recorded and still drives the **risk class**;
with the level an observation (#468) there is no deviation rule left to carve out of — the pin and the
record simply coexist.

## Adversarial review dispatch (rule #7 + #8 + #10)

**Classify BEFORE reviewing (Rule 10).** Every change gets a risk class first;
no ritual without a classification:

| Class | When | Review depth |
|-------|------|--------------|
| **C1 — Critical** | State, concurrency, teardown, security, persistence | Full adversarial review (project-reviewer preset, Gate A) |
| **C2 — Significant** | Logic, API surface, cross-module integration | Focused review (targeted concern areas, implementer report + conductor verification) |
| **C3 — Minor** | Display, docs, config, comments, dead code | Conductor diff read only (no subagent review) |

Reversibility is the tiebreaker when the class is ambiguous; new evidence found
during review can reclassify. If unsure, default UP. **Before dispatching the
review, re-run the classifier on the dispatch text** (codemode, blind) and print
it with `jev-check --classifier '<raw answers>' --label recheck-<pr>`. The record
tool then RESOLVES that row (#596): `--recheck` is gone, and the write takes
`--log <absolute ledger>` (or `JEV_PROVENANCE`; a relative `--log` and a missing
ledger are both exit 2). The record carries the resolved line plus
`Risk class: <Cx>`, and merge check (f) refuses a record whose declared tier is
weaker than the recheck — and the writer refuses a same-head rewrite to a
different resolved line (exit 1, `line-mismatch`). The dispatch-time line is a
prediction; the recheck is the merge-time fact. Brief content, dispatch
mechanics, verdict format: `references/review-dispatch.md`.

## When to use each script

- **`check-test-budget.mjs <report> | --flow [--base <ref>] --head <sha> | --declaration`** — the
  test-size policy (v2). The stock ratio is **reported, not enforced**: `src` against a 2.0
  reference with a 1.95 warning band, `scripts` against 1.0 — crossing a reference prints a
  warning and exits 0 (the wall ceiling, 90 s global, is still a finding). What gates is the
  per-PR **flow**: `--flow` measures NET test:source lines from
  `git diff --no-renames --numstat <base>...<head>` (git only; the head need not be checked out)
  and allows `120 + 2 × max(Δsource, 0)` test lines **per surface** — exit 0 within, 1 over,
  2 unanswerable (`unknown-head`, `already-merged`, `diff-failed`; fail closed, so a post-merge
  replay cannot pass). Net lines mean **replacement measures zero**, so a rewrite is never a
  spending event; an accepted limit is that **+120 test lines per test-only PR accumulates**, and
  the reported ratio is what makes it visible. An `over` PR needs a line-start
  `Test budget: <reason>` in its body, judged by `--declaration` (outside fences, blockquotes and
  the pr-evidence block). The other hard check is the **floor**, on both surfaces: every non-test
  source module must be **reachable** from a `*.test.ts` through runtime import edges — a comment,
  a string, `import type … from` and `export … from` are not edges. A third surface, **`skills`**
  (`.pi/skills/worktree/**/*.{sh,py,mjs}`), is **flow-gated only**: no reference ratio and no floor,
  because no measurement says how many test lines a shell script deserves. CI runs the report half;
  `merge-guard.sh` (g) runs `--flow` from this repository's own copy (never the PR tree's).
- **`run.sh [--filter '<trusted shell>'] [--stderr] [--require-filter|--allow-filter-failure]
  [--quiet] -- <command> [args...]`** — wrap EVERY command whose exit status you are about to
  read through a filter (issue #504). `cmd | tail -2; echo $?` reports **`tail`'s** status, not
  the command's: two such measurements certified four failing review records as exit 0 (U1), and
  a tool that had exited 1 was reported as 0 (U4). The helper streams the output unchanged, pipes
  it through the filter, and returns the **command's** status (from `PIPESTATUS[0]`, because
  `pipefail` alone returns the rightmost non-zero — not the command's):

  ```bash
  bash .pi/skills/worktree/run.sh --filter 'tail -2' --stderr -- \
    bash .pi/skills/worktree/merge-guard.sh --check-record ~/.cache/brl-subagent/review-<n>/REVIEW_<n>.md   # exit 1 = rejected; add --pr <n> --provenance <ledger> to bind the recheck row
  bash .pi/skills/worktree/run.sh --filter 'tail -1' -- node scripts/handoff-verify.mjs  # 1 = drift
  bash .pi/skills/worktree/run.sh --quiet --require-filter --filter 'grep -q "^record:"' -- \
    node scripts/review-record.mjs --verify ~/.cache/brl-subagent/review-<n>/REVIEW_<n>.md   # the filter IS the check
  ```

  `--stderr` merges `2>&1` **before** the filter — diagnostics are usually stderr-only (the
  malformed review records print 0 bytes on stdout and ~318 on stderr, so a stdout-only filter
  shows nothing and looks clean). `--require-filter` makes a non-zero filter the exit status (the
  opt-in for "the filter is the check"); `--allow-filter-failure` keeps the default and suppresses
  the warning for a presentation-only filter expected to miss; `--quiet` drops the `$ <command>`
  echo, never a diagnostic. **A non-zero filter is loud by default** — `run: filter exited <n>` on
  stderr naming both statuses — because the default status is the command's and a vacuous `grep`
  would otherwise look like a pass. Usage is 64 and not-found 127, both tagged `run:` so a helper
  failure is never mistaken for a child that legitimately exits 64/127. A producer killed by a
  broken pipe is reported as the producer's own status (141 under SIGPIPE on a normal shell; a
  runner with SIGPIPE ignored reports its own non-zero) — never "completed normally". `--selftest`
  proves the whole table (CI runs it beside the Jev and sprint-metrics selftests).

  **Never put the pipe outside the helper.** `run -- cmd | filter; echo $?` — and
  `run --filter '<f>' -- cmd | filter` — re-read the FILTER's status and re-open the exact defect
  the helper exists to close. The filter goes INSIDE `--filter`; the status is the helper's exit
  code.
- **`check-repo.sh`** — before ANY worktree creation. If it fails, fix the
  cockpit checkout first (`npm ci` once, only while no worktree is linked; or
  `git pull --rebase`). Never create a worktree on a broken source of truth.
  It also runs an **advisory** `codegraph cycles` (1.6.3+; exit 1 = groups
  found): type-only `import type` edges are erased at runtime, so a group is
  not a failure — read the files before treating it as a runtime cycle.
- **`worktree-prep.sh <path> [--include-dev-docs] [--force-isolated]`** —
  immediately after `git worktree add`: provisions node_modules (symlink when
  lockfiles match, isolated `npm ci` otherwise) and smoke-tests vitest, running
  the pre-flight itself. **Do not delegate until the smoke test passes.** Pass
  `--force-isolated` for a dependency-bump task (rule 2); `--include-dev-docs`
  is redundant since #247. The full vitest output is teed to
  `.pi/worktree-prep-<worktree>-<UTC>.log` (gitignored, printed on failure) — a
  flaky verdict always has an artifact to inspect.
- **`worktree-cleanup.sh <path> [--branch <name>]`** — after the PR is merged OR
  closed. Removes the worktree; deletes the branch (auto-derived when `--branch`
  is omitted) from local and `origin` (never `dev`/`main`); then syncs the
  cockpit. The pull is skipped with a warning when the cockpit has uncommitted
  changes. Unconditional; warns if the shared tree is stale.
- **`codegraph-refresh.sh [--repo-root <path>] [--full]`** — after EVERY merge
  into `dev` (lifecycle step 7): runs `codegraph sync` (or `--full` for a
  rebuild) in the cockpit, then `codegraph-check.py`. CodeGraph is the sole
  structural index (ADR 0016); refreshed by this explicit step, never by a hook
  (#230). Needs the pinned CLI (`pnpm add -g @colbymchenry/codegraph@1.6.7` —
  npm's global prefix needs root here; `CODEGRAPH_BIN` overrides the path);
  run `codegraph telemetry off` once (the script also sets `DO_NOT_TRACK=1`).
  Refuses cleanly when the project has no `.codegraph/` yet (init instructions).
  **Version policy:** pinned at **1.6.7** (bumped 2026-12-05; the installed CLI was 1.6.6
  while this text still said 1.6.4 — that drift is corrected with the bump. Full rebuild 4.1 s,
  **8 535 nodes / 32 016 edges** — up from 7 095 / 26 041 at 1.6.4 because 1.6.7 indexes
  settings/object fields; guard green 66/66 modules, 748/748 exports). Awareness: `codegraph upgrade
  --check`. Deliberate bump: `pnpm add -g
  @colbymchenry/codegraph@<v>` → full `codegraph index` → this refresh green →
  update the version here. Never `codegraph upgrade` while pnpm-managed (one
  writer per install; the npm route ships a vendored runtime with no postinstall).
- **`codegraph-check.py`** — after a refresh, and on demand. Verifies module AND
  exported-symbol coverage against `src/*.ts`, asserts freshness
  (`indexed_at_commit` equals HEAD, `index_state = complete` — stronger than the
  retired mtime check), prints a dirty-paths advisory, and states its coverage
  boundaries (what it does NOT check). Exits non-zero on any discrepancy —
  catching the silent refresh failures that issues #173 (missing module) and
  #189 (missing symbols) record. Run from the cockpit.
- **`jev-check.mjs`** — the Rule 22 gate (issue #366). `--line '<classifier-json>'`
  validates the codemode answer and prints the exact
  `jev: <level> (<conf>) · Cx · worktree <y|n>` line (a missing/invalid confidence
  is rejected, exit 1 — the skipped form); `--ledger [path]` audits the calibration
  log — rows dated on/after 2026-10-12 need a confidence or an explicit gap marker,
  offenders print `date + dispatch + cell` and exit 1, and zero parsed rows is a
  hard error (never a silent pass); `--log [path] [--since YYYY-MM-DD]` audits the
  **dispatch artifact** in `.pi/subagent-logs/brl-subagent.log` — every
  `Background agent spawned` task dated on/after 2026-10-28 must carry a valid Rule 22
  line, offenders print `timestamp + task head + reason` and exit 1, zero parsed
  dispatch events is exit 2. `--log` is conductor/merge-time (the log is local and
  gitignored, so it is NOT CI-visible; `--since` re-audits legacy dispatches).
  `--classifier ... --label <name>` appends the printed line to the gitignored provenance log
  (`.pi/jev-lines.log`) — and the review writer reads that log's newest `recheck-<pr>` row back
  to author the record's `jev-recheck:` line (#596: `--log <absolute path>` or `JEV_PROVENANCE`,
  never a discovery); `--line` never appends (refused without `--legacy-line`, no-write with
  it), and `--log --require-provenance` additionally fails a dispatch
  line with no such row — fail-closed (exit 2) when the log is missing or empty. That is
  the check the format cannot make: a hand-typed confidence passes the shape. The writer is the
  other half: `--classifier` refuses (exit 2, no row) a payload with no `api`/`model`/numeric
  `timestamp`/non-zero `usage`, so the four-field summary cannot mint a row — a tripwire against a
  forgotten call, not authentication (a typed payload satisfying the rules passes; #589).
  **`--dispatch --classifier '<raw answers>' --label <name> [--worktree y|n] [--model <id>]
  [--kind impl|review|probe]` is the ONE command a dispatch needs (#500):** it prints the line,
  appends the row, and prints the exact `paste:` text, then the `--settle` command that label
  needs. `--label` is required (exit 2) because a row with no label is invisible to `--settle`
  and to the gate — the review dispatch's `review-<pr>` row was reconstructed by hand three
  times (S4, S5, U1) because printing the recheck line looked like recording the dispatch.
  `--selftest` proves every path with fixtures. CI runs `--selftest` and `--ledger`
  beside the test-budget guard.
- **`merge-guard.sh <pr-number> <review-record-path>`** — the mechanical merge gate
  (lifecycle step 7), wired to the `unreviewed final fix` friction entry (#395
  `77338bf`): CI green, the record names the PR, its last `Verdict:` is
  approve/approve-with-nits, the PR's **current head** is in the record (or a
  `conductor-verified:` line documents the post-verdict commit), `jev-check --log`
  passes, the record's `jev-recheck:` is bound to a `recheck-<pr>` row at no weaker a tier,
  and the PR body's numbers recompute (`pr-evidence --check --pr <n>`). **(g) has two halves and
  both run on every PR:** the test-budget FLOW (`check-test-budget.mjs --flow --base dev --head
  <sha>`, always the cockpit's own copy — a PR cannot ship the rule that judges it) and the body's
  `<!-- pr-evidence:begin -->` block. A `within` flow passes; an `over` flow needs a line-start
  `Test budget: <reason>` outside fences, blockquotes and the pr-evidence block (`test-flow-override`
  when present, `test-flow-undeclared` when absent); an unanswerable flow (`unknown-head`,
  `already-merged`, `diff-failed`) blocks with that named reason. The block half still says
  `nothing to recompute` when the body carries neither a block nor a count — a skip of THAT half
  only, never of (g). Exit 1 lists every failed reason at
  once; run it from the cockpit. The header echoes `pr #<n>`, the RESOLVED record path and
  `record sha256: <hash>` — a relative record path resolves against the caller's cwd, and a
  missing one says `record: <abs path> — not found` instead of a shell error. The block half
  measures the checkout at the PR head (`git worktree list` finds it — normally the review
  worktree; `--pr-tree <path>` names it); the flow half needs no checkout at all. A
  `no checks reported` failure carries the `gh pr view <n> --json mergeable,mergeStateStatus` hint
  (#465), never a pass.
  `--check-record <record> [--pr <n>] [--head <sha>] [--provenance <ledger>] [--shape-only]` is
  the offline half — the same field rules, no `gh`, no network — so a generated record can be
  checked before dispatch; with `--pr` it also binds the `jev-recheck:` line to a
  `recheck-<pr>` row (`--provenance` names the ledger; `--shape-only` skips the row and is the
  pre-#596 output). Write the record with `scripts/review-record.mjs` (#487), never by hand —
  and never pass a line: `--recheck` is gone (#596). `--selftest` covers the record parsing with
  temp fixtures.
- **Re-capture before the gate after ANY post-verdict commit.** The order is
  `git commit` → `node scripts/suite-report.mjs --capture` → `merge-guard.sh`. The capture refuses a
  DIRTY tree (`dirty-tree`, exit 1) before it runs the suite, so the commit really does come first —
  a report must name the tree it measured (#626). The sidecar
  records the head the suite was tested at, and `pr-evidence --check` compares it against the
  PR's `headRefOid`: a report of another head is refused `provenance-mismatch`, **exit 2, never
  a drift**. A docs-only commit moves the expected head exactly as a code commit does, so the
  capture follows the last commit, not the last code change — and what it re-runs is the evidence
  the gate reads. Skip it and the gate answers with a correct, fail-closed refusal that reads like
  a broken gate (#520). Capture from the worktree: the git facts come from the cwd's checkout.

## Notes

- **The cockpit is the `dev` checkout** (`brl-subagent-dev`): it holds
  `.development/`, `.codegraph/` (the structural index), the `.pi/` tools and
  the SHARED `node_modules`. `main` is the pristine release checkout.
- Scripts are bash and run from the cockpit checkout (they resolve the repo root
  from their own location; `--repo-root` overrides); `worktree-prep.sh` runs
  from the cockpit, not the worktree. `sprint-metrics.py` is python3 and derives
  its own session-log source. `jev-check.mjs` is Node ESM and resolves its ledger
  path from the current directory — run it from the repo/worktree root.
- **Autonomous-run notifications are a private channel.** If a private
  `notify` skill is present in `.pi/skills/`, check its channel at each unit
  boundary and at cycle close, and send on unit/cycle completion. A reply is
  steering input — it never authorises a gate, approval, or P0 bypass. Absent
  skill → no channel.
- If a script fails, read its output — it states the mode chosen and why. That
  output is the audit trail.
- **`gh` 2.105+ prints an agent hint on stderr** (`#15077`, suggesting
  `gh event listen`). `stdout` stays data, so never parse a merged stream:
  `2>/dev/null` when reading the result, `2>&1 >/dev/null` when reading the
  hint. `tail -1` on `2>&1` is how a PR URL became an accessibility notice.
- **`gh api` is the fact source; the porcelain lags.** `gh run list` printed
  nothing for a branch while `gh api .../actions/runs?branch=…` returned two
  rows — for about ten minutes (2026-11-22). An empty `gh pr checks` / `gh run
  list` is not evidence of absence; confirm with the API before concluding a
  workflow never dispatched.
- **Closing an issue with a long body is two operations, never one.**
  `gh issue close` takes `--comment <string>` and **no** `--comment-file`
  (measured at gh 2.106.0), so a paragraph-sized comment cannot ride along with
  the close. Write the body to a file, comment, and close only if the comment
  succeeded:

        gh issue comment <issue> --body-file <comment.md>   # exit 0 = the comment exists
        gh issue close <issue>                              # only after the comment's exit 0

  The two are **not atomic**: a comment that succeeded stays on the issue if the
  close fails, and that is a correct state — re-run only the close, never re-post
  the comment. Read the first command's exit status; a failed comment must not be
  followed by a close, because an issue closed with no receipt is worse than one
  left open. Never comment on a real issue to test the sequence.
- The skill is the playbook, the scripts are the enforcement, the docs are the
  written team agreement. Process rules 9-12 and the trust protocol are in this
  skill; the metrics store is `.development/METRICS.md`; the friction log is
  `.development/FRICTION_LOG.md`.
