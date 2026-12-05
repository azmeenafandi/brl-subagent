# 0015. Two knowledge layers: CodeGraph for structure, graphify for semantics

- **Status:** Accepted
- **Date:** 2026-10-10
- **Issues:** #230
- **Amended by:** ADR 0016 — graphify is retired; CodeGraph is the sole structural index. The two-layer split and the Phase 2 criteria below are superseded (the structural half of this decision stands).
- **Addendum:** 2026-11-04 — the routing list is a floor, not the whole surface; interactive recon commands + the CodeGraph-first rule (Rule 13). See the addendum below.

## Context

The cockpit's knowledge graph is refreshed at every merge into `dev` (`graph-refresh.sh`), and graphify's
extraction is LLM-based. Over the monitoring window the shrink guard refused **7 refreshes — every one a
docs-semantic variance, 0 involving `src/` structure**. The last two days alone needed **both force flags**
(`--allow-partial` + `--allow-dedup-shrink`) on docs-only merges, and one forced run **silently no-op'd** (the
second refusal line was cut by `tail`, so the post-run `graph-check.py` passed against the old file — only the
unchanged `graph.json` mtime caught it). These are the friction log's `graphify-completeness-guard-refusals`
entries, and the class is now an upstream issue (`graphify#3580`).

Phase 0's bake-off (`.development/investigations/codegraph-bakeoff-2026-10-08/findings.md`) tested CodeGraph
1.6.2 as the structural alternative and **PASSED every bar item**:

- **Coverage** — 34/34 modules and 0 missing of 322 exported declarations, in **5 ms**, from SQLite alone.
- **Query parity** — all real question sets correct, including the re-export seam (`getTranscriptPath`) that
  confused graphify, resolved in both directions; `callers` returns semantic references (the enclosing
  function, or the file node for a callback), not raw grep hits.
- **Determinism** — a re-index is byte-identical and a docs-only sync is a **no-op** (CodeGraph indexes no
  markdown at all), so refusals #1–#7 cannot occur; explicit `sync` fits #230 (no daemon, no watcher).
- **Freshness is declared** — `project_metadata.indexed_at_commit == HEAD`, strictly stronger than
  `graph-check.py`'s mtime comparison.

Usage reality decided the split: the conductor's real Rule 13 work is **structural** — callers, impact, blast
radius, affected tests. Doc-concept and community queries are the rarer, on-demand case.

## Decision

