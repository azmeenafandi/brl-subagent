# 0029. A background delegation can carry a required guard

- **Status:** Accepted
- **Date:** 2026-11-29
- **Issues:** #620 (the worktree-guard never loads in a background delegation — rule #5 is
  unenforced for the default dispatch shape), #617 (the guard's durability scope),
  #621 (the reminder's message shape)
- **Relates to:** ADR 0019 (project-local process checks — the same manifest section, the same
  single reader), ADR 0002 (the two execution paths), ADR 0011 (the cockpit)

## Context

A background delegation builds its own `DefaultResourceLoader` with extension discovery off
(`noExtensions: true, noSkills: true`). That is deliberate and stays: a background session has no
trust prompt, so importing extension or skill code from a model-chosen `cwd` into the conductor's
process is RCE. The side effect was that the repository's own policy guard — the extension that
mechanically enforces rule #5, "ALL code changes through a branch+worktree" — never loaded either.
Rule #5 had no mechanical enforcement for the **default** dispatch shape, and the background tool
set includes `write` and `edit`.

This was not theoretical. A live probe wrote the cockpit's `src/` by absolute path from a
background agent. Two further holes surfaced while designing the fix:

- a child delegated into a linked **worktree** of this repository wrote the **cockpit's** `src/`,
  because the guard judged durability against the acting session's repository (#617's scope) and a
  worktree's own tree is scratch;
- a child delegated into an **unrelated project** wrote this repository's `src/`, because from
  inside a foreign repository nothing here is durable at all;
- and the guard's own source lives under `.pi/extensions/`, which its whitelist permitted an agent
  to rewrite — the guard did not protect itself.

## Decision

### 1. Consent is a NAME, from the project the conductor is running in

A project opts in inside the manifest section `processChecks` already lives in:

```json
{ "brl-subagent": { "processChecks": true, "backgroundGuard": "worktree-guard" } }
```

`readBackgroundGuard` sits in `src/project-flags.ts` beside `readProcessChecks` — **one reader of
the manifest section**, enforced by the existing ratchet, extended to a two-field whitelist. It is
fail-open in the same way: no cwd, no manifest, an unreadable or malformed manifest, or a
non-string field all read as `null` (off). `"none"` is folded to off in one place
(`readRequiredGuard`), so the spawn seam and the start-up warning cannot disagree about what "off"
means.

The name is resolved **against the conductor's project root** — `ctx.cwd`, the extension context
the spawn receives — never `params.cwd` or the child's directory, both of which are model-chosen.
A guard resolved against a model-chosen path is a guard the model chooses.

### 2. The name is not a path

`resolveGuardPath(projectRoot, name)`:

- rejects any name that is not a **single path component** (`^[A-Za-z0-9][A-Za-z0-9._-]*$`), which
  makes `.`, `..`, every separator and every absolute spelling unrepresentable;
- resolves `<projectRoot>/.pi/extensions/<name>/index.ts`, then **realpaths both** the root and the
  file and requires the file to be inside the root with a `sep`-anchored prefix (a bare
  `startsWith` also accepts a sibling named `<root>-something`).

Each failure is a **named refusal** — a thrown `Error` whose message starts `background guard:` and
names the setting and the concrete cause: not a component, not found, not a file, outside the root.

### 3. The loader gains ONE absolute entry; nothing else changes

The child's loader keeps `noExtensions: true, noSkills: true` and gains exactly one
`additionalExtensionPaths` entry — absolute, canonical, contained. With the setting absent or
`"none"`, **no key is added at all**.

Absolute is load-bearing, not stylistic: a relative `additionalExtensionPath` is resolved against
the **loader's** `cwd`, which is the child's, which the model chooses (probe `probe-620-sdk` §2). An
absolute entry is resolved once, by us, before the loader exists.

### 4. "Required" means verified, not merely loaded

`await loader.reload()` does **not** throw on a load failure — failures land in
`loader.getExtensions().errors`. So after the reload, and before `createAgentSession`,
`verifyGuardLoaded(loader, guardPath)` requires:

- no `errors` entry referring to the guard path, and
- an extension whose realpathed advertised path equals the guard path, and
- that extension to have non-empty `tool_call` **and** `before_agent_start` handlers.

Absent, errored or handler-less ⇒ the spawn is **refused pre-spawn**: the throw happens before any
agent record and before any run entry, and the pipeline's existing `catch` renders it as an
ordinary "Failed to spawn background agent: …" result. The resolved path and the verification are
logged at info level, so a run's log shows which guard was required.

Why the second handler is required: `tool_call` is the enforcement, but `before_agent_start` is the
only signal for the `bash` blind spot (§7). A guard that only blocks is a guard that will be
silently routed around.

### 5. The scope is the conductor's repository — one predicate, two inputs

The guard's classifier becomes `classifyTarget(target, sessionCwd, protectedRepo)`, and
`isPathProtected(target, { sessionCwd, protectedRepo })` is the exported predicate so the matrix
can inject both inputs.

`protectedRepo` is the conductor's **common gitdir**, resolved **once at load** from the guard's
**own module location** (`import.meta.url` → walk up for `.git` → read the common gitdir through the
existing helpers), falling back to `process.cwd()` only when the module URL is unusable. It is never
derived from `ctx.cwd`. The common gitdir, not the root, is the identity: every worktree of one
repository answers the same value, so a guard loaded from a linked worktree still protects the
repository.

