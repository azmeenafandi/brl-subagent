# Frozen Friction Dispositions Fixture

Self-contained fixture ledger for `scripts/__tests__/friction-disposition.test.ts` (issue #727).
Decoupled from live `.development/FRICTION_DISPOSITIONS.md` and live GitHub issue states.

## Windows

| cycle | from | to | opened | closed | provenance |
|---|---|---|---|---|---|
| cycle-one | 1 | 3 | 2026-12-05T10:00:00Z | 2026-12-05T12:00:00Z | frozen fixture window one: rows 1-2 friction, row 3 close record |
| cycle-two | 4 | 12 | 2026-12-06T10:00:00Z | 2026-12-07T12:00:00Z | frozen fixture window two: rows 4-11 friction (8 rows), row 12 close record |

## Dispositions

| cycle | class | rows | evidence | disposition | issue | fix |
|---|---|---|---|---|---|---|
| cycle-one | `process` | 1 | frozen observation one | fixed 3c6a839 | — | mechanical |
| cycle-one | `tooling` | 2 | frozen observation two → 2026-12-05 | stale | — | mechanical |
| cycle-two | `delegation-channel` | 7, 8 | Rule 11 — x2 (2 occurrences) in frozen fixture | folded into #1001 | #1001 closed | mechanical |
| cycle-two | `metrics-coverage` | 11 | 2nd occurrence accepted in frozen doc | accepted → scripts/__tests__/fixtures/friction-disposition/accepted-doc.md::Accepted Process Decisions | — | judgement |
| cycle-two | `process` | 9 | 1 occurrence accepted in frozen doc | accepted → scripts/__tests__/fixtures/friction-disposition/accepted-doc.md::Entries | — | judgement |
| cycle-two | `release-ritual` | 5 | 1 occurrence fixed by immutable commit | fixed 3c6a839 | — | mechanical |
| cycle-two | `spec-evidence` | 10 | 1 occurrence accepted in frozen doc | accepted → scripts/__tests__/fixtures/friction-disposition/accepted-doc.md::Entries | — | judgement |
| cycle-two | `test-isolation` | 4 | 1 occurrence folded into frozen issue | folded into #1002 | #1002 closed | mechanical |
| cycle-two | `tooling-noise` | 6 | 1 observation accepted in frozen doc | accepted → scripts/__tests__/fixtures/friction-disposition/accepted-doc.md::Entries | — | judgement |