- **CodeGraph is the merge-gated structural index.** Refreshed by an explicit `codegraph sync` (or a full
  `codegraph index`) at each merge, run **CLI-only, conductor-side**; the watcher/daemon stays off; **never a
  hook** (#230). Its guard is `codegraph-check.py`: module + exported-symbol coverage plus
  `indexed_at_commit == HEAD` and `index_state = complete`.
- **graphify stays the on-demand semantic/doc layer.** It answers concept, community, and cross-document
  questions; after Phase 2 it carries **no merge gate** and is refreshed only when a semantic query needs it.
- **Routing:** structural questions → CodeGraph (`callers`, `impact`, `query`, `affected`); concepts and docs →
  graphify.
- **This ADR changes nothing about the current gate.** Until the Phase 2 criteria below are met, the merge
  ritual still runs `graph-refresh.sh`; the CodeGraph pair is a documented, manual tool.

## Consequences

- The refusal class leaves the merge gate: docs-only merges can no longer trip a semantic shrink guard, need
  manual two-flag reconciliation, or no-op silently. Structural freshness becomes a single declared-commit
  assertion.
- **Owed before trust transfers:** broader unresolved-ref sampling (14,344 unresolved refs, 12,223 of them
  `calls`; 1,989 unresolved calls in `src/` non-test) — Phase 0 sampled only three symbols; and a supply-chain
  posture review of a **62 MB single-maintainer native binary** (per-platform release assets). Neither is
  assessed.
- **Doc semantics leave the gate.** A knowledge graph that is only structural gives up automatic doc-graph
  regeneration on merge; graphify's doc nodes go stale between on-demand refreshes.
- **Preserved:** `graphify-out/` and doc-concept queries remain available, and the generated docs guards
  (`docs-arch`, `docs-decisions`) are untouched.
- The new dependency is a pinned, `DO_NOT_TRACK=1`, gitignored CLI (`.codegraph/`); a deliberate bump is
  `pnpm add -g @colbymchenry/codegraph@<v>` → full `codegraph index` → refresh green.

## Phase 2 entry criteria (the formal window; an initial one-off trial ran 2026-10-08)

Phase 2 is the dogfood window that decides retirement/narrowing. It begins at the first post-dependabot merge
and runs both refreshes **side by side**:

1. **Run both refreshes** — `graph-refresh.sh` (still the gate) and `codegraph-refresh.sh` (shadowing it) at
   each merge into `dev`.
2. **Measure** — graphify refusal rate (expect 0 for the structural layer), CodeGraph sync wall time, and query
   parity on **5–10 real questions** (not three symbols).
3. **Decide** — retire or narrow graphify after **a week or N merges, whichever comes first**, on that evidence;
   cockpit `.codegraph/` is already present from the 2026-10-08 trial (11 MB, gitignored) — what Phase 2 decides is the per-merge usage, not adoption.
4. **Feed the decision** — unresolved-ref sampling and the binary's supply-chain posture are Phase 2 inputs.

## Addendum (2026-11-04) — the routing list is a floor, not the full surface

The Decision's routing bullet names `callers`, `impact`, `query`, `affected`. Those are the four
**artifact** commands — the ones `recon.sh` parses into a paste-ready Recon block and tests pin. They
are a floor, not the whole CLI: on 2026-11-04 an ad-hoc exploration went around the graph entirely
because the routing sentence was read as the full toolset, and a grep pass missed four `LiveSubagent`
test fixtures that `codegraph explore` named in one call.

What stands unchanged: CLI-only, conductor-side, watcher/daemon off, never a hook (#230); the pinned
version and `DO_NOT_TRACK` posture; no MCP server in the **gate or CI** (nothing in the workflow
depends on one). One machine-local MCP exception was added 2026-11-21 — see the addendum below.

What this addendum records:

- **Rule 13 now covers every code-exploration task**, not only the C1/C2 Recon checkpoint: CodeGraph
  first, no exception; manual `grep` only for a text pattern, a prose/config string, or a gap recorded
  as a finding — with the reason stated.
- **Four interactive commands are CodeGraph too** and are not artifacts: `explore` (area first pass,
  verbatim source — cap the output), `node` (symbol source + caller/callee trail), `callees`
  (downstream; `callers`/`impact` see only upstream), `context` (task map).
- `recon.sh --explore "<area>"` wraps the first-pass form with the freshness gate and a capped output
  (issue #424); the `## Recon` artifact path is unchanged.

## Addendum (2026-11-21) — the Pi MCP exception

CodeGraph 1.6.3 added **Pi** to `codegraph install`, retiring this ADR's "pi is not a supported
target" rationale. On 2026-11-21 (CLI 1.6.2 → 1.6.4) the cockpit gained a **project-scoped,
machine-local** MCP server: `.pi/mcp.json`, matched by `.pi/*` in `.gitignore` so it never ships,
running `codegraph serve --mcp --no-watch` with `DO_NOT_TRACK=1` and `exposure: "direct"`. 1.6.4
exposes a single tool, `codegraph_explore`, so the declared-tool cost is one schema; a one-shot pi
session called it successfully end to end.

It does not move the gate. `serve --mcp` is a **reading** surface: recon artifacts, the merge refresh
(`codegraph-refresh.sh`) and `codegraph-check.py` stay CLI-side and conductor-run, CI never depends on
the server, and `--no-watch` keeps the file watcher off (#230). Measured: the MCP client spawns one
**background server per project** (reparented to init, ~174 MB RSS) that outlives the session — a
cache, not a watcher; stop it with `codegraph daemon`, and it respawns on the next call. `.pi/mcp.json`
is a trust-protected resource; this checkout is covered by the saved decision on
`brl-subagent_workspace` (a bare `.pi` would not need one).

## Addendum (2026-12-05) — 1.6.4 → 1.6.7

The pinned CLI moved to **1.6.7**. The installed binary was **1.6.6** while `SKILL.md` still said
1.6.4 — a doc-vs-reality drift, corrected with this bump. 1.6.7's relevant change is that a
settings/object field is now findable by its name, a word of its name, or the comment above it, for a
`const`, a default export, `module.exports`, an object handed to a call (`defineConfig({…})`) and a
class property; the release states that a **re-index** is required to pick it up.

Procedure run: `pnpm add -g @colbymchenry/codegraph@1.6.7` → full `codegraph index` →
`codegraph-refresh.sh --full` green. Measured: **8 535 nodes / 32 016 edges** in 4.1 s (up from
7 095 / 26 041 at 1.6.4 — the field indexing is the delta), guard **66/66 modules, 0 missing of 748
exported declarations**, index built from HEAD. Probe: `codegraph query "approvalMode"` now returns a
**field** at `src/schema.ts:224`, not only the `ApprovalMode` type alias.

The gate is unchanged: `recon.sh`, `codegraph-refresh.sh` and `codegraph-check.py` remain CLI-side and
conductor-run; `codegraph upgrade` is still never run while pnpm-managed.
