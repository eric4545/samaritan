# Full-picture check: walk every consumer of the operation

A feature is not done when `generate manual` renders it. The parsed
`Operation` feeds the manuals, the run loop (sidecar is the default mode), the
session file, `events.jsonl`, `report.md`, `report merge`, `sessions` and
`resume`. Groups shipped with the manuals correct and the run artifacts
unaware of the group: two groups of one file wrote identical-looking reports,
`report merge` blended them by step index into one "complete" run, and
`sessions` could not tell them apart. Reading the code did not show it; a real
run did.

**Applies to any change that touches** the operation YAML or schema, the
parser's output (which steps exist, their order, names, variables), a CLI flag
that selects or filters (an environment, a group, a PIC, a step range), or a
`StepContent` field.

## The surface matrix

Before coding, write this table in the PR description with one line per row:
what the feature does there, or `n/a` plus the reason. An empty row is a
missing answer, not a "no".

| # | Consumer | Where | Ask |
|---|---|---|---|
| 1 | Parse + validate | `src/operations/parser.ts`, `src/validation/`, `validate.ts` | Typos rejected? Every projection validated? |
| 2 | Manuals | `src/manuals/`, `generate.ts` | Multi-env AND `--env`, Markdown AND ADF/Confluence. See `manuals.md`. |
| 3 | Other generators | `generate docs`, `generate schedule`, `diff`, `qrh`, postmortem from a run | Do they need the same selection flag? |
| 4 | Run loop, every mode | `run.ts` (sidecar, manual, automatic, hybrid, `--mock`) | Banner, step heading, `[p]`/`[y]`/`[v]`, evidence, `[r]`/`[g]` rollback, `--pic` focus. |
| 5 | Session + resume | `src/models/session.ts`, `session-manager.ts`, `resume`, `sessions` | Is whatever shapes the step list stored on the session and re-applied? Is it shown in the listing? |
| 6 | Events | `logger.emit` in `run.ts`, `src/lib/session-log.ts` | Does `session_start` (or the step event) record it? The report is built ONLY from events. |
| 7 | Report | `src/lib/report-generator.ts` | Can a reader of `report.md` alone tell which runbook, environment and group ran? Old logs without the field still render. |
| 8 | Report merge | `src/lib/report-merge.ts` | Steps merge by INDEX. Anything that changes the step list must be in `assertSameRunbook` (it compares group, environment and the recorded `session_start.steps`). |
| 9 | Docs, skill, rules, example, CHANGELOG | `docs/`, `.claude/skills/`, `.claude/rules/`, `examples/` | Does every sentence describe behaviour you saw, not behaviour you intended? |

Rows 4 to 8 are the ones that get skipped. The report has no access to the
`Operation` object: anything it must show has to be in an event.

## Prove it with a real run, not a parse

1. Run the feature's example in **sidecar** mode in real tmux (`--attach` to a
   second pane) to the end, and once more with an abort then `resume`.
2. Read the produced `report.md` and the first line of `events.jsonl`.
3. If the feature adds a way to select or filter steps, run two different
   selections of the same file and try `report merge` on them, and look at
   `sessions`.
4. Paste the before/after into the PR. A `run` test that only pipes `q` and
   checks the banner does not count as covering the run.

A test for rows 5 to 8 ships in the same commit (CLAUDE.md rule 1):
`tests/cli/groups.test.ts` ("run / resume") is the pattern: run, then assert
on `report.md`, `events.jsonl`, `sessions` and `report merge`.

## A sub-step is a step, a rollback entry too: three guards

A field that worked on a top-level step was skipped on a sub-step again and
again: `needs`, duplicate ids, run-manifest evidence, `generate docs`, half
of `validate`. Each time, one consumer looped over `operation.steps`. Three
tests now catch it:
- **`tests/parity/step-position-parity.test.ts`** runs every schema step
  field through rows 1, 2, 3 and the run plan at three depths, and requires
  the same effect at each. A new field must be added to `PARITY_FIELDS`
  (see `parser-and-schema.md`).
- **`tests/parity/rollback-position-parity.test.ts`** runs the same probes in
  every rollback list (`rollback.steps`, a step's and a sub-step's `rollback`,
  `variants.<env>.rollback`) at three depths. The schema accepts every step
  field there, and nothing checked that it did anything: a nested `uses:`
  passed `validate` and reached the operator as an empty row. `GAPS` in that
  file is the exact list of fields a consumer still ignores on a rollback
  entry; close one and delete its line, never add one for a new field. A
  per-step check in `validate` also walks `rollbackEntries(operation)`
  (`src/lib/step-walk.ts`): `flattenStepTree` leaves rollbacks out.
- **`tests/parity/top-level-only-scan.test.ts`** fails on any walk, count or
  index of `<operation>.steps` in `src/` without a
  `// steps-scope: <reason>` comment on that line or in the 3 lines above.
  To walk the tree, use `flattenStepTree` (`src/lib/step-walk.ts`) or recurse
  into `sub_steps`. If the top level really is right, say why in the
  comment.

## Steps `when:` leaves out are not part of the run

A step whose `when:` names other environments stays in the flat step list
(step numbers and recorded indices are stable) but is excluded everywhere a
run COUNTS: `executor.excludeSteps(envFilteredIndices(flatSteps))` right after
the executor is built in `run` and `resume`, so `totalSteps`,
`session_start.total_steps`, the report's `Steps completed: N/M` (and its
cancelled → completed promotion), `sessions` progress, the start banner
(`Steps: 2 (1 only for other environments)`) and the heading's `1/2` all
count only this environment's steps. A new counter must do the same.
Tests: `tests/cli/when-filtered-run.test.ts`, executor `excludeSteps`.
