# Dependency parity bump — @earendil-works/* → ^1.8.0

Issue: #646 · jev: low (0.41) · C2 · worktree n · conductor: worktree **y** (Rule 2 — dependency-bump
worktrees are ALWAYS isolated: the `npm install` must not touch the running host's tree) · risk **C2**
(classifier agrees, 0.73). The ledger row for this unit is re-minted with `--worktree y`, so the
artifact states the override (`stated:worktree`) instead of leaving it only in this prose (review F8).
The review dispatch's own `recheck-647` row keeps the model's `n` — that dispatch really did run
`gitMode: none` inside the existing worktree.
Worktree: `../brl-subagent-wt-pi180` · branch `chore/pi-1.8.0-parity` (from `dev` @ `3ec848b`; own
`npm install` inside the worktree, no symlink into the cockpit — isolation by construction, not by
`worktree-prep --force-isolated`, whose symlink mode is what Rule 2 forbids for dependency work)
Review: focused C2 (`focused-review`) — or a conductor diff read if the diff is exactly the two JSON files.

## Why this bump is not cosmetic

Pi **aliases** the SDK specifiers to its own module instances when it loads an extension:

```
pi-coding-agent/dist/core/extensions/loader.js:66–73   (line 65 is the `_aliases = {` opening)
  "@earendil-works/pi-coding-agent" → piCodingAgentEntry
  "@earendil-works/pi-agent-core"   → piAgentCoreEntry
  "@earendil-works/pi-tui"          → piTuiEntry
  "@earendil-works/pi-ai" (+ /models, /oauth, /providers/all, /compat) → pi's entries
```

So this extension already **runs** against the host's **1.8.0** modules — while the four
`devDependencies` on `^1.7.0` made `tsc` and the whole suite certify against **1.7.0**. The gap is a
certification gap, not a runtime one: `check-repo.sh` reports it as the expected mid-cycle state
(measured 2026-12-05):

```
~ pi runtime 1.8.0 is AHEAD of lockfile SDK 1.7.0 — expected mid-cycle; the pi-sdk group bump will align (probe before trusting)
```

This spec is that bump. The suite passing under 1.8.0 *before* the bump is what makes it two files.

## Context — pi 1.8.0 compatibility check (2026-12-05): NO breaking impact

### The three documented breaking changes do not reach us

- **`getShellConfig()` returns `commandTransport: "env"` for Git Bash / other `bash.exe` on Windows**
  (except WSL launchers): the command goes in `SHELL_COMMAND_ENV_VAR`, not after `args`; appending it
  to `args` now fails. **Zero source references:** `rg getShellConfig|ShellConfig|commandTransport|
  SHELL_COMMAND_ENV_VAR|bash\.exe|Git Bash` over `src/ presets/ scripts/` → no hits. We never build a
  shell line through pi at all: `src/runner.ts:1181` does `spawn(invocation.command, invocation.args,
  { shell: false, … })` and git goes through `execFileSync` (`src/git.ts`). The d.ts delta is additive
  (`"env"` added to the union; `export declare const SHELL_COMMAND_ENV_VAR = "PI_BASH_COMMAND"` added;
  `getShellConfig` still exported from `index.d.ts:44`) and the behavior change is Windows-only.
  Probe on Linux: `getShellConfig()` → keys `shell,args` — no `commandTransport`, correct.
- **`SessionManager.open(path)` without `sessionDir` now creates new sessions (`/new`, `/fork`,
  `/clone`) in the default directory of the session's cwd**, and `usesDefaultSessionDir()` reports
  whether a custom dir was *given* instead of comparing folders. Our production path passes the dir
  explicitly — `SessionManager.create(effectiveCwd, backgroundSessionDir(id))`
  (`src/session-manager.ts:1838`). `open()` appears exactly once, in `background-session-persistence.
  test.ts:366` (T3 torn-tail): it reopens a file and calls `getEntries()`, never creating a session,
  so the changed default has nothing to act on. `usesDefaultSessionDir()` → 0 references.
  Signatures unchanged in 1.8.0 (`create(cwd, sessionDir?, options?)`, `open(path, sessionDir?,
  cwdOverride?)`, `inMemory(cwd?, options?, entries?)`). The file's **type surface** is additive
  (`getCustomSessionDir(): string | undefined` + a private `customSessionDir`); the one non-additive
  hunk is a doc comment, and it records exactly the contract that changed — `@param sessionDir …
  If omitted, derives from file's parent` → `… uses the default of the session's cwd
  (~/.pi/agent/sessions/<encoded-cwd>/), wherever the file itself is`. The reachability argument is
  what makes it inert: the "opening a session no longer creates its session directory" fix passes
  through T3 untouched — T3 opens a file in an existing dir and never creates a session.
- **OpenRouter chat-completions image API renamed `openrouter-images` → `openrouter-chat-images`**
  (`openrouter-images` now means `POST /images`). No fixture `models.json` carries an `"api"` key —
  `tool-canary.ts:252`, the `empty-tools-*442` fixtures and `sdk-contract.test.ts` name a provider
  (`deepseek`) and take its default. `src/` never names an image API. Type level: the `KnownImageApi`
  union only **widens** (`+openrouter-chat-images`, `openrouter-images` retained) — nothing is
  removed — and our only `Api` use (`src/tui.ts`) is the open
  `KnownApi | (string & {})` form, which absorbs it by construction.

### Public API surface: 0 removals reachable from our code

Union of every declaration in every `.d.ts` of each package, installed 1.7.0 tree vs the 1.8.0 tree:

| Package | declarations 1.7.0 → 1.8.0 | removed | added | removed-but-used-by-us |
|---|---|---|---|---|
| `pi-coding-agent` | 1357 → 1370 | **0** | 13 | none |
| `pi-ai` | 809 → 816 | 1 (`isOpenAIReasoningDetail`, internal helper) | 8 | none |
| `pi-tui` | 285 → 285 | 0 | 0 | none |
| `pi-mcp` | 181 → 213 | 0 | 32 | none — `src/` imports `pi-mcp` **0** times, `Mcp*` **0** hits |
| `pi-agent-core` | — | — | — | `dist/index.d.ts` **byte-identical** (md5 `f198f1ac…c8d98`) |
| `pi-schema` | — | — | — | `dist/` **byte-identical** (0 changed files) |

Absolute counts depend on the extraction regex; the DELTAS are the claim under test, and they were
reproduced independently in review (0/13, 1/8, 0/0, pi-mcp 0/32, everything else 0/0).

Changed d.ts files: `pi-coding-agent` 16, `pi-ai` 7, `pi-tui` 4, `pi-mcp` 6; `pi-agent-core`,
`pi-schema`, `pi-codemode`, `pi-telemetry` 0. No `.d.ts` file was removed anywhere (`pi-coding-agent`
409 → 410 files: `+core/mcp-config-schema.d.ts` only; the MCP type names still export from
`index.d.ts`). The interesting ones are all
additive or doc-only: `utils/shell.d.ts` (+`"env"`, +`SHELL_COMMAND_ENV_VAR`), `utils/wsl.d.ts`
(`isWSL(env?)` → `isWSL(platform?, env?)` — not imported), `core/agent-session.d.ts` (no removed
member), `core/extensions/types.d.ts` (no removed member), `core/keybindings.d.ts` + pi-tui
`keybindings.d.ts` (`defaultKeys` widened: `["backspace","shift+backspace"]`, `["delete","shift+
delete","ctrl+d"]` — we do not use the default tables), pi-tui `components/markdown.d.ts` (+one
private method), `components/input.d.ts` (docs only).

### Ratchets keyed to pi internals (the tests that would rot silently) all hold

- `src/__tests__/changelog-format.test.ts` quotes `parseChangelog` from pi's
  `dist/utils/changelog.js`: **byte-identical**, 7005 bytes, md5 `61ba7db5e3583dafb0a6166cfbe59d88`
  on both sides. The quoted regex is still current.
- `src/__tests__/schema-json-only.test.ts` and the exact-bytes enum-error pin in
  `thinking-level-443.test.ts` rest on `@earendil-works/pi-schema`: its `dist/` is byte-identical
  1.7.0 vs 1.8.0. Pins hold.
- `typebox` stays **exactly 1.3.27** — identical to pi 1.8.0's own pin (`pi-coding-agent`
  dependencies), so there is no duplicate-typebox hazard.
