## STATE

The mechanical snapshot #607 moved out of the index. Read by `node scripts/handoff-verify.mjs` — every
line below is a claim it recomputes, and a drift means the claim is wrong, never the checker.

- **dev** @ `d06a0ad` — **#653, #659, #660 and #665 closed by #668–#671** (merge commits `7b14be5` · `0a3d527` · `e3768cf` · `d06a0ad`, in that order; each gate green, each record approve-with-nits). #669 was rebased onto post-#668 `dev`: the scripts floor re-pointed to **21/21** and a `CLI_SPEC` export added to `scripts/spec-evidence.mjs`, because #668's `check-brief-usage.mjs` fail-closes on a referenced tool that ships no spec. The four issues were closed **manually** — `Fixes #N` in a PR body is inert against a non-default base, and no commit carried a closing keyword, so nothing auto-closes on `dev` or at release (Rule 8 in the worktree skill still states otherwise; that correction is #672). Carried, not fixed: #668 F1/F2 (hook false-positive on prose; foreign `cwd` misresolved) and F4 (O(n²), no size cap); #669 F1 (`--diff` rename-out fail-open) and F2 (`control: preserve` reason is shape-only); #665's flake was **not reproduced** on this host — unverified, not disproven. **v2.9.3 PUBLISHED** (`npm view brl-subagent version` → `2.9.3`, modified 2026-12-06T01:04Z; the GitHub release published at 00:58:36Z and the **Publish** workflow completed green; `push: main` CI green at the merge commit `3c6a839`). **The published artifact was verified against the tag, not assumed:** the npm tarball's non-test `src/` and `CHANGELOG.md` are byte-identical to `git archive v2.9.3`, pi 1.8.0's `parseChangelog` on the *published* `CHANGELOG.md` returns 31 entries with `getNewEntries(entries, "2.9.2")` → 1, and the local `main` checkout is fast-forwarded to the tag. **The running install was deliberately left on the `dev` checkout** (ritual step 9 declined by the maintainer), so the extension under test is the working tree, not the released artifact. (`3c6a839`, release PR #666; the separate `main` checkout fast-forwarded to the tag, `version` 2.9.3, no `## Unreleased` on `main`). The GitHub release is a **draft**: publishing it runs `publish.yml`, which can only *stage*, and npm approval with 2FA is the second gate — nothing was published. `dev` merged `main` and re-opened its `## Unreleased` (`06010d7`), so `check-changelog --branch dev` is green again (`32 sections, 31 versions`). Ritual step 9 was **declined** by the maintainer: the running install stays the `dev` checkout. Prepared on `release/v2.9.3` (PR #666, `release/v2.9.3` (not yet merged, so its sha is on no branch `dev` can see), open and green; ritual steps 1–5 done — the release-ritual's steps 3/4/6 rewritten to a single release branch because `check-changelog --branch main` refuses a `dev`-headed release PR, ROADMAP/AUDIT/TASKS stepped for **both** v2.9.2 (which had skipped step 2) and v2.9.3, version 2.9.3, `## Unreleased` **renamed** to `## [2.9.3] - 2026-12-06`, and pi's own `parseChangelog` on the packed artifact shows 31 entries with `getNewEntries(entries,"2.9.2")` → 1). First capture of the release branch was **red** — `recovery.test.ts` #299-A2, 1021 ms against a 500 ms wall-clock bound, i.e. the graceful path was taken and only the timing assertion failed; 1 of 2 full-suite runs, 0 of 4 isolated — filed **#665**. **#663/#664: the CHANGELOG release format is checked** (`scripts/lib/changelog.mjs` + `scripts/check-changelog.mjs`, six rules each with a code, one CI line `--branch "${{ github.base_ref || github.ref_name }}"`; the scanner IS pi's raw line scan — the first cut skipped fenced headings, which pi reads, so a fenced `## 1.0.0` made pi see a duplicate the check called clean; the pre-existing `changelog-format.test.ts` pin that *required* `## Unreleased` unconditionally was removed to the CLI, because it forbade the correct `main` state). On `dev` the check is green (`31 sections, 30 versions`); on `main` it is **red by design** until the release renames the stale empty section away. **#661/#662: the package now ships its changelog** (add `CHANGELOG.md` to `files`, `pi.changelogPath: "./CHANGELOG.md"`; the missing key was *not* the cause — the tarball had no changelog at all, and `## CHANGELOG.md` at the root was already pi's default; verified through pi 1.8.0's own `parseChangelog`: published 2.9.2 → 0 entries, fixed → 30). **Cycle `jev-removal` closed and #655 delivered**: Unit 1 (PR #656 `7851c17`, C1 review by `openrouter/meta/muse-ember`) deleted `src/dispatch-line.ts`, `jev-check.mjs` (3,767), `provenance-ledger.mjs`, the `noJev` parameter and merge-gate checks (e)/(f); Unit 2 (PR #657 `ed9e8f5`, C3 conductor diff read) deleted the advisory, Rule 22, the `${jev}` template slot and the recheck contract, and added **ADR 0030**. Point-of-use after `/reload`: a `dispatch: probe` with no `jev:` line was accepted and ran while a headerless task stayed refused. −7,418 lines net. Rule 11: `delegation-channel` ×2 → **#658** (P0), `spec-evidence` ×2 → **#659** (P0), `dangling-reference` ×2 fixed in-window, `review-record` → **#660**. Before it, at `3e029d2`:
  **CodeGraph 1.6.4 → 1.6.7** (`c8ed3b2`); **#650 closed** (PR #651 `618edac`); **#648 closed** (PR #649 `1bcc5a0`); **#646 closed** (PR #647 `cc511a2`); **#644 closed** (PR #645 `3ec848b`); **#643 merged** (`5f514a9`); **#552 closed** (PR #639 `405e5e7`); **#562 closed** (PR #638 `3571df1`); **#631 closed** (PR #636 `c46c202`) with **#634** (PR #635 `327cb7b`) and the close receipt (PR #637); on the `guard-reach` cycle: #625 (`0caa945`), #626 (`02f32c3`), #620 (`52230cd`), #616 (PR #624), #621 (`ff7b2e6`), #617 (`812b492`), #615 (`700fe07`), #606's three units and pi 1.7.0 parity (#611).
