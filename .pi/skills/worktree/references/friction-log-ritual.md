# Friction log ritual

Log a friction **when one occurs** — not once per cycle. A clean delegation
cycle logs **nothing**, and that is the expected outcome. Append one row to the
table in `.development/FRICTION_LOG.md` (one shape — never mix lists and
tables):

```
| YYYY-MM-DD | <tag> | <observation> |
```

Escape a literal `|` inside the observation as `\|` (GFM splits cells on it).

One line, no elaboration, no judgment — what happened, not what to do about it.
Log frictions as they happen, not deferred to sprint end. The purpose is the
tripwire against losing *genuine* workflow observations to the dopamine of
merged PRs — signal, not ceremony.

**What counts:** anything that took an unexpected path — *or could have*. A
near-miss qualifies (a wrong course proposed and caught before it shipped), not
just a realised failure. **This is not a blame log**: it records paths, not
people — no finger-pointing at the assistant, the conductor, or the user,
because a log that assigns fault stops being written in honestly. Its purpose
is **enlightenment** — what can we improve in how we develop, useful for
brl-subagent and portable to other projects.

**Never manufacture an entry to satisfy the ritual.** A forced or padded entry
is worse than silence: the log feeds the Rule 11 class counts (≥2 occurrences →
P0), so an invented friction can fabricate a recurrence and produce a false
priority. An empty log over a clean cycle is a correct log.

**Count by key, not prose.** When the friction is a smell, open the observation
with its smell key (`duplicated-code`, `oversized-function`,
`too-many-parameters`, `deep-nesting`, `oversized-file` — the vocabulary in
`references/review-dispatch.md`):

```
| 2026-10-25 | implement | `duplicated-code`: the completion prose re-landed in a second surface |
```

Then Rule 11's ≥2-occurrence count is a `grep` on a key rather than a re-read of
every row's prose — the class is the same whether it arrived via review, the
prose guard, or a delegation failure, and past cycles' rows become countable
after the fact.

**Archives.** Entries older than a cutoff move verbatim to
`.development/FRICTION_LOG_ARCHIVE-<date>.md`, with their closed windows and
dispositions in the paired `.development/FRICTION_DISPOSITIONS_ARCHIVE-<date>.md`.
The live log and ledger restart row numbering at 1 from the first retained entry;
the archive pair keeps its own numbering and still validates through
`--ledger`/`--log`. The first archive is `2026-12-01` (rows 1–245; the live log
starts at 2026-12-05). Never split an archive mid-window: cut on a window boundary.

## Dispositions

The log is a tripwire, not a record of outcomes. Rule 11's outcome lives in
`.development/FRICTION_DISPOSITIONS.md` — one cumulative table with a `cycle`
column, one row per class, and a window (`from..to`) over **data-row indices**.

- **Never insert or edit a logged row.** The ledger maps by row index, so an
  insertion re-targets every later row; the tool detects the arithmetic drift
  only where a gate pins it, so this is a human-review obligation.
- **The tag is a human hint, not the ledger key.** The key is the row index; the
  smell-key example above still stands, and its key lives in the observation —
  the index mapping does not depend on it.
- **At close, every row in the cycle's window is assigned to exactly one class**
  (or is a `CYCLE … CLOSED` record, which is counted and excluded). An
  evidence-only class writes `rows: —`, and it never licenses skipping another
  row's disposition.
- **The ledger is the receipt; `--check` is the refusal.** A cycle is not closed
  until `node scripts/friction-disposition.mjs --check --cycle <name>` exits 0,
  and `--render` refreshes the issue cells so a merged issue updates its own row
  instead of being remembered. See Rule 11 in `SKILL.md`.

### The close protocol — generate, dispose, cite, resolve, commit

```
1. mkdir -p .development/friction-candidates
2. python3 .pi/skills/worktree/sprint-metrics.py \
     --since <cycle-open instant> --until <cycle-close instant> --sprint <cycle> \
     --candidates .development/friction-candidates/<cycle>.json
3. for each candidate: `class: <ledger class>` or `dismissed: "<why not friction>"` (non-blank; the seam does not enforce a length)
4. node scripts/friction-disposition.mjs --check --cycle <cycle> \
     --candidates .development/friction-candidates/<cycle>.json \
     --source-root "$SESSIONS" --source-root .pi/subagent-logs
5. commit the candidates file with the ledger
```

- **`$SESSIONS` is the project's own store, not its parent.** `~/.pi/agent/sessions`
  holds one directory per project, named by the project path with `/` → `-` and wrapped
  in `--` (so `/home/you/work/app` is `--home-you-work-app--`):
  `SESSIONS=$(ls -d ~/.pi/agent/sessions/*<project-fragment>*)`. Passing the parent
  finds no `*.jsonl` at that level, refuses every session candidate as
  `unresolvable-source`, and the refusal blames the evidence when the root was simply
  one level too high — the one-line symptom is a close whose citations all report
  "the evidence is retired" while the files sit intact one directory down (#578).

- **`mkdir -p` first.** The generator writes to an explicit path and refuses a
  directory that does not exist — it will not create one for you.
- **`--until` is explicit, never the default.** The generator's default window ends
  *today*, which would let events after the close into a closed window. Both
  instants are the cycle's own: `--since` the open, `--until` the close.
- **A dismissal only has to be non-blank.** Write the reason — "not friction" is
  enough — but understand what that is: the seam checks that the field is
  non-empty, not that the sentence is convincing. The quality of a dismissal is a
  human-review obligation, declared, not a machine one.
- **`--source-root` is what makes the citations mean something.** Each root is
  searched for the cited file's rotation family (the live file and `.1`–`.5`), and
  the cited line's bytes must still hash to the digest the generator recorded. An
  evidence line that has rotated out of the family, or whose file is gone, is a
  refused close: dismiss the candidate or cite a line that still exists. Without
  `--source-root` nothing resolves at all (the flag is opt-in, and the tool's output
  is then unchanged from before #533) — the ritual always passes it.
- **The candidates file is committed with the ledger.** It is the record of what the
  seam checked; an uncommitted one cannot be re-checked by a later reader.
