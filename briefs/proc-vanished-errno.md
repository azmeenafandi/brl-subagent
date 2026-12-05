# Brief — the vanished `/proc` read (`ESRCH`), the false survivor report, and the refused group kill

Slug: `proc-vanished-errno` · grilled 2026-12-05, one question at a time, six decisions.
Issue: #644 (`recovery: a vanished /proc read is ESRCH, not only ENOENT — the scan reports an
unsignalled survivor and refuses a reaped leader's group kill`).
Ship shape: **one unit**, one PR, two commits (`proc.ts` classification, then the test-side rule).

## Want

> "Please investigate the failed check for PR #643."

> "Run a thorough recon to find the exact areas to fix and brief me on what is to be done first. Do
> not create a ticket until I give the go-ahead."

> "C. The failed test on PR #643 is what instigated this investigation. Now that we have gotten the
> shape of the fix, we can now create a detailed issue along with the findings and decisions made
> during the grilling round. I suggest merging PR #643 before creating the issue ticket."
> — the maintainer, 2026-12-05.

The failed check must stop being a flake people re-run, the defect behind it must be fixed at its
source, and the trace must reach whoever meets that red check next.

## Facts

Sources: `probe` = the conductor's measurements in this session (bash probes in the private scratch
root; a throwaway linked worktree for the vitest reproduction, removed afterwards); `codegraph` =
`codegraph_explore` answers the same day; file:line is `dev @ 5f514a9` unless stated.