- **Running install:** the **published package** — `npm:brl-subagent` at `/home/azmeen/.pi/agent/npm/node_modules/brl-subagent`, version **2.9.3** on pi **1.8.0**. Switched on 2026-12-06 by ritual step 9 (`pi remove <dev checkout>` → `pi install npm:brl-subagent` → `pi update --extensions`); `check-repo.sh` reports one install (`npm:brl-subagent`) and the installed `src/` is byte-identical to the `dev` checkout — the dev checkout stays on disk but is no longer loaded, so a `/reload` is required for future working-tree changes to take effect.
- **Board:** `#600`–`#607`, `#609`–`#624` closed as recorded; **`#620` closed by #627 (`52230cd`)**; **`#626` closed by #629 (`02f32c3`)**; **`#625` closed by #630 (`0caa945`)**; **`#632` closed by #633 (`6ba9380`)**; **`#634` closed by #635 (`327cb7b`)**; **`#631` closed by #636 (`c46c202`)**; the close receipt is PR #637 (`2385a2f`); **`#628` was closed as not planned**; **`#648` closed by #649 (`1bcc5a0`)**; **`#650` closed by #651 (`618edac`)**.
  Open: #672 (Rule 8's auto-close claim is untrue for dev-targeted PRs; correction unfiled until now).
- **Suite:** 161 files / **3721** (3720 passed, 0 failed, 1 skipped) captured at `d06a0ad` — measured on
  pi 1.8.0; typecheck clean; docs guards current (**65 modules**, **30 ADRs**). Sizes: `index.ts` 378; `tui.ts` 3,240; `friction-disposition.mjs` 1,726; `delegate-handler.ts` 2,300; `session-manager.ts` 3,597; `mode-runners.ts` 1,572; `background-pipeline.ts` 1,041; `agent-tools.ts` 491; `stop-lineage.ts` 280; `retry-armed.ts` 383; `boot-recovery.ts` 376; `terminal-notifier.ts` 471; `worktree-report.ts` 142; `commands.ts` 137; `unit-params.ts` 113; `atomic-write.ts` 101; `runtime.ts` 50; `brief.ts` 228; `dispatch-header.ts` 226; `background-guard.ts` 295; `lib/handoff-claims.mjs` 1,700; `handoff-verify.mjs` 594.

