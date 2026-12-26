# Release ritual

**Contents:**

0. Cycle close (conditional — when the maintainer declared this release as the cycle end)
1. Inventory version references
2. `.development/` docs
3. Release branch (`release/vX.Y.Z`, cut from `dev`)
4. Bump (on the release branch)
5. Docs that ship (on the release branch)
6. Commit, release PR merge, re-seat `dev`, handoff, tag
7. Release note as a GitHub DRAFT
8. Graph — no release-time step
9. Switch the running install back to the published package
10. Friction log

Run this on every release. **Step 0 is conditional:** at release planning the maintainer
declares whether this release closes the cycle; if yes, run the **cycle-end ritual**
(`references/sprint-end-ritual.md`) BEFORE any release doc is written — its outputs (metrics
row, board state, candidates) are final inputs to step 2 and to the next cycle's opening.
If no close was declared, skip step 0. **Step 1 exists because it was skipped once** — the
v2.3.5 bump shipped three stale version strings (README `Version: 2.3.4`, the
README git-install example `@v2.3.4`, and the AGENT.md header `(v2.3.4+)`)
because nothing checked them and no test pins them.

**Order matters: the version inventory first, then the release branch, the bump, the shipping docs, the
release PR merge, and the tag.**

1. **Inventory version references** — every place the outgoing version appears:
   ```bash
   grep -rn "<old-version>" package.json package-lock.json README.md AGENT.md \
     CHANGELOG.md .development/ .pi/skills/worktree/ | grep -v node_modules
   ```
   Update every *current-state* hit (README header, doc headers). Leave
   *historical* hits (CHANGELOG entries, `.development/` history, the friction
   log). AGENT.md carries no version stamp by design (#166), so nothing to
   update there.
   **Every `CHANGELOG.md` hit in this grep is historical** — `## [2.9.0]`,
   a transitive `yaml@2.9.0`, the engines `>=22.9.0` — and the changelog is an
   *output* of step 5, not an input: the new `## [2.9.x]` heading is load-bearing
   (pi's Extension Updates notice reads it), so it appears by writing the release
   entry, never by editing this list.
2. **`.development/` docs** (TRACKED since #247 — doc updates are direct-to-dev commits):
   - `ARCHITECTURE.md` — **no release-time edit**: it is version-free by design and its
     module map is generated + CI-checked (`npm run docs:arch`, issue #249)
   - `METRICS.md` — the cycle's row, already final from step 0 (see the
     cycle-end ritual — `references/sprint-end-ritual.md`); if no close was
     declared, run the metrics script now for the release record
   - Archived and retired docs under `.development/` are history and are never edited at release.
   - Live handoff state (`.development/HANDOFF.md`, `.development/handoff/state.md`) is updated in the
     step 6 handoff-only commit on `dev`, never in the release PR.
   - `.development/FRICTION_LOG.md` is the step 10 destination.
   Release-facing doc edits are `CHANGELOG.md` and the `README.md` version and test-count steps (step 5).
3. **Cut the release branch (`release/vX.Y.Z`, cut from `dev`) — no merge yet.** The bump and the
   changelog promotion (steps 4–5) happen **on that branch, before the release PR merge in step 6**, so
   what arrives in `main` is already a released tree.

   This replaced the old shape — merge `dev` → `main`, then push the bump straight to `main` — because
   that shape cannot pass its own gate any more: `scripts/check-changelog.mjs --branch main` runs on every
   PR with `base = main` and refuses a tree carrying `## Unreleased` (#663). A `dev`-headed release PR is
   therefore *correctly* red, and v2.9.2 is what the old shape produced: a bump that inserted a heading
   instead of renaming the section, leaving an empty `## Unreleased` on `main` and no release notes for
   anyone reading the package.

   - **Auto-close fired?** The PR body must list **one `Fixes #N` per line** — a comma-separated list does
     NOT close (friction `fixes-keyword-omission`, recurrence: v2.4.0 auto-closed 3 of 13). Verify after the
     merge and close stragglers with a status comment naming the release commit. (A `release/*` head is not
     `dev`, so the auto-delete rule no longer endangers the integration branch — but the closure rule is
     unchanged.)
   - **Then re-seat `dev`.** After the merge, `dev` is an ancestor of the release commit, so
     `git fetch origin main && git merge --ff-only origin/main && git push origin dev` puts both branches on
     the release. **Then re-create an empty `## Unreleased` on `dev` in its own commit** — the check requires
     one on `dev` and forbids one on `main`, so forgetting this reddens the next `dev` PR rather than
     silently losing the working area.
4. **Bump** — on the release branch: `npm version <X> --no-git-tag-version` (updates `package.json`
   **and** `package-lock.json`).
5. **Docs that ship** — on the release branch: `README.md` version header; `CHANGELOG.md` release entry
   (newest-first, project voice). **The heading is load-bearing:** move the
   `## Unreleased` entries under `## [X.Y.Z] - YYYY-MM-DD` (h2, **no `v` prefix**).
   **Rename, never insert.** At release, `## Unreleased` becomes `## [X.Y.Z] - YYYY-MM-DD` — the
   heading is *renamed*, not added below a left-behind empty section. **`main` carries no
   `## Unreleased`**; `dev` does (it is the working area), and `dev` re-creates an empty one after
   the release branch merges into `main` and `dev` fast-forwards back in step 6.
   `scripts/check-changelog.mjs --branch <name>` is the enforcement; v2.9.2 shipped the empty
   section on `main` because this sentence did not exist.
   pi 1.5.0+ reads package changelogs for its "Extension Updates" notice and
   matches only `## ` version headings; `### vX` parses as nothing
   (`docs/packages.md#show-a-changelog`). `src/__tests__/changelog-format.test.ts`
   pins the format. *(The git-install example tag was dropped in
   #171 — npm is the sole user-facing install/update path.)*

   **The test-count claim is mechanical now (issue #469):** `README.md`'s
   `"<N>+ test suite"` line is an output of the release, not a hand edit. Against the
   release run's JSON report, bump then prove it:

   ```bash
   node scripts/check-readme-test-count.mjs <vitest-json-report> --bump    # floor(actual/100)*100
   node scripts/check-readme-test-count.mjs <vitest-json-report> --strict  # truth + 100-test limit
   ```

   `--bump` is idempotent and says so when the suite shrank (the claim moves down).
   The release PR's CI is the mechanical enforcement: `--strict` runs only there
   (base `main`) and on the push to `main`, never on a task PR — a branch cannot satisfy
   a property of the merged tree.

   **Tarball smoke, user path (issue #415):** before publishing, `npm pack` the
   release commit and exercise the tarball from a temp project **without** the
   `brl-subagent.processChecks` field — one explicit `background: false` +
   `timeout` dispatch must keep its foreground shape and timeout, and a line-less
   task must spawn. The process checks are maintainer-only; this is the check
   that they are inert for users.
   **Isolate the *probe*, or it tests the wrong thing.** `pi install <tgz>` under a
   fresh `PI_CODING_AGENT_DIR` still prints "Installed" into the **user** registry,
   and a copied `settings.json` carries the user's package list (including this
   checkout) into the run. What works: a clean `{}` settings, then
   `pi -ne -e <unpacked dir>` with `PI_OFFLINE=1` and a pinned `--model` — the
   extension under test is the unpacked directory and nothing else is loaded.
6. **Commit, release PR, re-seat `dev`, handoff, tag** — `chore: bump version to <X>`, committed **on the
   release branch**. The commit carries only `package.json`, `package-lock.json`, `README.md`,
   `CHANGELOG.md` (`.development/` docs are tracked now — commit them separately, so the bump commit stays
   code + shipping docs only).

   Push the release branch, open the release PR `release/vX.Y.Z` → `main`, and merge it with a merge
   commit, never squash. Because the bump travels through the release PR, `main`'s protection is
   *satisfied* rather than bypassed — no direct push to `main`.

   - **Auto-close fired?** The PR body must list **one `Fixes #N` per line** — a comma-separated list does
     NOT close (friction `fixes-keyword-omission`, recurrence: v2.4.0 auto-closed 3 of 13). Verify after the
     merge and close stragglers with a status comment naming the release commit. (A `release/*` head is not
     `dev`, so the auto-delete rule no longer endangers the integration branch — but the closure rule is
     unchanged.)
   - **Then re-seat `dev`.** After the merge, `dev` is an ancestor of the release commit, so
     `git fetch origin main && git merge --ff-only origin/main && git push origin dev` puts both branches on
     the release. **Then re-create an empty `## Unreleased` on `dev` in its own commit** — the check requires
     one on `dev` and forbids one on `main`, so forgetting this reddens the next `dev` PR rather than
     silently losing the working area.
   - **Update the handoff on `dev`.** In a handoff-only commit on `dev`, record `Verified: <merge>`, the
     suite capture at the merge, and the install/release-checkpoint state; verify with
     `node scripts/handoff-verify.mjs`.
   - **Tag the merge commit** — `git tag vX <merge> && git push origin vX`, **not** the bump commit, and let
     the release rest on that PR's CI: it is the last run that saw the exact tree being tagged.
7. **Release note as a GitHub DRAFT** — create the draft pinned to the merge commit:

   ```bash
   gh release create vX --draft --target <merge> --title "…" --notes-file <file>
   ```

   The tag already points at `<merge>` from step 6; the draft is pinned to the same commit. Then tell the
   user where to review it. **The user publishes it** — and that publish is what triggers `publish.yml`.
8. **Graph — no release-time step** (ADR 0011/0012/0016). The canonical structural index describes the
   **cockpit (`dev`)** and is refreshed at every merge into `dev` by `codegraph-refresh.sh` (lifecycle
   step 7). A release changes `main`, which the index does not describe — and there is no hook to fire on
   the bump commit (#230, #314).

   The refresh discipline still applies **at merge time** — never trust that a refresh succeeded:

   ```bash
   python3 .pi/skills/worktree/codegraph-check.py
   ```

   The check verifies module coverage AND exported-symbol coverage against `src/*.ts` on disk, asserts
   freshness (`indexed_at_commit == HEAD`, **or** the commits since it touch no indexed source — a
   docs/tooling/records commit is not staleness, and the check names the changed files when a `src/`
   change is real), requires `index_state = complete`, prints its coverage boundaries, and exits
   non-zero on any discrepancy. It is
   mechanical because the old failure was silent (a refresh missing `src/paths.ts`, issue #173; a rewrite
   that lost the day's symbols, issue #189) — and that whole failure class left with the LLM layer: a
   `codegraph sync` on a docs-only tree is a no-op.

   The graphify shrink-guard procedure is retired with the tool; see ADR 0016 and the friction log
   (`graphify-completeness-guard-refusals`).
9. **Switch the running install back to the published package** — *only after the
   staged publish is approved*, never before.

   If the local development toggle is in use (`pi install <path>`, see the
   local-path toggle — `references/local-development.md`), the running extension
   is a **working-tree checkout**, not the released artifact. Restore the
   shipped path:

   ```bash
   pi remove /abs/path/to/brl-subagent-dev
   pi install npm:brl-subagent
   pi update --extensions
   # then /reload
   ```

   **Timing is load-bearing.** Switching *before* the staging approval reverts the
   running extension to the previous published version — silently dropping every
   fix in this release. Approval first, then switch.

   And never leave both loaded: dedupe is by resolved absolute path, so a
   local-path install plus an npm install register duplicate tools and commands.
   The dev checkout itself can stay on disk for the next cycle — it is the
   *install* that changes, not the directory.

10. **Friction log** — one line per unexpected or inefficient outcome, logged as
   it happens, not deferred to the end. The release ceremony's own friction
   (staging approvals, packager surprises, protection bypasses) belongs to the
   NEXT cycle; a defect the release surfaces in the closed cycle's work is a
   **post-close finding** on the closed cycle.

**Current release channel (v2.3.5+):** `.github/workflows/publish.yml` — OIDC
trusted publishing, **staged** (a maintainer approves with 2FA at npmjs.com →
package → Staged Packages). Publishing the GitHub release does **not** put the
version live; the approval does. The running extension then updates via
`pi update --extensions` (the release checkpoint, rule #6).
