---
name: grill
description: "Grill the human relentlessly about a plan, decision, or idea — one question at a time, each with lettered options and their pros and cons — until the design tree's frontier is empty, then persist the result as a signed brief. Use when stress-testing thinking before a code-writing dispatch, or when the human says 'grill me' / 'grill this'."
metadata:
  credits:
    adapted-from: "mattpocock/skills — productivity/grilling (MIT © 2026 Matt Pocock)"
---

# Grilling

Interview the human relentlessly until you reach a shared understanding. Map this as a **design
tree**: every decision branches into the decisions that hang off it.

Adapted from Matt Pocock's `productivity/grilling` (MIT © 2026 Matt Pocock). The algorithm is his.
Persistence, the refusal and fact-provenance are this repository's additions (§606 Unit 1) — said
plainly so the adaptation never pretends to inherit them.

## The algorithm

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already
settled: the questions you can ask _now_ without guessing at answers you have not heard yet.

**One round asks exactly one question.** The answer reshapes the tree — a settled decision pushes the
frontier outward — so **recompute** the frontier before asking the next one. Never pre-bake a question
list and never ask the whole frontier at once: a batch of questions reads as a form to sign, and the
human cannot tell which answers actually change the work.

### The question shape — four parts, no exceptions

1. **The decision, in one sentence** — what turns on the answer, and what the answer commits us to.
2. **Options, 2–4, lettered** — each a concrete choice someone could point at later. Two options is a
   legitimate fork; one option is a statement, not a question.
3. **Pros and cons per option** — what it buys and what it costs, in the terms that decide it: money,
   wall-clock, risk to existing behaviour, blast radius, reversibility, or debt the next reader
   inherits. State a con even for the option you prefer: an option with no con is either unexamined
   or not a real option.
4. **A recommendation with its reasoning** — or `Recommendation: none` and why you decline. Each
   option must be a possible answer, so "yes" is a letter, never the implied default.

Format a round like so:

```
❓ **Q1 — <title>**
<One sentence: the decision, and what changes depending on the answer.>

**A. <option>** — Pros: <…>. Cons: <…>.
**B. <option>** — Pros: <…>. Cons: <…>.

➡️ **Recommendation: A** — <reasoning, tied to the pros and cons above.>
```

The human answers with a letter. Anything else ("sure", "yes", "go") is not an answer to a lettered
question: ask them to pick, unless the mapping is unambiguous.

### Ask only what is the human's to decide

Three filters; all three must pass before a question is worth asking:

- **No fact answers it.** If a measurement, a file, `codegraph_explore`, or the environment settles
  it, the fact is yours to find — it belongs in `## Facts`, not in the question.
- **It is not yours to decide.** Implementation shape — placement, helper names, diff order, test
  mechanics — is the interviewer's unless the human owns a constraint on it. Asking it spends their
  attention on work they delegated.
- **Two reasonable people could answer differently**, for a reason the human owns: money, risk
  appetite, product surface, sequencing, what the next reader sees, or how much debt to accept, keep,
  or defer.

A question that passes all three is a decision, and only decisions are asked. Everything else is
either a fact to look up or a choice you make and record.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left
silently assumed. **Do not act on it until the human confirms you have reached a shared
understanding.** The confirmed proposition is the state of understanding, not the plan document.

## Facts are yours; decisions are the human's

When a frontier question needs a fact from the environment (filesystem, tools, the repository), find
it yourself — dispatch a subagent with a fresh context window, or use `codegraph_explore`. Never ask
the human anything you could look up. Never read the repository's code directly into the interview:
the point of the fresh context window is that the decision-maker's view stays clean.

Do not block on a lookup: a running exploration is an unsettled prerequisite, so only the questions
downstream of it wait for it. Ask the next question that does not depend on the lookup now.

The **decisions** are the human's: put each to them and wait. No self-answering, no silent assumption.

## Persist the result — `briefs/<slug>.md`

An interview that lives only in context is lost at compaction, so the confirmed understanding is
written down before anything is built. The brief is `briefs/<slug>.md` in the repository (tracked, so
it materialises in every worktree), slug matching `^[a-z0-9][a-z0-9-]{0,63}$`.

The file has four parts, all required of the author. The gate enforces three of them — `#606` §2 lists three
predicates, and `## Facts` is the fourth part of the contract whose provenance a reviewer audits:

