# brl-subagent

> Multi-agent orchestration for [pi](https://github.com/earendil-works/pi) — chain, parallel, and dependency-graph delegation to isolated subagents with per-step model routing, preset-driven tool scoping, thinking-level control, and background execution with live monitoring, real abort, and per-agent timeouts.

**Version:** 2.9.4 · **Author:** Azmeen Afandi / [Beeroo Labs](https://beeroolabs.com) · **License:** MIT

---

## What it does

`brl-subagent` is **one of the most capable subagent orchestration extensions for pi** — one `delegate_task` tool that spawns fully isolated subagent processes, each with its own model, context window, tool permissions, and thinking level.

- **Multi-step delegation, natively** — chain, parallel, and dependency-graph modes with per-step model routing, so a complex task fans out exactly as you design it.
- **True background execution** — live monitor, real abort (`stop_subagent`), per-agent timeouts, and a 30-minute default deadline for runs that don't set one. Nothing orphans; nothing leaks.
- **Preset-driven tool scoping** — every subagent runs with exactly the tools its job needs, restricted by preset or per-call `tools`/`excludeTools`, with auto-route that picks the right preset when you don't.
- **Templates with slots** — saved, file-backed task templates with `${param}` placeholders for workflows you run again and again.
- **Safety by default** — task-fence injection protection, sanitized error paths, owner-only persistence (`0o700` stores, `0o600` files; the directory mode is repaired on every write and is the confidentiality boundary), and a 3700+ test suite pinning every contract against the real pi SDK.

---

## Installation

```bash
# Global (all projects)
pi install npm:brl-subagent

# Project-local (commit .pi/settings.json to share with your team)
pi install -l npm:brl-subagent
```

Pi installs the package and loads the extension automatically. Updates and removal:

```bash
pi update --extensions        # update installed packages
pi remove npm:brl-subagent    # uninstall
```

---

## Quick reference

### Commands

| Command | What it does |
|---|---|
| `/brl-subagent` | Open configuration menu |
| `/brl-subagent model` | Select subagent model |
| `/brl-subagent thinking` | Set max thinking level ceiling |
| `/brl-subagent concurrency` | Set max parallel limit |
| `/brl-subagent depth` | Set max recursion depth |
| `/brl-subagent approval` | Set change approval mode |
| `/brl-subagent sandbox` | Set default execution sandbox (`none` / `os` / `docker`) |
| `/brl-subagent completionnotify` | Set completion-push wake (all/failed/off) |
| `/brl-subagent recovery` | Set recovery posture for interrupted runs (offer/off) |
| `/brl-subagent costlimit` | Set session cost limit |
| `/brl-subagent historyentries` | Set max history entries |
| `/brl-subagent sla` | Configure SLA tracking |
| `/brl-subagent sla-stats` | View SLA statistics |
| `/brl-subagent preset` | Manage delegation presets |
| `/brl-subagent templates` | Browse task templates |
| `/brl-subagent history` | Browse past subagent runs |
| `/brl-subagent monitor` | Live monitor running subagents |
| `/brl-subagent dashboard` | Live observability dashboard |
| `/brl-subagent compliance` | Compliance reports (file access, secrets exposure, full summary) |
| `/brl-subagent retry` | Browse failed runs to retry |
| `/brl-subagent reset` | Reset all configuration |

All settings persist across sessions.

### Environment variables

- `BRL_LOG_LEVEL` — minimum level written to the log file. One of `debug`,
  `info` (default), `warn`, `error`. Read once at module load; unrecognised
  values fall back to `info`. Runtime changes go through `setLogLevel()`.
- `BRL_SANDBOX_DOCKER_IMAGE` — explicit image for `sandbox: 'docker'`, overriding
  the project's `package.json` `brl-subagent.sandboxDockerImage`. No default
  image and no implicit pull; missing configuration/binary/daemon/image fails
  closed pre-spawn.

---

## delegate_task parameters

### Core

| Parameter | Type | Default | Description |
|---|---|---|---|
| `task` | string | *required* | What the subagent should do. Be specific — it doesn't see your conversation history. |
| `label` | string | — | Human-readable name (e.g., `"security-audit"`). Shows in status bar, result header, and history. |
| `model` | string | — | Model override (`provider/model-id`). Defaults to the global subagent model. Validated against the catalog and provider auth; falls back with a warning if unavailable or malformed. Per-step `model` on chain/tasks/graph still wins for that step. |
| `preset` | string | — | Named delegation preset. Preset values are defaults; explicit params override. |
| `template` | string | — | Named task template. See [Task Templates](#task-templates). |
| `params` | object | — | Values for `${param}` slots in the template. All slots must be filled; missing ones error. |
| `systemPrompt` | string | — | Extra instructions or a different persona for the subagent. |
| `inheritSystemPrompt` | boolean | `true` | Whether to inherit the main agent's system prompt. Set `false` to save tokens. |
| `thinkingLevel` | string | — | `off` / `minimal` / `low` / `medium` / `high` / `xhigh`. Capped at user's configured max. Matched **exactly** (case and whitespace matter): an unknown value is rejected before anything launches — including pi's own `max`, which is not a delegated level. `""` or an omitted field uses the configured max. |
| `outputFile` | string | — | Path for the subagent to write full findings. Returns only a summary. |
| `timeout` | number | — | Max milliseconds. Foreground: exceeded → SIGTERM (5s grace) → SIGKILL. Background: the session is aborted, the agent ends `stopped`, and the run record is finalized `failed` with `errorCategory: "timeout"`; a settle that arrives later amends that record's cost/tokens/output instead of rewriting its classification. One owner arms it — `spawnBackgroundSession`, before the prompt, with the budget anchored at the run record's creation. A background run with no explicit `timeout` gets the 30-minute default deadline — an explicit timeout is honored as given (a default, not a ceiling). A raw value `≥ 2^31-1` normalizes to no timeout (for a background run, the 30-minute default then applies). |
| `cwd` | string | — | Working directory. Defaults to conductor's cwd. |
| `background` | boolean | conditional | Spawn as an independent background session; returns an ID immediately. **Omitted**, a single task or a `tasks` fan-out runs in the background when the *effective* `approvalMode` is `auto` (call param, else config), and stays foreground under `writes`/`always` or for `chain`/`graph` — see [Background execution](#background-execution). With `tasks` it fans out (one background agent per task, one ID per task), and the conductor is woken once per agent as each finishes. Pass `false` for a quick probe whose answer the next step needs inline. |
| `priority` | string | — | Concurrency priority: `critical` / `high` / `normal` / `low`. Defaults to `normal`; higher-priority delegations queue ahead. `tasks[]` / `graph[]` steps can set `priority` per unit (see below). |
| `tools` | array | — | Explicit tool allowlist for the subagent. **An empty array (`tools: []`) requests zero child tools** — it maps to pi's `--no-tools`, which also wins over `noBuiltinTools`. Omit the field to keep pi's defaults. |
| `excludeTools` | array | — | Tool names to disable for the subagent. |
| `noBuiltinTools` | boolean | — | Disable all pi built-in tools for the subagent. |

### Safety & control

| Parameter | Type | Default | Description |
|---|---|---|---|
| `gitMode` | string | — | `'worktree'` runs each subagent in an isolated linked git worktree under the scratch root (safe on dirty host checkouts; supported for single fg/bg, foreground `tasks`, and background `tasks` fan-out; rejected for `chain`/`graph`); `'branch'` creates an in-place work branch, captures the diff, and switches back; `'none'` does nothing. Falls back to the configured default. |
| `worktreePolicy` | string | conditional | Teardown policy for `gitMode: 'worktree'`: `'keep-branch'` (remove worktree dir, keep non-empty branch), `'diff-and-discard'` (capture diff, delete branch), or `'auto-merge'` (serialize behind a settle-only per-repo mutex, 3-way merge onto the base branch, or fall back cleanly to `'keep-branch'` on dirty/detached/moved/conflicted host). Defaults to `'keep-branch'` for background & `tasks`, and follows `approvalMode` (`prompt` for `writes`/`always`, `'auto-merge'` for `auto`) for single foreground. Can also be set per item in `tasks[]`. |
| `sandbox` | string | `'none'` | Execution sandbox tier: `'os'` enforces Tier 1 OS containment (Linux `bwrap` / macOS `sandbox-exec`) across file tools, search tools, and `bash` — restricting writes to `[cwd, BRL_SCRATCH]`, masking host credentials, blocking `.git` writes, disabling MCP/extensions, and isolating network by default; `'docker'` enforces Tier 2 containment by running `bash`/`find`/`grep` in an ephemeral `docker run --rm --pull=never` container mounting only policy roots at identical host paths (requires an explicit image via `brl-subagent.sandboxDockerImage` or `BRL_SANDBOX_DOCKER_IMAGE`); `'none'` runs unsandboxed. Fails closed pre-spawn if the requested tier is unavailable. Can also be set via presets or `/brl-subagent sandbox`. |
| `sandboxNetwork` | boolean | `false` | Allow outbound network access when `sandbox: 'os'` or `'docker'` is active. Default `false` (`--unshare-net` on Linux / `(deny network*)` on macOS / `--network=none` for Docker). |
| `sandboxReadOnlyPaths` | string[] | `[]` | Additional host paths to expose read-only inside a sandbox (`'os'` or `'docker'`). Protected host credential paths are always denied even if listed. Repositories may also declare fail-open defaults in `package.json` under `brl-subagent.sandboxReadOnlyPaths`. |
| `dryRun` | boolean | `false` | Preview mode: runs in a disposable managed worktree, captures the full structured diff (`FileDiff[]` in `details.diffFiles`, plus a bounded text summary), and unconditionally discards the worktree and branch — on success, failure, abort, and crash-record cleanup — leaving the host repository and branches clean. Composes with `sandbox: 'none' \| 'os' \| 'docker'`; rejects explicit `gitMode: 'none' \| 'branch'` and `chain`/`graph` pre-spawn; supports single and `tasks` shapes. |
| `approvalMode` | string | — | `auto` / `writes` / `always`. Default is user config (`/brl-subagent approval`). `always` is rejected for background runs. |
| `force` | boolean | `false` | Dispatch anyway past a capability pre-flight block; the block is downgraded to a warning. |
| `retryRunId` | string | — | Re-run a previously failed or interrupted run with its recorded task and params. |
| `retryOnTimeout` | boolean | `false` | Retry once if a **foreground** subagent times out. The second timeout is a final failure. A **background** run is not retried on its deadline, but it *is* re-dispatched once automatically when it dies on a transport-class error — see [Transport auto-retry](#transport-auto-retry). Any other background failure is re-dispatched with `retryRunId`. |

**Capability pre-flight:** before spawning, the extension checks that the resolved toolset can actually do the task — a run/execute/test/compile/benchmark task with no `bash`, or an exploration task (search/grep/find/list/locate/glob) with none of `find`/`ls`/`grep`/`bash`. Such a dispatch is **rejected** by default; `force: true` downgrades the rejection to a **warning**. `force` never suppresses an `outputFile`-without-write conflict — that stays a hard error. Warnings are surfaced in the returned result in every mode.

**An empty tool list means no tools (`tools: []`):** `tools: []` is an explicit *restriction*, not an absent value. A foreground child is spawned with pi's `--no-tools`, so all built-in, extension, custom and MCP tools are inactive for that run, and it wins over `noBuiltinTools` (`[]` can never widen into "built-ins off, extension tools on"). A background run passes the same empty list to the SDK session, so it starts with zero active tools. When the resolved tool allowlist is omitted, Pi's normal selection applies unless `noBuiltinTools` or `excludeTools` restrict it; a preset may still supply an allowlist. Before this fix, a resolved empty allowlist alone incorrectly fell back to that selection in foreground runs. `[]` combined with `excludeTools` still has no tools; `excludeTools` can only disable.

This is a **tool-access setting, not a security sandbox.** In the foreground, configured extensions and MCP servers still load and connect at child startup, because users deliberately rely on that startup (and on extension *hooks* such as permission gates) — `[]` denies the model their tools, it does not prevent the code from running, and it is no defence against an extension that reactivates tools on purpose. Background runs are unchanged: they never load extensions or skills (`noExtensions`/`noSkills`) and start no MCP servers at all, with or without `tools`. A dispatch that needs zero capabilities therefore still costs the child its extension initialisation time; if an `outputFile` is requested alongside `tools: []`, the dispatch is rejected before launch, because no write tool exists to write that file.

**Retries (`retryRunId`):** a retry rebuilds the parameter object from a fixed set of fields, falling back to the original run's recorded values, with explicit values on the retry call winning: `task`, `label`, `model`, `preset`, `systemPrompt`, `inheritSystemPrompt`, `thinkingLevel`, `priority`, `outputFile`, `timeout`, `cwd`, `tools`, `excludeTools`, `noBuiltinTools`, plus the **execution-shape** fields `background`, `gitMode`, `worktreePolicy`, `approvalMode`, `force`, `dryRun`, and sandbox (`sandbox`, `sandboxNetwork`, `sandboxReadOnlyPaths`).

**Interrupted runs:** a run whose conductor died mid-run is marked interrupted (it keeps its persisted session file) and is surfaced as **Interrupted** in `/brl-subagent history` and in `/brl-subagent retry` — including after a crash + fresh boot, when it is reconstructed from the durable per-run registry (plus the background agent record). Recover one with `retryRunId: <run-id>`, or abandon it from the retry menu — abandon finalizes it as stopped, prunes its session file, and sends no completion wake (for a `gitMode: 'worktree'` run, partial edits are committed onto its branch before the worktree directory is removed). A **foreground** run's task is not persisted, so its crashed row shows no task and a retry needs the task supplied explicitly; a background run keeps its task in its agent record. The recovery posture (`/brl-subagent recovery`, default `offer`) controls whether a boot announces interrupted runs with one turn-boundary notice; `off` silences it. Recovery is never automatic — there is no `auto` mode. A dispatch that died **before its prompt was issued** is not an interrupted run: it is finalized failed and never offered for retry.

**The execution-shape fields are restored, so a retry keeps the original's shape:** retrying a background run re-runs it in the background (with its completion wake), a `gitMode: 'branch'` or `gitMode: 'worktree'` retry keeps its git isolation (and `worktreePolicy`), a `dryRun` retry stays a preview, an `approvalMode`-constrained retry keeps that gating, and a retry that was capability-blocked keeps its `force`. Passing any of them explicitly on the retry call overrides the recorded value. One qualification on `gitMode`: when neither the record nor the call carries one, the **configured** default still applies — so a user with a global `gitMode: 'branch'` or `'worktree'` gets that default on every retry, and one with the default `'none'` gets none. Do not assume "no git isolation" without checking the effective `gitMode`.

**Fan-out origins are the exception.** Parallel/chain/graph units are recorded per unit, and those records deliberately snapshot **no** `background`, so retrying a unit is a **single run in the foreground**. Pass `background: true` explicitly if you want a background retry.

**Not restored:** `chain` / `tasks` / `graph` and `params` are discarded, so retrying a multi-step run silently degrades to a single task — re-issue it fresh for those shapes. `retryOnTimeout` is **explicit-only**: it is never restored from the recorded run and takes effect only when you pass it on the retry call (foreground only; it arms a deadline for *this* call).

**`template` is asymmetric:** the original run's template is **not** restored, but a `template` you supply explicitly on the retry call **does** take effect (it is resolved before the retry merge, issue #175) — its body wins over the recorded `task`.

#### Transport auto-retry

A **background** run that settles `failed` with `errorCategory: 'exit_error'` and a transport signature in its message (`connection error`, `econnreset`, `econnrefused`, `socket hang up`, `fetch failed`, `network error`, `etimedout`, `enotfound`, `eai_again` — case-insensitive) is **re-dispatched once**, mechanically, with the parameters the run recorded. This is the class that dropped four background dispatches in the 2026-10 cycle before any file work; a replay is cheap and the cause is external.

The retry is a normal dispatch of the existing `retryRunId` shape: the recorded task, model, thinking level, tools, `cwd`, `timeout` and preset are restored, the record continues the logical dispatch (`resumeOf` the source run, `attempt: 2`), and every gate (session cost, approval, capability pre-flight) runs again. The source run's completion message is **suppressed** — replaced by a warning toast (`Transport failure — auto-retrying once (attempt 2/2)`), so the retry's own terminal settle is the wake. If the retry also fails, that failure is surfaced as an ordinary one: **one retry per logical dispatch, never a chain**.

A drop costs the child its context, not its files, so the retry is a **resume**: its **system prompt** carries a bounded `<resume-context>` block (outside the `<task>` fence) naming the previous attempt's id, the fact that the directory may already hold uncommitted edits, `git status --short` / `git log --oneline -8`, the run's own progress bank at `<cache>/runs/<runId>/bank.md` (the cache root is `~/.cache/brl-subagent` on Linux, `~/Library/Caches/brl-subagent` on macOS, `%LOCALAPPDATA%\brl-subagent` on Windows; a foreground child sees the same directory as `$BRL_SCRATCH`), and — when the settle path retained it — the previous attempt's session directory as an **absolute** path, with the instruction to read the newest `.jsonl` inside. It closes with "continue from what exists; do NOT redo committed, written, or banked work". The block rides the **system prompt** only — never inside the `<task>` fence — and the recorded task stays byte-identical to the original: that is what resolution, auto-routing, thinking level and the H1 capability checks see, and it is kept on the retry's own record so a further retry cannot stack preambles. Manual `retryRunId` dispatches do not get a resume block.

Out of scope by construction: non-transport failures, foreground runs (a synchronous failure is already visible, and `retryOnTimeout` covers the timeout case), fan-out units (their records carry no `originalParams`), and chain/graph. Recovery from an interrupted run stays an explicit `retryRunId` call.

**Retained sessions are bounded.** The only reason to keep a failed run's session directory is the auto-retry's reader, so the settle path retains **exactly** the auto-retry class (attempt 1, background, `exit_error` + a transport signature) and prunes everything else as before. A retained directory is marked `.transport-retained`; a sweep at the same settle-time choke point walks **marked directories only** and prunes the oldest while the set exceeds 5 directories, 50 MB, or 14 days (recency is the marker's mtime). The directory being retained by the current settle is exempt — one oversized run may overshoot for one settle and the next settle reclaims it. A session smaller than 2 KB (start-entry-only) is not retained, and a marker write that fails falls back to pruning: retention is an optimization, boundedness is the invariant. Interrupted runs keep their directories unmarked by design and are never swept. Retention applies to background runs; there is no manual-retry pointer for an attempt-2 session.

## Multi-step modes (chain, tasks, graph)

Beyond a single `task`, `delegate_task` accepts three multi-step shapes: `chain` (sequential steps, `{previous}` references the prior step's output), `tasks` (parallel, independent), and `graph` (dependency-ordered, `{<nodeId>}` references another node's output — the referenced node's own `id`, which must be a word-character id: letters, digits, and underscore. `{step-1}` and `{node.a}` are not matched and are left as literal text).

`background: true` fans out the `tasks` shape into one background agent per task (one ID per task, one completion wake per agent); `chain` and `graph` reject it. Under an effective `approvalMode` of `auto` that fan-out is the **default** (see [Background execution](#background-execution)); pass `background: false` to run the batch foreground.

Every execution knob can be set per step: `model`, `thinkingLevel`, `tools`, `excludeTools`, `noBuiltinTools`, `systemPrompt`, `inheritSystemPrompt`, `outputFile`, `timeout`, `cwd` — plus `worktreePolicy` on `tasks[]` items when using `gitMode: 'worktree'`. Unset fields inherit from the global parameters (and their preset defaults).

**Per-step priority:** `tasks[]` and `graph[]` items accept a `priority` (`critical` / `high` / `normal` / `low`) — the per-unit priority decides which unit wins a concurrency slot first, overriding the call-level default for that unit only. `chain[]` steps deliberately take NO `priority`: a chain holds one slot for its whole duration, so steps never compete for slots — array order is the priority.

**Per-step model:** `model: "provider/model-id"` on a step overrides the global subagent model for that step only (e.g. a cheap model for extraction steps, an expensive one for synthesis). The override is validated against the model catalog and provider auth before use; if it's unavailable or malformed, the step falls back to the global model with a warning. Note: the global model must still resolve — a session with no configured model at all cannot run multi-step modes even if every step declares one (consistent with single-mode behavior).

---

## Tools

Alongside `delegate_task`, the extension registers three companion tools for background agents — `get_subagent_result` (poll status and retrieve results), `steer_subagent` (send a steering message), and `stop_subagent` (abort a running agent). See [Background execution](#background-execution) for the full background model.

### `stop_subagent`

Stops the background work of a **dispatch** — a real abort of the live session, not just a status flip.

| Parameter | Type | Description |
|---|---|---|
| `agent_id` | string | Agent ID of the background dispatch to stop (full id or a unique 8-character prefix) |

**What it does:** resolves the id, expands it to the whole dispatch (the retries that continue the same work), and aborts every attempt of it that is still running — yours first, then its automatic transport retries in attempt order. It aborts the live session where one exists (the pending `prompt()` resolves with `stopReason: "aborted"` rather than hanging); an attempt whose record is on disk but has no live session behind it is settled by its status alone. Partial work from a `gitMode: 'branch'` run is captured before the work branch is discarded; for a `gitMode: 'worktree'` run, partial edits are committed onto the worktree branch (kept unless `worktreePolicy: 'diff-and-discard'`) and the worktree directory is removed cleanly, including when stopping during an armed transport retry.

**Scope is `transport` only.** A background run that dies on a transport-class error is re-dispatched once automatically, as a different agent id under the same label — so stopping the id you were handed must also stop that retry. A retry you started yourself (`retryRunId`) is **not** stopped by a stop aimed at another attempt, because you deliberately started it; pass its own id to stop it. An attempt whose record does not say why it exists is *unknown*, and unknown is never stopped this way — it is reported instead.

**The report is built from the records, not from the tool's return value.** An attempt is reported as `Stopped` only after its record is re-read and is terminal; anything that could not be verified is an error. A line always carries the id, the attempt number and the cause. The call does **not** print a claim that the dispatch is quiet when that cannot be known: an armed-but-unspawned retry, an unknown cause, a live out-of-scope retry, or a truncated lineage scan (a run older than 7 days, or a store scan that hit its record cap) each get their own disclosure line.

Returns an error if the agent is not found and refuses an ambiguous id prefix (stopping nothing). An already-terminal dispatch with nothing running and nothing armed is a no-op success — the call stays idempotent. Use it to halt a background dispatch that is no longer needed.

---

## Presets

Built-in presets ship with the extension. You can also create **custom presets** as `.md` files — no TUI wizard needed.

**Project presets:** `.pi/brl-subagent/presets/<name>.md`  
**Global presets:** `~/.pi/agent/brl-subagent/presets/<name>.md`

Files use the same format as built-in presets — YAML frontmatter with these fields:

> Note: the parser does not support inline comments — put notes on their own line starting with `#`.

```yaml
---
name: my-preset
description: Debug with verbose thinking
# optional — pin a model; falls back to the configured model if unavailable
model: anthropic/claude-opus-4-6
tools:
  - read
  - bash
# optional — capture the run's findings to this path; needs the write tool
outputFile: findings.md
thinkingLevel: high
---
```

A preset `outputFile` is validated at dispatch exactly like the `outputFile` parameter — it requires the `write` tool, so a preset that excludes `write` is a hard conflict. `timeout` is deliberately **not** a preset field: the deadline belongs to the call/template tier, not the persona (ADR 0022 §6).

Custom presets override built-ins with the same name and survive `pi install` updates.

Refer to a preset via the `preset` parameter of `delegate_task` (see above). Parameters on `delegate_task` override preset values.

---

## Task Templates

Task templates are named, saved `delegate_task` configurations with `${param}` placeholder slots. Where presets shape the *persona*, templates capture the **task body itself** — a full, often multi-line instruction with slots filled at call time.

**Templates are file-backed** — you create and edit them as `.md` files, exactly like custom presets. The old TUI add/remove flows were removed because single-line input cannot express a task body; use your editor instead.

**Built-in templates:** `templates/<name>.md` (ships with the extension — one thin companion per builtin preset)  
**Project templates:** `.pi/brl-subagent/templates/<name>.md`  
**Global templates:** `~/.pi/agent/brl-subagent/templates/<name>.md`

Precedence is **PROJECT > USER > BUILTIN** (issue #84 + builtin tier): a custom template with the same `name` as a built-in one overrides it, so you can copy a built-in file into your project directory and edit it to customize. The built-in tier is the fallback — it only appears when no custom template claims the name.

Files are markdown with YAML frontmatter; the **body is the task** (multiline by construction):

```yaml
---
name: code-review
preset: code-reviewer
thinkingLevel: medium
---
Review PR ${pr} in this repository.

Focus on:
- correctness bugs and race conditions
- style and naming consistency
- missing test coverage

Report findings as a numbered list with file:line references.
```

Supported frontmatter fields:

| Field | Type | Description |
|---|---|---|
| `name` | string | *required* — template name used in `delegate_task` |
| `description` | string | One-line summary shown in the browse UI |
| `preset` | string | Preset applied when the template is used |
| `thinkingLevel` | string | `off` / `minimal` / `low` / `medium` / `high` / `xhigh` |
| `outputFile` | string | Output file path (may contain `${param}` slots) |
| `timeout` | number | Max milliseconds for the delegated run |
| `tools` | list | Tool allowlist (empty = no tools) |
| `excludeTools` | list | Tools to exclude |
| `noBuiltinTools` | `"true"` / `"false"` | Disable all pi built-in tools |
| `inheritSystemPrompt` | `"true"` / `"false"` | Override system-prompt inheritance (default `true`) |

Invalid files (missing `name`, bad `thinkingLevel`, non-numeric `timeout`, …) are skipped with a logged warning. Both directories are scanned on session start. Templates survive `pi install` updates — the same property as custom presets.

**Built-in templates shipped with the extension** (VERB-form names, deliberately distinct from their companion presets):

| Template | Companion preset | thinkingLevel | Task shape |
|---|---|---|---|
| `code-review` | `code-reviewer` | medium | Review ${target} for correctness, security, style |
| `security-audit` | `security-auditor` | high | Audit ${target} — injection, authz, secrets, dependencies |
| `write-tests` | `test-engineer` | medium | Write tests for ${file} incl. edge cases |
| `debug-issue` | `debugger` | medium | Debug ${symptom}: reproduce, isolate, fix |
| `refactor` | `refactorer` | medium | Refactor ${target}, preserve behavior |
| `write-docs` | `tech-writer` | low | Document ${topic} with an example |
| `analyze-data` | `data-analyst` | medium | Analyze ${dataset}: patterns, outliers, trends |
| `implement-feature` | `dev-agent` | medium | Implement ${feature} per project conventions |
| `prototype` | `rapid-prototyper` | low | Prototype ${idea} fast, working > polished |

These are deliberately THIN teaching examples — 2-4 line bodies showing `${param}` slots in action, with `preset:` pointing at their companion. Copy one into your project `templates/` dir to customize it (the copy then overrides the built-in).

**Usage:** pass the template name plus parameter values to `delegate_task`:

```js
delegate_task({
  template: "code-review",
  params: { target: "https://github.com/org/repo/pull/42" },
});
```

The built-in `code-review` template's slot is `${target}` (its companion `security-audit` / `refactor` templates use `${target}` too). The `${pr}` slot in the custom-template YAML example above belongs to *that* file, not the built-in one.

- Every `${param}` slot in the template must be provided in `params` — a missing slot fails the call with an error listing the missing names.
- Template fields are **defaults**: explicitly-provided `delegate_task` parameters override them.
- The template's task **replaces** `params.task` entirely.
- Extra keys in `params` are ignored.

**Templates and presets — how they interact:**

- **Dependency runs one way.** A template MAY declare a `preset:` dependency; presets know nothing about templates. Deleting or renaming a preset silently leaves templates that reference it without it.
- **Preset-less templates are not rescued by auto-route.** A template without a `preset:` field runs preset-less — `params.template` itself counts as explicit intent, so the E2 keyword auto-router does NOT kick in. (The same suppression applies when `preset`, `tools`, `excludeTools`, or `noBuiltinTools` are given explicitly.)
- **Full precedence chain** (highest first):

  `explicit delegate_task param > template field > preset defaults > config fallback`

  The template's own `preset:` field slots in as a *template field*: an explicit `preset` param wins over the template's `preset:`, and the resolved preset's defaults (thinkingLevel, systemPrompt, tools, …) fill whatever the params and template leave unset. Config-level defaults (gitMode, approvalMode, maxThinkingLevel caps, …) apply last.
- **Tool fields are replaced, never merged.** A template's `tools` fully overrides the referenced preset's `tools` (same for `excludeTools`/`noBuiltinTools`) — the template's list wins entirely, it is not unioned with the preset's. Mixing still works per-field: a template that sets only `tools` still inherits the preset's `excludeTools`/`noBuiltinTools`.
- **Nonexistent-preset refs warn at session start (issue #81).** A template whose `preset:` names a preset that does not exist is caught by a load-time cross-check: `validateTemplatePresetRefs` warns at session start (and on preset add/remove) naming the template, the dangling reference, and the consequence — the delegation would otherwise run preset-less **silently** with auto-route suppressed. Warn-not-skip: the run still proceeds preset-less, but it is no longer silent. A typo'd preset now produces a visible warning; keep `preset:` names in sync with installed presets.

| Template `preset:` | Result |
|---|---|
| names an existing preset | preset applied (template-field slot in the precedence chain) |
| absent | template runs **preset-less**; auto-route does NOT rescue it |
| names a nonexistent preset | **warned** preset-less run (session-start warning names template + dangling ref), auto-route still suppressed (issue #81) |

`/brl-subagent templates` now **browses only** — it lists your saved templates and shows their details; creation and editing happen in your editor.

## Background execution

The tool can spawn the subagent as an independent session that returns an ID immediately and keeps running (`background: true`). Its progress is tracked via `getAgent` and the live monitor while the main session continues. Steering via `steerAgent` delivers the message into the agent's live session — it is queued while the agent runs and delivered after the current tool call finishes, before the next model call. Repeat steers work, and a delivery failure surfaces as a real tool error rather than a recorded-but-undelivered steer.

**Background is the conditional default (issue #361).** When `background` is omitted, dispatch resolves it once from the *effective* approval mode (per-call param, else the configured default — the mode the child will actually run with):

| Call shape | Default |
| --- | --- |
| single task or `tasks` fan-out, effective `approvalMode: 'auto'` | **background** |
| `chain` / `graph` | foreground (an explicit `background: true` is still rejected) |
| effective `approvalMode` `'writes'` or `'always'` | foreground |
| explicit `true` / `false` | honoured exactly |

The approval-aware fallback is the safety property: background runs have no approval dialog, so a mode that gates on the user cannot be reached by a default. Pass `background: false` for a quick probe whose answer the next step needs inline, and `background: true` to force a background run where the default blocks. The effective value is recorded on the run, so a retry restores what the run actually was.

**System prompt semantics:** background sessions are spawned with the same built prompt as foreground subagents (base prompt when `inheritSystemPrompt: true`, custom prompt, preset guidance, and subagent instructions). Like pi's own `--append-system-prompt`, supplying this prompt **replaces** any discovered `.pi/APPEND_SYSTEM.md` / global `APPEND_SYSTEM.md` content — this matches foreground subagent behavior exactly. With `inheritSystemPrompt: true` (the default) your conductor session's instructions — including its own appended content — are inherited through the base prompt.

**Extension/skill isolation:** background sessions never import extension or skill code — not from the target `cwd` (which is LLM-controlled and untrusted — there is no trust prompt in background mode) and not from your global `~/.pi/agent/skills`. This is a deliberate security choice: the prompt is fully specified by the caller, so nothing is lost from the delegation contract. If a task needs installed skills or extension tools, use foreground delegation instead.

**Background safety controls (issue #28):** background agents honor the same safety controls as foreground runs — no more unattended sessions that bypass approval, git isolation, deadlines, or cost:

- **Per-agent timeout** — exactly one deadline is armed per run, by the session that owns it, before the prompt is issued; the budget is anchored at the run record's creation, so the setup and the in-prompt preflight (auth, model resolution) both count toward it. A background run with no explicit `timeout` gets a 30-minute default deadline (the issue #28 orphan protection); an explicit timeout is honored as given — 30 minutes is the default, not a ceiling. On expiry the session is aborted, the agent ends with status `stopped` and the timeout reason, and the run record becomes `failed` / `timeout` — written at the deadline and amended (never re-classified) if the prompt settles later. The abort is cooperative: a prompt that ignores it keeps running, and that run keeps its session directory and its branch lock (and has no registry entry). Timeout values are normalized (`0`/negative/`NaN`/`Infinity`/`≥ 2^31` → no timeout, which for a background run means the 30-minute default) and a double-fire guard prevents the timer from acting on an already-settled agent.
- **Session cost limit (R5)** — the cost check runs before the background spawn, so a session at its limit cannot bypass it by delegating to background. For a background fan-out the whole batch is checked up front as per-task estimate × N.
- **Approval mode** — `approvalMode: 'always'` is rejected for background agents (there is no interactive dialog to approve a diff while running unattended); `'writes'` silently auto-approves with a warning logged. For a fan-out, `'always'` rejects the whole batch before any spawn and `'writes'` warns once for the batch.
- **Transport auto-retry** — a run that dies on a dropped connection is replayed once with its recorded params (see [Transport auto-retry](#transport-auto-retry)), carrying a `<resume-context>` block on the system-prompt side that names the surviving files and the progress bank; the source notice is replaced by a toast so a lost connection doesn't read as a lost run. A second failure surfaces normally.
- **gitMode branch isolation** — with `gitMode: 'branch'` a work branch is created before the run, the agent's changes are committed at teardown so the diff is real, the diff is captured and surfaced via `get_subagent_result`, and the branch is then switched away from and deleted. This requires a clean working tree — a dirty tree is refused loudly rather than risking the base branch. `gitMode: 'branch'` is rejected for background fan-out — see [Background fan-out](#background-fan-out).
- **gitMode worktree isolation** — with `gitMode: 'worktree'` each subagent runs in an ephemeral linked git worktree at `<scratch-root>/worktrees/<runId>` on its own `brl-subagent-<8hex>` branch, leaving the host checkout's `HEAD` and uncommitted edits completely untouched and bypassing the per-repo branch lock. Supported for single foreground, single background, foreground parallel `tasks`, and background `tasks` fan-out (`chain` and `graph` reject it loudly). Explicit `gitMode: 'worktree'` fails closed pre-spawn on non-git directories or unborn `HEAD`; a global config default warns and falls back to `'none'`. Any `outputFile` is re-anchored inside the worktree before prompt assembly so writes never leak into or collide on the host checkout. At settle, empty branches are always deleted and the worktree directory is removed; non-empty branches follow `worktreePolicy` (`'keep-branch'`, `'diff-and-discard'`, or `'auto-merge'` serialized behind a short settle-only per-repo mutex with clean fallback to `'keep-branch'` on dirty/detached/moved/conflicted host state). On a background transport auto-retry, attempt 2 reuses attempt 1's surviving worktree directory.
- **Dry-run preview (`dryRun: true`)** — runs in a disposable managed worktree with `diff-and-discard` forced regardless of `worktreePolicy`, returns the structured `FileDiff[]` in `details.diffFiles` (and a bounded text summary in the result and completion wake), and unconditionally discards the worktree and branch even on failure/abort or crash-record cleanup. Explicit `gitMode: 'none' | 'branch'` and `chain`/`graph` are rejected pre-spawn; sandbox tiers compose independently.
- **Docker Tier 2 sandbox (`sandbox: 'docker'`)** — runs `bash`/`find`/`grep` in an ephemeral `docker run --rm --pull=never` container per command with policy roots bind-mounted at identical absolute host paths, `.git`/read-only roots mounted read-only, credential paths masked/never mounted, host uid:gid, `--tmpfs /tmp`, allowlisted env, and `--network=none` by default. Requires an explicit image (`package.json` `brl-subagent.sandboxDockerImage` or `BRL_SANDBOX_DOCKER_IMAGE`); file tools stay host-side through `sandbox-fs` realpath containment. Missing config/binary/daemon/local image fails closed pre-spawn with no implicit pull; image values starting with `-` are rejected, the preflight is uncached so an external `docker pull` is observed, the image must provide `/bin/sh`/`fd`/`rg` (missing `fd` fails the find call with a named error), and boot recovery sweeps `brl-sbx-*` containers whose recorded owner is dead.
- **Opt-in worktree dependency sharing (`brl-subagent.worktreeShare`)** — linked worktrees do not copy gitignored dependency directories like `node_modules`. A repository may opt in declaratively in its root `package.json` via `"brl-subagent": { "worktreeShare": ["node_modules"] }`. Provisioning uses pure filesystem symlinks (zero shell hooks), validates repo-relative contained paths (rejecting `..`, escaping symlinks, and overlapping entries), skips existing tracked targets, and unlinks every provisioned symlink *before* committing or diffing so symlink entries are never committed.

### Background fan-out

`background: true` with `tasks: [...]` fans out: every task starts as its own background agent, the call returns immediately with **one ID per task** in task order, and the conductor is woken with **one completion message per agent** as each finishes — no coalescing, no batch wake. `chain` and `graph` cannot be combined with `background: true` (rejected loudly): sequential dependencies and dependency waves do not survive fan-out.

Fan-out validates the entire batch before spawning anything. Any invalid task — `cwd`, `outputFile`, an unsupported `thinkingLevel`, an invalid `worktreePolicy`, a failed explicit `gitMode: 'worktree'` git/HEAD preflight, or a pre-task check — rejects the whole batch before a single spawn starts, and the error names the task (`Task N ("label")`). Per-task overrides are honoured: `model`, `thinkingLevel`, `tools` / `excludeTools` / `noBuiltinTools`, `systemPrompt` / `inheritSystemPrompt`, `outputFile`, `timeout`, `cwd`, `priority`, `label`, `worktreePolicy`.

Three checks reject the fan-out up front, before any spawn: `approvalMode: 'always'`; `gitMode: 'branch'` for the batch (the git lock is awaited inside the first spawn and held until that agent settles, so branch-mode spawns targeting the same repository would serialize and block the call — the rule is blanket because the lock is keyed by the resolved repository root, so any two units of the same repo contend; use `gitMode: 'worktree'` for isolated concurrent writes in fan-out); and the session cost limit, checked as per-task estimate × N.

If a spawn fails mid-loop, fan-out stops and reports the failed task plus the IDs already started; an abort mid-loop stops further spawns. Either way, the agents already started stay detached and still wake the conductor. Everything else is unchanged: single background, foreground parallel, the `MAX_PARALLEL_TASKS` cap (8), a live-monitor row per agent, `get_subagent_result` / `steer_subagent` / `stop_subagent` by agent ID, per-agent timeouts, and a single `'writes'` approval warning for the batch.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the branch model (`main` = releases, `dev` = integration),
the worktree workflow, and the test gates. Development docs live in [`.development/`](.development/).

## Changelog

See [CHANGELOG.md](CHANGELOG.md) for the release history.