- **#654 closed not-planned (2026-12-05):** its subject — the `recheck-<pr>` resolver matching a label exactly where the reference said "newest" — was **removed with Jev rather than fixed** (PR #656). The three re-reviewed records for PR #652 keep their r1 confidence as history; nothing reads them any more.

## Open items

The maintainer reset the board on 2026-12-02: the formerly open issues were closed as not planned, not fixed.
References to open issues in the historical notes below describe their state at the time. The dev-to-main merge is
PR #640 (`d86f4ea`); release PR #641 merged v2.9.2 at `ab0397b`, and its GitHub release is published. The first npm
staging run failed because the publish workflow used a shallow checkout; a shallow/full clone reproduced the failure
and fix. PR #642 (`52a9403`) made the publish checkout full-depth; main CI passed and manual staging run 46872841457
staged v2.9.2. Tarballs from the unchanged tag and the workflow-fix commit were byte-identical (SHA-256
`62c817205e1fab94c9a7d993b5ac4083cf8f4926f480ae48b39a01cd348c4134`). The maintainer approved the stage;
`npm view brl-subagent@2.9.2 version` confirms it is live. The separate local `main` checkout was fast-forwarded to `52a9403`.

- **Cycle `proof-and-resume` — #562 amendment approved:** acting on the maintainer's verified 2026-11-30 13:57 reply,
  “Changes approved”; the original spec was approved in the verified 13:42 reply and remains unchanged at `c302761`.
  `critique-562` returned `needs-work`: Jev audit normalization differs from exact matching, heading-only checks can
  pass hollow notes, a dev PR does not auto-close #562, and test evidence was underspecified. Approved amendment
  `1d185dd` is `.development/investigations/issue-562-proof-and-resume-amendment-r1.md` on dev;
  the original banked spec remains in `bank/spec-562-proof-and-resume.md`, critique in `bank/critique-562.md`.
  `critique-562-r2` also returned `needs-work` (provenance cutoff and missing-row control; exact exit taxonomy; an old
  contradictory Jev sentence; pre- versus post-merge closure receipt). R2 amendment `b775cd5`, now on dev,
  addresses these and is approved **for re-critique by the conductor under the delegated grant**; no claim is made that
  the maintainer personally read r2. `critique-562-r3` found an inaccessible approval record, parsed-field rendering
  versus literal-substring ambiguity, and missing negative controls on the three ledger targets. R3 and a sanitized,
  non-authenticating approval record are at `cfa6fe5`, now on dev; r3 was approved by the conductor for
  critique under the grant. `critique-562-r4` returned `needs-work`: it asked for a measured test-suite mutant and
  an unrelated valid row in the scratch ledger. The conductor measured the named `bad-accepted` mutant (baseline
  1/1 pass, mutant 1/1 fail) and recorded r4 at `2c3ebdc`; the fixture prerequisite is explicit there.
  **Maintainer direction:** on 2026-11-30 the maintainer capped critiques at three rounds per unit going forward;
  #562 used four. No fifth critique was dispatched, and its prior verdict remains `needs-work`; the independent
  implementation review verified the resolutions at the candidate head.
  **#562 closed:** PR #638 merged as `3571df1`, issue explicitly closed 2026-11-30T14:45:24Z. Review approved at
  `899a38e` (record sha256 `8b478c7f38f1773330c4b2fadb8db25fbf68eee99a9d4ec25dd7dc87ff73d0df`); gate (a)–(g)
  passed. Two notes and three receipts are pinned by focused tests; the old-cycle ledger retains the same 11 unrelated
  findings. CI checkout uses `fetch-depth: 0` to verify the historical fix SHA. The merged scratch worktree was cleaned.
  **Standing grant:** the verified 13:57 reply asks the conductor to consider and approve subsequent changes on the
  maintainer's behalf within `proof-and-resume`. Record each use; retain all review and merge gates. Scope changes,
  ambiguous goals, releases, force-pushes and `main`/tag rewrites remain stop conditions; no release was authorised.
  **#552 closed:** scope was reordered ahead of #597 to deliver a second independent closure sooner. The reader spec is
  `1bfcdfa` on dev, approved by the conductor under the 13:57 delegated
  grant (not a claim of personal maintainer review). `critique-552` returned needs-work because the plan was only
  referenced, not embedded, and its evidence commands were underspecified; amendment `dfcbc73` supplies the plan and
  controls. `critique-552-r2` returned needs-work on stale handoff conflicts, older artifacts hidden by the handoff
  boundary, PR pagination, and head attribution. Amendment `581d5cf` addresses these; the conductor approved it
  under the 13:57 delegated authority. No third plan critique is dispatched; the independent implementation reviewer
  must verify the corrections. Both the re-critique and implementation Jev classified C1, so C1 review applies.
  PR #639 merged as `405e5e7`, and #552 was explicitly closed 2026-11-30T15:25:45Z. `review-639` approved
  `5c9c42e` with nits and reproduced two mutations; a reproduced missing-boundary false success was fixed at
  `3655e9b` (old 0→expected 2 RED; new 15/15 green). C1 re-review approved with nits at that head (record sha256
  `63fb4595784960422d46756771232801143a28d68db7753a290fbcb8cf2cc3c9`), and gate (a)–(g) passed. The drop test
  used a synthetic subprocess, not a real Pi conductor; that live-harness boundary remains unverified. A positive
  symlink test is a carried nit (the reviewer did execute a live scratch probe). The scratch worktree was cleaned.
  **2026-12-02 reset:** the maintainer chose to merge dev into main, close the remaining board as not planned rather
  than continue process work, and preserve the unmerged #597 brief. The brief is `b75f4b0` on the pushed
  `fix/597-mutant-reachability` branch at `6aa779d`; `../brl-subagent-wt-597` is clean. No #597 implementation is
  running. The former open board was closed as not planned, not fixed.
  The `settle-handlers` ledger has unrelated historical drift; compare findings before/after.