1. **`## Want`** — the human's own words, at least one unfenced line of them. The `confirmed:` marker
   is not content, and a fenced block is not body text.
2. **`## Facts`** — each fact **with its source**: the subagent's report, the `codegraph_explore`
   answer, or a file path and line. Provenance is the addition upstream leaves out: a fact nobody can
   trace is a fact the next session re-derives or, worse, trusts.
3. **`## Settled decisions`** — a table with a non-blank decision cell and a non-blank answer cell per
   row. When nothing needed settling, write the zero-decision form `none — <why>`; an empty reason is
   refused, because "we decided nothing, and here is why" is information.
4. **`confirmed: <YYYY-MM-DD> by <name>`** — the last non-blank line, no `<…>` placeholder left in it.
   This is a **record, not authentication**. Nothing proves the human typed it; the gate records that
   a brief claims to be confirmed, and a reviewer audits the claim.

The worktree skill documents the format an author needs:
[`../worktree/SKILL.md`](../worktree/SKILL.md), "Writing a brief".

### Mirroring a settled milestone comment

A settled GitHub milestone comment using the canonical four-part format (`## Want`, `## Facts`,
`## Settled decisions`, `confirmed: YYYY-MM-DD by <name>`) can be mirrored verbatim into
`briefs/<slug>.md` without rewriting — keep the settled wording rather than re-authoring it.

### Optional Live Smoke Checklist

Milestone briefs may add a short **Live Smoke Checklist** of 3–4 real-environment checks covering
gaps mocked unit tests miss — for example a target repo with a non-gitignored `.pi/`, or live
Kitty CSI-u Escape key behavior. Keep it optional and concrete; it is a brief section, not a gate.

## The refusal — the brief is what a code-writing dispatch may not skip

The brief is not advice. A project that opts into `{"brl-subagent": {"processChecks": true}}` makes
`delegate_task` refuse a `dispatch: impl` task that names no brief, and refuse a brief that does not
exist in the dispatch project's tree or does not satisfy the contract above. The two outcomes are
refused (no spawn, an error naming the missing piece) and **escaped** (`brief: none — <reason>`,
spawned with the reason surfaced as a warning).

So the interview ends in one of two honest states: a signed brief, or a recorded escape that says why
there is none. There is no silent third state — which is the whole reason the header is mandatory.

The one prohibition the interview carries with it: **the conductor does not read the repository's code
before the plan is settled.** Facts arrive through a subagent or `codegraph_explore`, never by the
interviewer opening `src/` itself — the counter-example this rule exists for is
`git show HEAD:src/router.ts | head -5`, repository code read with no prohibited tool name in it.
Authorship is not an exemption: a file you wrote is still a file the interview was supposed not to
read. Two exclusions and only two: subagent activity (that is how facts were meant to arrive) and
non-repository sources (network, the private scratch root).

What the prohibition covers, stated once so it cannot drift from the spec's falsifier (b) (#606 r8,
2026-11-28): **code** — `src/`, `presets/`, and the tests that exercise them. A direct shell read of any of
those is the failure condition, whatever the command looks like (`cat`, `sed`, `awk`, `git show`, an
interpreter opening the path). `codegraph_explore` on those paths is sanctioned, as the paragraph above
says, but **bounded: at most 6 calls in the interval, `maxFiles` ≤ 2 per call, symbols named in the query** —
a whole-interface sweep is not a targeted fact; the point is that your judgement runs on the design, not on
implementation content already in context. **Process docs are not code and are always allowed** — `HANDOFF.md`, `.development/**` state and
specs, `.pi/skills/**`, `briefs/**` — because the resume protocol requires them, and a rule that forbade
them would forbid its own steps.

## Where this sits

- **Before** a code-writing dispatch: grill → brief → `dispatch: impl` + `brief: <slug>` → the gate.
- **Not** a factory run. A run never waits for a human: it ends, and the human's later change to the
  ticket tracker or git host triggers the next run. Grilling is the opposite — it waits, deliberately,
  because converting a want into a settled brief is exactly where a human's judgement belongs. The two
  live on different sides of the front door, and only the front door waits.
- Out of scope here: the wiki index and the factory vocabulary (#606 Units 2 and 3), and any cap on
  rounds or questions. "Relentlessly" is the only bound.