`sessionCwd` keeps exactly one job: anchoring a **relative** target. It cannot move the subject.

Consequence, stated because it changes behaviour: a session whose own repository cannot be resolved
is no longer a fail-closed blind spot — the scope is the protected repository, so an out-of-tree
target is decided normally. An unresolvable **protected** repository is the fail-closed case.

The foreground path passes its own session's repository, which equals the protected repository, so
every row of the existing 33-test matrix keeps its verdict.

### 6. The whitelist narrows by one directory

`.pi/extensions/**` becomes **protected** (repo-relative, on a durable tree); the rest of `.pi/`
stays whitelisted, and `src/`/`presets/` are unchanged. The guard cannot enforce a rule that lets
the agent rewrite the guard.

### 7. The reminder keeps its sentence and gains a subject when it must

`before_agent_start` returns the existing sentence **byte-identically** when the child's repository
equals the protected repository. Otherwise that sentence is kept and one more is appended naming
the protected root and its git dir — a `bash`-only child pointed at a foreign checkout must not read
an unqualified "THIS repository" as its own.

Recorded imprecision: that existing sentence still lists `.pi/` as whitelisted, because byte-identity
is the contract #621 pinned and this decision does not get to reword it. `.pi/extensions/` is the one
prefix inside it that is now refused, and the refusal message says so by name — so the model gets the
correction at the moment it matters rather than in the reminder.

### 8. The marker: how a loaded guard reaches the conductor's warning

A guard factory, when it runs, adds its own directory basename to a process-level
`Set<string>` under `Symbol.for("brl-subagent.loaded-guards")`. At `session_start` the extension
warns **once per process** when `processChecks` is on, a guard is named, and that name is absent
from the marker. Absent or `"none"` is silent. A guard that never loads cannot write the marker,
which is exactly what makes its absence meaningful.

The symbol key is a literal on both sides (`.pi/extensions/worktree-guard` and
`src/background-guard.ts`) and is documented on both: the guard is not shipped, and shipped code must
not import project TypeScript — the string is the contract across that boundary.

## Rejected shapes, and why

| Shape | Why it was rejected |
|---|---|
| An **inline factory** (`extensionFactories`) importing the project's TypeScript | the factory is ours, so it would have to import `.pi/extensions/worktree-guard` — shipped `src/` importing project TypeScript, which the package boundary forbids and which would ship our policy into every install |
| **Relative** extension paths | resolved against the loader's `cwd` — the child's, model-chosen (F5) — so the guard could be replaced with any file the child's directory contains |
| A **hash pin** in `package.json` | it lives in a file the same agent can edit, so it would verify nothing; and it would make every legitimate guard edit a release-blocking coordination |
| **`processChecks` as the consent** | it is fail-open, it is documented as maintainer process checks rather than consent to run a policy, and any third party can set it; reusing it would make a published user's `true` mean "run this repository's guard" |
| Deriving the scope from **`ctx.cwd`** | the child's cwd is model-chosen; a scope the model chooses is not a scope. This is the exact hole #620 exploited |
| Keeping the guard **child-scoped** and relying on the reminder | the reminder is prose; the probe wrote the cockpit's `src/` while the guard was "loaded" |
| Extending the guard to **every repository** | over-reach: this repository's checkout policy is not a rule for a foreign project |

## Published-package boundary

`.pi/` is **not** in `package.json.files`. Nothing here ships: a user who does not add
`backgroundGuard` to their manifest gets byte-identical behaviour (no loader key, no warning, no
extra module loaded), and a user who renames the setting to their own guard gets their own guard.
This is the same boundary ADR 0019 §4 draws for `processChecks`, and the same reason the resolution
rules live in a non-shipped `.pi/` extension while the verification lives in shipped `src/`.

## Known blind spots (recorded, not fixed)

- **This is a tripwire, not a sandbox.** `bash` writes are not inspected: a `src/` write smuggled
  through a shell is not refused (a shell parser would be a new false-positive surface, #215/#83).
  `noSkills` is unchanged: background sessions still get no skills.
- The install heuristic inside the guard remains command-position based; an install hidden inside an
  exec-string is not matched.
- A project whose guard lives outside `.pi/extensions/` cannot opt in — by design, one resolution
  surface whose containment is provable beats a configurable one whose containment is not.
- Live-provider end-to-end probes of falsifiers 1/2/6 are the conductor's before merge; the test
  suite proves the classifier and the loader seam, not a model's behaviour.

## Consequences

- The default dispatch shape is guarded again, and a project that names a guard cannot spawn
  unguarded by accident: any shape that loses the guard (missing, renamed, broken, handler-less)
  is a named refusal and leaves no record.
- The conductor start-up warns once when a named guard never loaded, ending the silence that let
  #620 hide behind a disabled loader.
- `PROCESS_CHECK_KEYS` is now `["processChecks", "backgroundGuard"]`; the ratchet's two-direction
  check (one reader, listed fields) is unchanged and still fails a third field.
- Background spawns in an opted-in project now pay one extension import and one `getExtensions()`
  read per spawn.
- Adding a shipped dependency on the guard's behaviour would cross the boundary in §"Published
  package": the guard may refuse a spawn, but nothing in `src/` may call into it.
