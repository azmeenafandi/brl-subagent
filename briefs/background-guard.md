# Brief — a background delegation can carry a required guard (#620)

Slug: `background-guard` · grilled 2026-11-29, one question at a time, eight decisions (Q12–Q19).
Issue: #620 (`tooling: the worktree-guard never loads in a background delegation — rule #5 is unenforced for the default dispatch shape`).
Ship shape: **one C1 PR**, with an ADR, and the cockpit opted in inside it.

## Want

> "1) Recon the relevant parts of the codebase, using codegraph extensively before resorting to scoped greps.
> 2) Deploy subagents to explore potential solutions. 3) Grill me on genuine decisions requiring maintainer
> decisions; one question at a time. 4) Once sufficient details are surfaced, update the issue on GitHub with the
> decision. 5) Handoff to the session on tab 2 in this session, telling the conductor to start a new cycle with #620
> being the first item on the cycle."
> — the maintainer, 2026-11-29, stating the want and the sequencing.

#620: a background delegation builds its resource loader with extension discovery off for a stated RCE reason, so the
repository's policy guard never loads and rule #5 has no mechanical enforcement for the **default** dispatch shape. A
live probe wrote the cockpit's `src/` by absolute path from a background agent. The want is enforcement restored
**without** importing model-chosen code.

## Facts

Sources: `probe-620-sdk` = the executed SDK harness (2026-11-29, `deepseek/deepseek-flash`, facts inline; stub stream
function, real agent loop — no provider contacted); `design-620-shapes` = the design analysis (same day,
`gpt-6.1-terra`, scratch probes against real git repositories); `conductor` = codegraph/source reads the same day.
Tree: `dev @ 399ef2d`.

| # | Fact | Source |
|---|---|---|
| F1 | Background sessions build their own `DefaultResourceLoader` with `noExtensions: true, noSkills: true` (`src/session-manager.ts:1904-1912`); the comment above (`:1893-1903`) states the RCE rationale: without a loader, `createAgentSession` imports extension/skill code from the model-chosen `cwd` into the conductor's process, and background mode has no trust prompt. | conductor |
| F2 | The background tool set defaults to `read, bash, grep, find, ls, write, edit` (`:1932`) — `write`/`edit` are live and ungated. | conductor |
| F3 | The guard is a pi extension with a default-export factory `initWorktreeGuard(pi)` registering `tool_call` (blocks; fail-closed on unclassifiable) and `before_agent_start` (the reminder, #621). Durability is judged against **the acting session's** repository (`:349-376`); the install-through-symlink check reads `process.cwd()` (`:425`, `:428`); `REPO_ROOT` is captured at import (`:73`); the whitelist includes `.pi/` (`:129-138`). | conductor, codegraph |
| F4 | `DefaultResourceLoaderOptions` accepts `extensionFactories?: InlineExtension[]` and `additionalExtensionPaths?: string[]`; **both load under `noExtensions: true`** (executed: `extensions.length: 1`, `errors: 0`, handlers `tool_call`/`before_agent_start` present). | probe-620-sdk §1–2 |
| F5 | A **relative** `additionalExtensionPath` resolves against the **loader's `cwd`** — the child's, LLM-chosen — not `process.cwd()` (executed: a file present only in the loader cwd loaded; one present only in the process cwd produced `Extension path does not exist`). **Absolute paths only are safe.** | probe-620-sdk §2 |
| F6 | A handler's `ctx.cwd` is the **child/session** cwd, never `process.cwd()` (executed with differing process/loader cwds; source: `runner.js:201,210`, `agent-session.js:213,3089`). | probe-620-sdk §3 |
| F7 | The block result is `{ block?, reason?, terminate? }`; the loop converts it to an error tool result. A handler that **throws** is caught by `prepareToolCall` and becomes an error tool result — **fail-closed**, nothing executes. `before_agent_start` fires for SDK-created sessions. | probe-620-sdk §3 |
| F8 | Handler order is path extensions then inline factories; the loop returns on the first `block`. A block always wins; `{block:false}` merely replaces the accumulated result. | probe-620-sdk §4 |
| F9 | Load failures and registration conflicts land in `loader.getExtensions().errors`; `reload()` does **not** throw. This repository reads neither, and the background caller takes only `session` from `createAgentSession` (`src/session-manager.ts:1921-1934`). | probe-620-sdk §6; design-620-shapes |
| F10 | `replaceable` concerns registration collisions only, never handlers; a guard should keep the default `replaceable: false` and register no tools. | probe-620-sdk §5 |
| F11 | The package ships `src/` but not `.pi/`; the guard states in its own header that it is internal, non-shipped process tooling. Moving policy into `src/` changes the distribution boundary. | design-620-shapes; `.pi/extensions/worktree-guard/index.ts:1-8` |
| F12 | `processChecks` is fail-open, is documented as maintainer process checks (ADR 0019) rather than consent to run this policy, and any third party can set it. | `src/project-flags.ts:9-20,36-51`; `.development/decisions/0019-project-process-checks.md` |
| F13 | With the guard scoped to the child's repository, a child delegated into an **unrelated project** leaves this repository's checkouts non-durable-for-session, so the cockpit's `src/` is writable by absolute path even with the guard correctly loaded. | design-620-shapes (scratch probe wrote the main checkout while the worktree's `git status` stayed clean) |
| F14 | The guard's own source lives under `.pi/extensions/`, which its whitelist permits an agent to write — the guard does not protect itself. | `.pi/extensions/worktree-guard/index.ts:129-138` |
| F15 | No live-provider probe exists: the SDK facts were established with a stubbed stream function, which exercises the real agent loop, hook install and extension runner but not a provider stream. | probe-620-sdk limit |