- No deep/subpath imports of any pi package anywhere in `src/` (only prose comments cite `dist/…`
  paths), so the unchanged `exports` map is irrelevant to us.

### Runtime value-import probe (signature stated before running: every listed symbol resolves)

A probe inside the isolated worktree imported the 1.8.0 packages and checked the 15 value symbols our
`src/` and tests consume:

```
ok   pi-coding-agent :: withFileMutationQueue, getAgentDir, DefaultResourceLoader, SessionManager,
                        SettingsManager, createAgentSession, ModelRegistry, ModelRuntime   (8/8)
ok   pi-tui          :: Container, SelectList, Spacer, Text, Markdown, matchesKey, visibleWidth  (7/7)
PROBE PASS — every value import resolves in 1.8.0   (exit 0)
```

## Recon (Rule 13 — codegraph)

- target: `src/session-manager.ts` — the one dynamic value-import site (`getAgentDir`,
  `createAgentSession`, `SessionManager`, `SettingsManager`, `DefaultResourceLoader` at
  `session-manager.ts:1811`).
- `spawnBackgroundSession` (src/session-manager.ts:1727) — **20 callers**; tested via
  `background-guard.test.ts`, `background-session-persistence.test.ts`, `headstate-git.test.ts` +6.
  `SESSIONS_SUBDIR` — 5 callers. `SessionManagerSpawnDeps` (background-pipeline.ts:85) — 1 caller.