- **Landed: #606 Unit 1 / PR #612** (`370774f`) — the mandatory dispatch header, the signed-brief predicates,
  template kinds, and the routing fix. Reviewed `approve-with-nits` by `openrouter/meta/muse-ember` (record
  sha256 `b34be201…`); `merge-guard` green on all seven checks. Spec: `issue-606-grill-spec-2026-11-27.md`.
  **Release checkpoint is OPEN**: this changed `src/`, so the merged code is not in the published package —
  the maintainer decides between a release and continued dev-checkout dogfooding (a `/reload` activates it
  for the dev install).
- **Landed: #606 Unit 3 / PR #614** (`7940302`) — the factory vocabulary as a *mechanism*: `.development/VOCABULARY.md`
  (four concepts, one ban `worker`→`subagent`), `scripts/check-vocabulary.mjs` (0/1/2 contract, data-shape rules,
  dead-row + `forward`, `*.md` living prose with provable exclusions), the CI line, a `GLOSSARY.md` entry for the
  three refusals, and an `AGENT.md` link. Reviewed `approve-with-nits` by `openrouter/meta/muse-ember`; the first
  `approve` at `60bdb9b` was **superseded** after a cannot-check-reported-as-clean defect was found and fixed
  (`8f70dda`) — the review had verified that path's exit code but not its output.
- **Carried nits from #614** (record, not fixed): the zero-decision regexes in `src/brief.ts` and
  `src/dispatch-header.ts` disagree (`none—why` accepted by one, refused by the other; neither matches the spec's
  `^none —\s*\S`); an `impl` template whose body self-declares its kind skips the render-time `params.brief`
  check; the dead-row check fires on a partial corpus (noise only — gated under cannot-check, exit 2).