## Settled decisions

| Decision | Answer | Why |
|---|---|---|
| Where the guard's code comes from, and what authorises it (Q12) | **A specific opt-in naming the guard**, resolved against the conductor's project root; published users untouched unless they opt in. | Keeps the distribution boundary (`.pi/` is not shipped), makes consent specific rather than borrowing a fail-open flag with a different meaning, and never reads a path the model can influence. |
| Which repository a child's guard protects (Q13) | **The conductor's repository only**, passed in explicitly; the child's own session repository is not our policy's subject. Foreground is unchanged (the two coincide). | The rule is *this* repository's rule; expressing it against the conductor's repo is what the foreground path already does and it survives the child being pointed anywhere. Applying our checkout policy to a foreign project would be the over-reach Q12 rejected. |
| What "required" means (Q14) | **Refuse the background spawn** when the named guard is absent, errored, or loaded without its handlers; **warn once at conductor start** when process checks are on and the guard is not loaded. Pre-spawn refusal ⇒ no agent record. | `reload()` never throws and failures land in `errors` (F9), so "required" is only real if checked. The conductor-side warning is the cheap half that ends the silence that let #620 hide. |
| Mechanism (Q15) | **Explicit path** via `additionalExtensionPaths`, `noExtensions: true` untouched; **absolute only**, resolved against the conductor project root, realpath contained, no symlink escape. | Pi's loader imports it (one mechanism, one module instance); our shipped `src/` must not import project TypeScript; F5 makes absolute containment load-bearing, not stylistic. |
| Tamper resistance (Q16) | **Narrow the whitelist: `.pi/extensions/**` becomes protected**; the rest of `.pi/` stays as it is. | The guard cannot enforce a rule that lets the agent rewrite the guard (F14). A hash pin in `package.json` would live in a file the same agent can edit, so it would mean nothing. |
| The opt-in's shape (Q17) | `"brl-subagent": { "processChecks": true, "backgroundGuard": "worktree-guard" }` — **name only**, resolved to `<conductorRoot>/.pi/extensions/<name>/index.ts`; absent or `"none"` means off, silently. | Same file and reader as `processChecks`, no new format, one resolution surface whose containment is provable. |
| What a child sees of the rule (Q18) | **Keep the reminder; name the protected repository when it differs** from the child's own. | The reminder is the only signal for the `bash` blind spot; an unqualified "THIS repository" in a foreign-cwd child would misstate the subject. Both variants pinned. |
| Ship shape (Q19) | **One C1 PR with an ADR**, cockpit opted in inside it, `probe-620-sdk`'s facts carried into the ADR's threat model. | Two PRs would create an intermediate state that looks enforced and is not (the guard would still be child-scoped); the ADR is what stops a future author simplifying the resolution rules back to `ctx.cwd`. |
| Install-through-symlink check (consequence of Q13) | Uses the **acting session's** cwd (the child's) for its subject, not `process.cwd()`. | F3/F6: `process.cwd()` in a child is the conductor's checkout, so the current check would judge the wrong tree. |