- **Coverage boundary (recorded, not silently skipped):** the graph indexes `src/**` only, so
  `package.json` / `package-lock.json` are OUTSIDE it. The dependency surface is therefore evidenced
  by the d.ts comparison + the runtime probe + `tsc` + the suite — the graph only scopes the consumer
  set.

## The change

1. `package.json` devDependencies → `"^1.8.0"`: `@earendil-works/pi-agent-core`, `pi-ai`,
   `pi-coding-agent`, `pi-tui`.
2. **Nothing else moves**: `peerDependencies` stay `"*"`, `typebox` stays exactly `1.3.27`, the
   `overrides` block (`nanoid`) is untouched, `pi.extensions` is untouched.
3. `npm install` **inside the isolated worktree only** → `package-lock.json` refreshed. Measured
   churn: 2 files, +57/−55 lines; 22 `integrity` lines change (+11/−11, one per rewritten package
   block). **Eleven entries move version** and all eleven are named here: `pi-coding-agent`,
   `pi-agent-core`, `pi-ai`, `pi-tui`, and transitively `pi-mcp`, `pi-codemode`, `pi-schema`,
   `pi-telemetry` (1.7.0 → 1.8.0); `cross-spawn` 7.0.6 → **7.1.2** and `minimatch` 11.0.3 →
   **11.0.9** (both named in 1.8.0's Changed section as security bumps); and
   `@isaacs/nonrecursive-glob-match` 1.0.3 → **1.1.0** (transitive via minimatch — **missed by the
   first version of this spec, added in review round 1, F1**). **No packages added or removed** —
   the `packages` map is 206 keys on both sides, `node_modules/<name>` appears or disappears nowhere.
   Also disclosed in review (F2): `minimatch` 11.0.9 narrows its `engines.node` from
   `18 || 20 || >=22` to `20 || >=22`, dropping Node 18 — inert here (devDependency-only, transitive,
   this repo declares no `engines` field, and the host runs Node 24).
4. **No source changes.** If `tsc` or the suite fails in a way indicating a real 1.8.0 incompatibility
   in our code, STOP and report — do not patch source.

## Verification (measured in the worktree, 2026-12-05)

- `npx tsc --noEmit` → **exit 0**, zero source changes.
- Full suite (`npx vitest run`) → **161 files / 3,746 tests** (3,745 passed, 1 skipped, 0 failed),
  35.7s. **No delta** vs the `dev@3ec848b` baseline (161/3746) — and no source change to explain one.
- `node scripts/check-imports.mjs` → `imports: 66 files, 0 violations`.
- `npm ls @earendil-works/pi-{coding-agent,agent-core,ai,tui} typebox` → the four at 1.8.0, typebox a
  single deduped 1.3.27.
- `git diff --stat` → `package.json` + `package-lock.json` (+ this spec). `git diff --check` clean.

## Post-merge (conductor)

1. `npm ci` in the cockpit (Rule 2) → the shared tree moves to 1.8.0; `check-repo.sh` must then say
   `pi runtime 1.8.0 matches lockfile SDK` (it currently says "AHEAD … expected mid-cycle").
2. **No release implied** — devDependencies are not in the tarball (precedent #510/#337, #610/#611).
3. `.development/handoff/state.md:7` claims the running install is "on pi **1.7.0**" and still carries
   "the running session still holds the npm build until the next `/reload`". Re-measure and correct it
   in the same handoff commit as this unit's close, once the maintainer has `/reload`ed onto the
   bumped tree.

## Out of scope

`typebox` changes; any `src/` change; adopting 1.8.0 features. The notable one is **`pi.appendUsage()`**
— extensions can record model usage the session's messages do not carry (e.g. a subagent's), which is
exactly the footer's known subagent-usage undercount. It needs its own decisions (which records to
emit, at which settle sites) and gets its own ticket.