| # | Fact | Source |
|---|---|---|
| F1 | `groupHasMembers` lists `/proc`, skips the leader, and reads each listed pid's `/proc/<pid>/stat`; **only `ENOENT`** is treated as "the member vanished mid-scan" — every other failure makes the inspection PARTIAL (`undefined`). | `src/proc.ts:214-248`, skip at `:234` |
| F2 | A task reaped between the listing and its read is answered with **`ESRCH`, not `ENOENT`**: held-fd control 400/400; real scan under foreign churn 48 `ESRCH` vs 25,462 `ENOENT` in 10,291 scans (1,718,042 reads). `ENOENT` = gone at open; `ESRCH` = opened, task released before the read. | probe |
| F3 | UNKNOWN is treated as *not dead*, the marker guard refuses every signal, and `refusedForceKillGroup` reports the pid as a survivor because the group is not *provably* empty — the survivor list is the only place it appears. | `src/kill-escalation.ts:295`, `:309-310`, `:266-273` |
| F4 | The whole chain reproduces deterministically on the unfixed tree: force `ESRCH` for one listed sibling → `groupHasMembers(leader) === undefined`, `reapPids([leader]) === [leader]`, zero direct and zero group signals — the CI assertion (`expected [ 3631 ] to deeply equal []`) with `killCalls`/`groupCalls` empty. | probe: `recon-vanished-errno.test.ts` in a throwaway worktree |
| F5 | The candidate patch (vanished set `{ENOENT, ESRCH}` in both readers) is green: the probe, `proc.test.ts`, `recovery.test.ts`, `kill-escalation.test.ts`, and the full suite (162 files / 3,736 passed / 1 skipped including the probe file). | probe |
| F6 | `pidGone` carries the **same ENOENT-only rule**; its consequence is the opposite direction: a leader reaped between `kill -0` and the stat read is "alive but foreign", so the guard refuses the group `SIGTERM` **and** the final group `SIGKILL`, and our orphan tree survives. No wrong process is signalled. | `src/proc.ts:329-335`, `src/kill-escalation.ts:266-273` |
| F7 | The A.1 `T1` fixture forces the liveness sample and relies on a genuinely reaped pid, i.e. it exercises `ENOENT` only — it is **not** a tripwire for the `pidGone` half. | `src/__tests__/recovery.test.ts:1426-1490` |
| F8 | The `#299 fix A.2` fixtures pin the fail-safe: a refused final group SIGKILL over an unknown or live group is reported as a survivor with no signals. Any "make unknown read as empty" overshoot reddens them. | `src/__tests__/recovery.test.ts:1592-1726` |
| F9 | `src/__tests__/fixtures/fs-mock.ts` is the transparent shared seam both `/proc` suites import; it can force `readdirError`, `dirEntries`, `statErrors` (per path) and `statContents`, so `ESRCH` is forceable deterministically without a real reaping race. | `src/__tests__/fixtures/fs-mock.ts` header |
| F10 | PR #643 (vitest 5.1.1 → 5.1.2, lockfile only) merged as `5f514a94`; the cockpit was refreshed with `npm ci` (vitest 5.1.2) and the suite re-captured at that head: 161 files / 3,736 tests, exit 0. | `gh`, `suite-report --capture` |
| F11 | The flake's prior records are wrong: the 2026-11-14 row calls it load-only/pre-existing, and the 2026-11-18 archive says the A1 family "is fixed by #455". The measured mechanism is neither. | `.development/FRICTION_LOG.md`, `.development/HANDOFF-ARCHIVE-2026-11-18.md` |

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| What the fix is worth paying (Q1) | **One unit with the plan critique skipped**, the reason recorded in the spec; delegated implementation, **independent review + gate (a)–(g) kept**. | The design search is already paid (mechanism measured, falsifiers built); review and gate are what catch this repo's recurring classes, and this touches signals to live processes. |
| `pidGone` in scope (Q2) | **Yes — same unit**, its own unit test and mutant. | One errno policy must not be half-applied; a separate unit would cost a second review for one line and would never be scheduled. |
| What the scan may say when it cannot verify (Q3) | **No reporting change**: the unknown-vs-live conflation is a doc residual on `refusedForceKillGroup`. | Nothing in the tree branches on the distinction and the operator action is identical; a consumer-visible field deserves its own unit. |
| Test-side reach (Q4) | **Local fix + the rule written in `fixtures/fs-mock.ts`'s header.** No sweep of the already-deterministic fixtures, no mechanised guard. | The fixture header is where the next `/proc`-test author stands; a sweep spends review surface on tests that force their state, and a guard cannot tell a stubbed reader from a real one. |
| Cycle boundary (Q5) | **Join the open `proof-and-resume` cycle**; the close ritual disposes the `ccd2033` row in its window. | The label is wayfinding, not a contract; closing now or opening a themed cycle for a two-line repair is ceremony before code. |
| The unit's public trace (Q6) | **A detailed issue (#644) + the fix PR closing it**, filed **after** merging PR #643. | The failed check instigated the investigation; the issue is where the findings and the grilling decisions survive for the next reader. |
| Test mechanics (conductor's, recorded) | Parametrise the existing `T1` fixture over `{ENOENT, ESRCH}` rather than build a second real-process fixture; the reused-pid test asserts the fixture truth with a **bounded-retry** pre-assertion and then injects `groupHasMembers: () => false` for the reap. | Same fixture proves the consequence for both errnos; the stub keeps the test's subject (the guard) deterministic; the bounded retry keeps the fixture claim honest without re-introducing a scan-dependent flake. |
| Code shape (conductor's, recorded) | One **private** `VANISHED_READ_CODES` set in `src/proc.ts` shared by both readers, no new export; the three ENOENT-only doc blocks updated. | No export means no module-surface change (`docs-arch` guards untouched); one policy in one place. |

## Acceptance (what the implementation must satisfy)

- Unit pins in `src/__tests__/proc.test.ts`: `ESRCH` on a listed pid keeps the scan going (a later real
  member still yields `true`; a lone `ESRCH` entry yields a positively-empty `false`); `EACCES` stays
  `undefined`; `pidGone`: `ESRCH` ⇒ gone, `EACCES`/parse anomaly ⇒ not-gone, `Z` ⇒ gone.
- Deterministic integration pins in `src/__tests__/recovery.test.ts`: (i) `ESRCH` on a listed sibling ⇒
  `survivors: []` and no signals (red before the fix); (ii) `T1` over `{ENOENT, ESRCH}` — a reaped
  leader's group `SIGTERM`/`SIGKILL` land and the stubborn member dies.
- Mutants, each measured red: M1 revert the vanished set to `ENOENT`-only; M2 revert `pidGone` only
  (T1 must stay green — it is not the tripwire); M3 make an ambiguous inspection read as empty
  (`false`) and watch the four `T-new*` fixtures fail.
- Full suite green; `npx tsc --noEmit`; `check-imports.mjs`; `check-test-budget.mjs --flow`.

confirmed: 2026-12-05 by Azmeen