## Contract (what the implementation must satisfy)

- `backgroundGuard` is read from the conductor project's `package.json` `brl-subagent` block. A name resolves to
  `<conductorRoot>/.pi/extensions/<name>/index.ts`; the resolved **real path** must lie inside the project root; a
  relative path, a `../` escape, or a symlink leaving the root is a named refusal.
- The child's loader keeps `noExtensions: true, noSkills: true` and gains **one** entry in `additionalExtensionPaths`
  (absolute).
- After `reload()`, verify the named guard is present **and** that it registered a `tool_call` handler **and** a
  `before_agent_start` handler (F4/F9). Absent, errored, or handler-less ⇒ **the spawn is refused pre-spawn**, with a
  named reason, before any agent record exists.
- The injected guard is constructed with an explicit **protected repository** (the conductor's common gitdir) instead
  of deriving it from `ctx.cwd`; the foreground path passes its own session's repo, keeping byte-identical behaviour
  for the same-repository case. One predicate, two inputs.
- `.pi/extensions/**` joins the protected set; every other whitelisted prefix is unchanged.
- The reminder composes with the protected root when the child's repository differs from it; the same-repository case
  keeps the existing sentence unchanged.
- At conductor start, if `processChecks` is true and `backgroundGuard` names a guard that is not loaded, emit **one**
  warning naming the setting. `backgroundGuard: "none"` and an absent key are silent.
- ADR: the threat model (user-named code, from a directory the model cannot write, resolved against the conductor
  root, verified by handler registration), the rejected shapes and why, and the published-package boundary.

## Falsifiers (each must fail without the fix and pass with it)

1. Background child in a worktree of this repo writes the cockpit's `src/…` by absolute path → **refused**, refusal
   text visible in the run. (Today: allowed — the probe in #620.)
2. Background child delegated into an **unrelated** project writes this repo's `src/` by absolute path → **refused**
   (F13; never demonstrated live).
3. `backgroundGuard` names a guard that is missing / renamed / has a syntax error → **spawn refused**, named reason,
   **no agent record, no run entry**.
4. A guard that loads but registers no `tool_call` handler → **spawn refused** (F9's silent-success shape).
5. A guard path that is relative, `../`-escaping, or a symlink out of the project root → **refused** before load (F5).
6. A background child attempts to write `.pi/extensions/worktree-guard/index.ts` → **refused** (F14/Q16).
7. Same-repository child: the reminder is the existing sentence, byte-identical; foreign child: it names the protected
   root (Q18). Both pinned.
8. `backgroundGuard` absent or `"none"` → spawn proceeds exactly as today, no warning; no guard loaded.
9. Foreground behaviour unchanged for every row of the existing 33-test guard matrix.

## Out of scope (recorded, not fixed)

The `bash` blind spot (unchanged and documented); skills in background sessions (`noSkills` stays); a general
extension allowlist for background sessions; moving policy into shipped `src/`; any hash pin (Q16's rejected option);
`processChecks`' own fail-open reading.

confirmed: 2026-11-29 by Azmeen
