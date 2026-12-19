# Brief: Rule 24 — probe isolation (#681)

## Want

Anything to grill me on issue #681?

## Facts

- Issue #681 (`gh issue view 681`, 2026-12-19) records the stale Rule 23 observation from PR #680's C3 diff read: `.pi/skills/worktree/references/rule-notes.md:360-378` carries `## Rule 23` titled “A dispatched agent's probes must be isolated from the host (Rule 23 — the probe-isolation class)” (`rule-notes.md:362`), while `.pi/skills/worktree/SKILL.md:393` defines Rule 23 as “The dispatch header (Rule 23 — no code from an unagreed plan).”
- `rule-notes.md:3-6` states that rule numbers match `SKILL.md` exactly; its contents list stops at Rule 21 and omits the Rule 23 section.
- `git log -S 'probe-isolation'` shows commit `d3eee34` (2026-11-07) added the probe-isolation Rule 23 narrative only to `rule-notes.md` (not `SKILL.md`); commit `214a7ff` (2026-11-28) added the dispatch-header Rule 23 to `SKILL.md`; commit `4f472c2` (2026-12-06) removed Rule 22 (the Jev ritual) per ADR 0030.
- Current `.pi/skills/**` has no live occurrence of `env -i`, `PI_OFFLINE`, `loopback`, or provider-probe isolation outside `rule-notes.md`; `SKILL.md`'s numbered rules run 20, 21, 23 (Rule 22 removed) and Rule 23 is the dispatch header.
- PR #680 (closed #678) was reviewed at `bb68986` (C3 approve, merge commit `d0c9906`); the stale Rule 23 observation was deliberately left out of scope and filed as #681.
- Docs guards covering this corpus exist at `scripts/audit-scratch-instructions.mjs`, `scripts/check-vocabulary.mjs`, `scripts/check-brief-usage.mjs`, and `scripts/check-contract-tracking.mjs`.

## Settled decisions

| Decision | Answer | Rationale |
| --- | --- | --- |
| Disposition of the orphan probe-isolation narrative | Promote it to a live **Rule 24** in `.pi/skills/worktree/SKILL.md`; keep Rule 23 as the dispatch header | The rule was intended to be live (`d3eee34`), addresses a real safety/credential-exposure class absent from current `SKILL.md`, and Rule 24 is the next free number |
| `rule-notes.md` reconciliation | Renumber the existing probe-isolation `## Rule 23` section to `## Rule 24` (`24. **…`) and align the contents list; leave no `## Rule 23` heading that contradicts the dispatch header | Keeps narrative numbering aligned with `SKILL.md`; no second Rule 23 |
| Rule 23 dispatch header | Unchanged in `SKILL.md`; no narrative required in `rule-notes.md` for this issue | Only the stale probe-isolation collision is in scope |
| Scope limits | Docs only: `.pi/skills/worktree/SKILL.md` and `.pi/skills/worktree/references/rule-notes.md`; no `src/`, shipped `presets/`, or probe behavior change | #681 is a C3 documentation reconciliation |
| Verification / done | Every remaining `rule-notes.md` `## Rule N` heading matches the `SKILL.md` Rule N title; no stale probe-isolation reference under Rule 23; contents list matches headings; docs guards green; C3 diff read | Directly falsifiable and matches the repository's docs guards |

## Done / acceptance

- `.pi/skills/worktree/SKILL.md` includes a numbered Rule 24 for probe isolation after Rule 23, carrying the existing requirements (isolated `env -i`/scratch `HOME`/`PI_CODING_AGENT_DIR`/loopback-only provider, no agentic CLI for source questions, name and prove the scratch env).
- `.pi/skills/worktree/references/rule-notes.md` has the probe-isolation narrative under `## Rule 24` / `24.`, with the contents list aligned and no stale `## Rule 23` probe-isolation heading.
- No remaining `rule-notes.md` `## Rule N` heading/title contradicts `SKILL.md`; docs guards (`audit-scratch-instructions`, `check-vocabulary`, `check-brief-usage`) stay green; docs-only C3 diff read.
- No production `src/` or shipped `presets/` change.

confirmed: 2026-12-19 by azmeen