- **Landed: #615 / PR #618** (`700fe07`) — `recovery.test.ts` raced its own pid file: `waitUntil(existsSync)`
  then one `readFileSync` read `""` before the grandchild's write landed, so `Number("") === 0` threw
  `bad grandchild pid` (it cost a CI cycle on #614, a PR with zero `src/` diff). Now `waitForValidPid(pidFile,
  timeoutMs = 5000)` polls for a *valid* pid, and the timeout names the file, the timeout and what it observed;
  `readGrandchildPid` registers only a validated pid. Two pinning tests; the existence-only mutant reddens the
  first (`expected +0 to be 42424`) in both the implementer's and the reviewer's independent runs. Reviewed
  `approve` by `openrouter/meta/muse-ember` (record sha256 `aa9a3ca6…`, 0 findings).
- **Landed: #617 / PR #619** (`812b492`) — the guard's durability classifier. It no longer anchors on the
  session's cwd: each tree on the target's **real-path** ancestor chain is resolved from git metadata files
  only (no subprocess, no cache), and is **durable** iff its **common gitdir equals the session's** and it is
  the main worktree, on `main`/`dev`, or named `brl-subagent`/`brl-subagent-dev`. Unreadable metadata fails
  closed with `could not classify …`; a path outside any repository is not protected; a **foreign** repository
  is durable only through a durable ancestor. **Foreground only** (see the reach findings below): the C1 live probe
  proved the classifier end-to-end in a foreground worktree session (own `src/` allowed, cockpit `src/` and
  `presets/` refused, cockpit `.pi/` allowed) — but in **background** delegations the extension is not loaded at
  all, so "closes the pre-existing hole" holds for foreground. Test-first red (`12 failed | 36 passed` against the old guard,
  then `5 failed` for the session-scoped Q12 rows), a 33-test matrix now in CI (the unwired `guard.test.cjs`
  deleted), eight executed mutation receipts. Reviewed `approve-with-nits` by `openrouter/meta/muse-ember`
  (record sha256 `abf2758e…`; it re-executed M4/M5/M6/M8 itself). **Carried minors:** a bare `src`/`presets`
  directory target is unmatched but unreachable via write/edit; `classifyTarget`'s four-stage pipeline is
  accepted as readable. The `+454/0 skills` flow over-allowance is declared in the PR body and accepted by
  the gate (`test-flow-override`). Brief: `briefs/worktree-guard-durability.md`.
- **Reach findings from the #617 live probe:** **#620** (open) — background sessions build their
  resource loader with `noExtensions: true, noSkills: true` (`src/session-manager.ts:1814-1832`, a deliberate
  RCE choice), so the guard is **absent** for the default dispatch shape: a background agent wrote the cockpit's
  `src/` by absolute path in the probe. **#621 (fixed, `ff7b2e6`)** — the guard's `before_agent_start`
  reminder returned a bare string where pi 1.7 expects `{ customType, content, display }`, so the injected
  custom message was empty; it now returns the documented object with `display: false`, the text unchanged,
  and the test row pins the shape (the old string fails it). Live proof (`probe-621-live`, foreground worktree
  from `ff7b2e6`): the reminder is delivered to the model verbatim — before the fix the same checklist saw
  nothing. Reviewed `approve` by `openrouter/meta/muse-ember` (record sha256 `77d8c7dd…`, mutant re-run).
  Neither reached the classifier's verdicts; #620 is about the guard's reach.
- **Landed: #616 / PR #624** (`518261f`, tooling half #623 at `9c419b9`) — `stop_subagent` is dispatch-scoped:
  prefix resolve → family expand → stop every live **automatic transport retry** + the named id, sequentially →
  re-read each record before the word "Stopped". A manual retry is a scope filter, not an immunity (named, it
  stops; unnamed, it is disclosed residue and the call still succeeds). Support: `retryCause` on the identity, a
  durable armed-retry intent with the categorical rule **age may reclaim an intent, never a cancel**, and a
  pre-prompt gate that also refuses to prompt a run whose own record is already terminal. Reviewed
  `approve-with-nits` by `openrouter/meta/muse-ember` after **three** adversarial rounds — round 2 rejected the
  first staleness design (an age bound is unsound: the arm→gate stretch waits behind the spawn queue and a
  per-repo git lock). Record sha256 `f179ffe076d79f89…`; suite 157/3616 at the head; live probe in a separate
  `pi` process (`-e` this tree) showed the dead-target stop reaching the live retry and a 20-minute-old cancel
  still being honoured. **Carried minors:** `armRetry`'s fresh write can erase a pending cancel past the spawn
  bound (latent, unreachable through its sole writer); the belt's message says "cancelled retry" for a
  non-retry spawn. **Residual, deliberate:** a cancel whose spawn never materialises keeps that dispatch's
  not-quiescent disclosure forever.
- **Still carried from #614** (record, not fixed): the zero-decision regexes in `src/brief.ts` and
  `src/dispatch-header.ts` disagree (`none—why` accepted by one, refused by the other; neither matches the spec's
  `^none —\s*\S`); an `impl` template whose body self-declares its kind skips the render-time `params.brief`
  check; the dead-row check fires on a partial corpus (noise only — gated under cannot-check, exit 2).

- **Landed: #610 / PR #611 — pi 1.7.0 SDK parity** (`3789461`). Compatibility found no breaking impact: the sole
  breaking change removes install telemetry, which no `src/` file touches, and the public surface is
  unchanged-or-additive. Four devDependency ranges `^1.6.0` → `^1.7.0`; `typebox` still 1.3.27; no source change.
  The focused review (`approve-with-nits`) found the spec's removals list incomplete — three further removals, all
  unreachable — corrected in `026ef8d`. Spec: `.development/investigations/deps-pi-1.7.0-spec-2026-11-28.md`.
  **Any worktree prepped before the bump must be re-prepped with `--force-isolated`.**

- **Cycle `front-door` — CLOSED 2026-11-28** (opened 2026-11-27T12:30Z, the previous close's instant; closed
  2026-11-28T15:35Z). Close row: `.development/FRICTION_LOG.md` (2026-11-28, `process`). Units: **#609** plan-critic
  preset; **#606 Unit 1** (`370774f`) the front door — grill, signed brief, `dispatch:` header, three outcomes;
  **Unit 2** closed against #607 (`14aef6e`); **Unit 3** (`7940302`) the vocabulary mechanism. Adjacent and
  recorded with it in Unreleased: #616 the stop contract (`9c419b9`, `518261f`), #617/#621 the guard. **Both
  falsifier receipts ran** and each found a defect in its own recipe — (a) `14 impl · 10 signed · 3 escaped · 1
  refused · 0 excluded`, proving the stated spawn source omits the foreground shape (`2fa461d`); (b) r7 FAIL → r8
  PASS → r9 capped (`ea04a7a`, `f949637`), binding from the next want. **Metrics** (`.development/METRICS.md`):
  54 dispatches (10 fg / 44 bg) · 61 spawns · Δ 7 vs allowance 8 · 51 done / 10 failed (83.6%) · 9 transport deaths,
  7 retried, 2 died again · 32 polling · 3 steers / 2 stops. **Rule 11:** **#626** and **#625**, both P0 and both
  mechanical; #599/#602/#603 carried as still-recurring. **Sweep:** five, tagged in the close row. **Release:**
  the maintainer's call — no version named, nothing released, and the dev checkout's `/reload` (which activates the
  merged code and interrupts background agents) is still the maintainer's to make.

- **Landed: #613 (dependabot)** — `vitest` 5.1.0 → 5.1.1, **lockfile only** (`package.json` stays `^5.0.0`), merged `e9b737a` after a
  conductor record (`approve`, C2, `recheck-613`). The PR was **79 commits behind `dev`**, so its green CI ran 150 files / 3450
  tests and proved nothing about what lands; the verification was the *merge result* — `origin/dev` merged into the head in a
  scratch worktree with an isolated `npm ci` → vitest 5.1.1, `tsc` clean, 157 files / 3616, parity with the baseline. Engines and
  peer floor unchanged in both versions; no `@vitest/coverage-v8` or `@vitest/ui` installed, so no paired-version drift. Recorded
  as a post-close friction finding that the cockpit's install was still 5.1.0 when the first capture ran (stale-input class, #626).

- **Landed: #620 / PR #627** (`52230cd`) — a background delegation carries the conductor-named guard. Discovery stays
  off; a **name-only** opt-in (`brl-subagent.backgroundGuard`) resolves inside the conductor's `.pi/extensions/`, is
  loaded by pi's own loader as an **absolute** path, and is verified for **both** handlers before `createAgentSession`;
  absent / broken / handler-less ⇒ **refused pre-record**, after review round 1 also with no orphan `runs/<uuid>`.
  The guard's subject is the **conductor's** repository (common gitdir, from the guard's own module location — never
  `ctx.cwd`); `.pi/extensions/**` is protected; the reminder names the protected root for a foreign child; the conductor
  warns once when a named guard never **armed** (refcount, released on `session_shutdown`). ADR `0029`. Round 1 was
  `changes-requested` (5 findings, record `a08e77d5…`); round 2 `approve-with-nits` (`ae379e69…`, C1, head `d7fe322`).
  **Live probes** (conductor, real provider): F1/F2/F6 refused with the text visible; controls allowed (own scratch
  worktree; a conductor without the opt-in), record `~/.cache/brl-subagent/probe-620/`. **Carried:** the marker residual
  (a background child's count is never released by `dispose()` — suppression-only, never a false warning or refusal) and
  the reminder's byte-identical `.pi/` wording (ADR §7). Filed **#628** (process checks read from the child's cwd).
- **Landed: #626 / PR #629** (`02f32c3`) — one predicate per verifier, from the P0 escalation. `suite-report --capture`
  now **refuses a dirty tree** (`dirty-tree`, exit 1, naming the head and the paths) *before* any side effect; `--mark`
  stays permissive (#513) and its line names head + dirty flag. `handoff-verify` prints `cannot check (<code>) — …` on
  **every** exit-2 path (usage included) and never the drift wording; a success names its denominator
  (`N drift(s) across M claim(s)`). `parseInstall` accepts a **bare** absolute path as well as a quoted one, prefers the
  local path over a package named in the same sentence, and every install verdict quotes the line it read.
  Focused review `approve-with-nits` (C2, record `916c9f23…`), three mutations red as predicted. Carried nits: a quoted
  path keeps its quotes in the refusal message, and `BARE_PATH_RE` truncates at `:` (a rare false negative).

- **Cycle `guard-reach` — CLOSED 2026-11-29** (opened 2026-11-29T02:19:00Z, closed 2026-11-29T05:00:20Z; the boundary is
  the §STATE `Cycle:` field #625 made recomputable, and the METRICS row records the same window). Units: **#620**
  the guard's reach (`52230cd`), **#626** one predicate per verifier (`02f32c3`), **#625** the cycle boundary as a
  field (`0caa945`), **#632** the reconcile exception (`6ba9380`, blocker). Metrics: 17 dispatches (5 fg / 12 bg),
  19 spawns, Δ 2 (1 retry + 1 acknowledged probe start), 16/18 done (88.9%). Rule 11: seven classes, one occurrence
  each, no new P0; both prior-cycle P0s (#625, #626) closed. Close record: `.development/FRICTION_LOG.md`
  (2026-11-29, `process`); dispositions `.development/FRICTION_DISPOSITIONS.md` (window 234–243, 8/8 rows).
  **Release: the maintainer's call.**

- **Post-close units (after `guard-reach` closed, before a new cycle):** **#634** — the live-index row
  stubbed the cycle-ledger read with `[]`, so the first real close reddened the shipped suite; it now
  asks the production probe (`327cb7b`). **#631** — the suite inherited the harness's
  `BRL_SUBAGENT_DEPTH` / child marker and 12 rows across three files diverged (the issue named two; the
  third pinned depth only in `afterEach`). The fix strips both keys per test file in a second
  `setupFiles` entry, pins the runner's depth **export** with a real-spawn e2e row (mutation-verified:
  `expected '1' to be '2'`), and sets both keys on the existing CI suite step so CI *is* the nested
  conductor (`+118/0 src` against the 120 allowance). **PR #637** — the close receipt:
  `handoff-verify --close` refuses a `Verified:` commit whose own index still said `open`, which is
  exactly how the `guard-reach` close shipped a red tree. Close-time only by design (the steady-state
  claim is false at every merge). Two carried nits from review 636 (a setup-files comment, the e2e
  row's file-wide skip convention) are recorded in `REVIEW_636.md`.

- **Filed separately:** the `noJev` guard accepts exponent-form numbers (`1e+21`, `1e-7`) through the real coercion
  path — a shipped-code defect, not a Unit 1 deliverable.
- **#590 / #597 / #598** — the size-claim grammar residual, and two evidence rules a critic has to hold.
- **#570** — the gate's `--selftest` runs in CI now; five scripts still have no rule coverage.
- **ADR amendments pending:** 0009 (retry snapshot carries `task`), 0003 (lineage/metrics source), 0006
  (slotless templates unusable).
