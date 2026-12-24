---
paths:
  - "src/manuals/**"
  - "src/cli/commands/generate.ts"
  - "src/manuals/**/*.ts"
---

# Manual generators (Markdown / ADF / Confluence)

Traps that repeatedly caused bugs when editing the generators. Reproduce in
every format before claiming a rendering fix (CLAUDE.md rule 7).

## `git add src/manuals/` requires `-f`

`.gitignore` contains `manuals/`, which also matches `src/manuals/`, so plain
`git add src/manuals/*.ts` silently fails. Those files are already tracked, so
use `git add -f src/manuals/<file>` to stage them.

## Two rendering paths inside `generator.ts` (easy to update one, miss the other)

- `generateStepRow` / `generateSubStepRow` — multi-env table format (used
  **without** `--env`).
- `generateSingleEnvManual` → `renderStep` — heading format (used **with**
  `--env`).

When adding a field to `renderStep` in `generateSingleEnvManual`, cover each new
field with a test — the pattern of adding rendering logic without a test is how
the `else if` instruction/command bug went undetected.

## Update ALL generators when a feature affects rendering (critical — often missed)

A feature that changes how steps/evidence/rollback render must be applied to
every format, or the formats silently diverge:

1. Data model in `src/models/operation.ts`
2. Parser in `src/operations/parser.ts`
3. JSON schema in `src/schemas/operation.schema.json`
4. **ALL generators**:
   - `src/manuals/generator.ts` (Markdown) — pass `operationDir` for file
     reading; update BOTH rendering paths above.
   - `src/manuals/adf-generator.ts` (ADF/JSON) — receives `operationDir` via
     `generateADF` → `createStepsTable`.
   - `src/cli/commands/generate.ts` (Confluence markup) — pass `operationDir`
     for file reading.
5. CLI commands to pass the operation directory where needed.
6. Tests for all output formats.

## Evidence rendering specifics

- Evidence **metadata** (types, required status) is shown once in the step
  column. Evidence **results** are shown in environment-specific columns; each
  environment shows only its own `evidence.results.<env>`.
- For `command_output`/`log` results with `file`, generators read the file and
  embed it as a code block (path is relative to the operation file, same as
  `script:`). Screenshots/photos render as images; other types as download
  links. When `results` are absent for an env, a `# Paste command output here`
  placeholder is rendered for `command_output` evidence only.

## Rollback rendering — iterate ALL entries, route through the shared helper

Every step-level rollback site loops `step.rollback.filter(hasRollbackContent)`
— NOT `step.rollback?.[0]` (that silently dropped foreach-expanded / authored
siblings). Each per-format rollback site routes through ONE recursive helper
(`renderRollbackStepSingleEnv`, `renderRollbackCellMarkdown(..., includeSubsteps)`,
`emitRollbackRow`, ADF `buildRollbackCellNodes`/`pushRollbackRows`, Confluence
`renderInlineRollback`'s `buildCell` + `emitRollbackRow` + `renderRollbackDocStep`).
Don't re-copy a rollback renderer — extend the shared one. What an entry says
besides its work (approval, description, `needs`, `ticket`, `timeline`) comes
from ONE function, `rollbackNotes` (`src/lib/rollback-notes.ts`), drawn by all
formats and `generate docs`: add a new note there. `hasRollbackContent` must
be true for everything the run stops at (an approval, `confirm:` or required
evidence with no command): an approval-only entry used to be missing from the
manual while the run asked for it. Tests: `tests/manuals/rollback-notes.test.ts`. See
`.claude/rules/parser-and-schema.md` for the full rollback-parity contract.

**One column per environment: `withRollbackPerEnv`.** The multi-env Markdown,
ADF and Confluence generators walk the BASE steps, so their entry points wrap
the operation in `withRollbackPerEnv` (`src/lib/rollback.ts`): every rollback
entry carries what it is in each environment (`variants.<env>` of the step:
variables or its own `rollback`; `variants` on the entry; the step's `when:`).
Each cell helper reads its entry with `rollbackEntryIn(rb, env)` and nothing
else. Before, production's column showed staging's target. The `--env`
Markdown, `--minimal` and the run resolve the same through
`filterRollbackByEnv` / `mergeStepVariant`. Tests:
`tests/manuals/rollback-per-env.test.ts`.

**`when:` at every rollback level.** `rollbackEntryIn` is `undefined`
(`rollbackAppliesToEnv`) for one that does not apply: an entry
for other environments is `-` / empty in that cell, and the sub-step loops
skip one WITHOUT renumbering (`↳ 2` stays `↳ 2`, `Rollback.2` stays
`Rollback.2`), as `when:`-hidden steps keep the others' numbers. The single-env
manual filters inline entries the same way and folds
`scopeStepRollbacksToEnv(steps, env)` into its Rollback Plan. Before, a
nested sub-step's `when:` (and in `--env`, a top-level entry's) was ignored
in all four formats. Tests: `tests/manuals/rollback-nested-when.test.ts`.

## `aggregate_step_rollbacks` centralizes rollbacks + emits jump-links/anchors

When `operation.rollback?.aggregate_step_rollbacks` is true, every generator
(gated on a `linkRollbacks`/`aggregateRollbacks` anchor table, `undefined` when off, threaded to the row
helpers) does THREE things — keep them in lock-step across all four paths:

1. **Inline rollback → jump-link.** Each step/sub-step inline rollback block
   collapses to a single link instead of the full table/heading. The label is the
   SEMANTIC heading from `rollbackLinkFor` (`Rollback for "<name>"`), NOT a
   numeric position — so link text and target heading share a searchable phrase:
   Markdown `↩ **Rollback:** [Rollback for "<name>" ↓](#<anchor>)`, Confluence
   wiki `[Rollback for "<name>" |#<anchor>]`, ADF a `link` mark to `#<anchor>`.
2. **Rollback Plan carries the jump target.** The folded entry advertises
   `EffectiveRollbackStep.sourceAnchor` AND `sourceHeading` (both set by
   `buildGlobalRollback`). The target differs by format because sanitizers
   (GitHub) rewrite hand-authored `<a id>` to `user-content-…` with no clean
   `#slug` alias — only HEADING slugs jump. So **Markdown** renders the folded
   entry as a real heading `### <sourceHeading>` whose slug IS the anchor (multi-
   env: heading + mini env-table split out of the explicit-steps table; single-
   env: `renderRollbackStepSingleEnv(..., headingOverride=sourceHeading)`), NO
   `<a id>`. Confluence wiki keeps `{anchor:...}` and ADF the `anchor` macro
   (`extension` node, `extensionKey:'anchor'`) — native macros already jump.
   Emit once per source step (dedup Set).
3. **Drop the duplicate `Rollback Procedures` section** (Markdown multi-env + ADF)
   so full content lives only in the Plan.

The anchor id MUST match on both sides, and two steps must never share one.
Both come from ONE table per manual: `rollbackAnchors(steps)` (`src/lib/anchor.ts`)
maps each RAW step name to `{heading, anchor}`; each renderer builds it once from
the SAME step list it passes to `buildEffectiveRollback(plan, steps, table)` (multi-env
and ADF: `operation.steps`; single-env: `stepsForRollback`, computed before
`renderStep`; Confluence: `filteredOperation.steps`) and threads it as
`linkRollbacks?: RollbackAnchors` (was a boolean) to the link sites, which call
`rollbackLinkFor(table, step)`. The anchor is `headingSlug(heading)` — GitHub's
rule (github-slugger: keep letters/marks/digits/`_`/space/`-`, space → `-`), NOT
`slugify` (ASCII-only, collapses punctuation: `slugify` gave `Scale up`/`Scale_up`
and `Deploy app`/`Deploy-App` one anchor each, so both links landed
on the second step's undo and the first rendered without a heading). A later,
different name whose anchor is taken gets ` (2)`, ` (3)`… (`headingSlug(h + " (k)")
= headingSlug(h) + "-k"`). Proved distinct in `formal/Samaritan/Manual.lean`;
`tests/lib/anchor.test.ts` checks `headingSlug` against github-slugger;
`tests/manuals/rollback-anchor-collision.test.ts` checks every format.
`slugify` stays for run-manifest keys only (`resolveStepKey`). Never re-derive
an anchor from the provenance label or at a link site. Caveat: a heading inside
user-authored text with the same slug would still shift GitHub's numbering.
ADF top-level step rollbacks have no inline row (they only
live in Procedures/Plan), so that inline jump-link does not appear there.
A sub-step's rollback is a ROW of the open step table in ADF and Confluence
(a heading would cut the table in two), and `Rollback Procedures` lists
sub-steps too (`flattenStepTree`).
Fixtures: `aggregated-global-rollback.yaml` (top-level); the sub-step jump-link
case reuses `nested-substep-with-rollback.yaml` with the flag set in-test. Flag
off → output byte-identical to before (regression-tested).

## Step conditions — one wording, every site

`if:` renders as `Condition: …` and `ask_if:` as `Ask first: … — skip the
step if not`, from `conditionManualTexts` (`src/lib/condition.ts`): step and
sub-step cells (Markdown `<br>🔀/❓ <em>…</em>`, ADF `🔀/❓` paragraphs,
Confluence `(?)`), single-env `> Condition:` / `> ❓ Ask first:`, and every
rollback-entry helper (before the `confirm` line). The parity test strips
each format's mark and requires byte-identical output to the same operation
without conditions (`tests/manuals/step-conditions.test.ts`).

## `--resolve-vars` must pass step.variables

All generators (`generator.ts` single/multi-env, `adf-generator.ts`,
`generate.ts` Confluence) must pass both the env/common variables AND
`step.variables` (or `commonVariables` for the shared multi-env name cell) to
`substituteVariables` (`src/lib/step-resolution.ts`) so step names, commands,
instructions, and `expect`/rollback content resolve correctly.

**A rollback entry's own `variables:`.** Every rollback cell/heading helper
(`renderRollbackCellMarkdown`, `renderRollbackStepSingleEnv`, ADF
`buildRollbackCellNodes`, Confluence `buildCell` + `buildRollbackCells`)
resolves with `scopeVars = {...stepVariables, ...rb.variables}` (the
owner's, then the entry's own), and the inline `↳ N: <name>` label of a
nested entry resolves too. Before, all four formats printed an entry's own
`${POOL}` literally while the run resolved it.

## `--resolve-vars` pre-pass: `resolveOperationVariablesForManual`

`renderManual` (generate.ts) runs every `--resolve-vars` manual through
`resolveOperationVariablesForManual(op, targetEnv)` (`step-resolution.ts`)
after `injectBuiltinVariables`: env variable tables are chain-resolved, the
description resolves, and with `--env` `common_variables` is REBOUND to the
selected env's variables — ADF/Confluence/HTML keep the shared-cell table
layout for `--env`, so their name cells would otherwise leave env-specific
`${VAR}` literal. Operation-level rollback row labels (`Rollback Step N:
<name>`, all three table emitters) and ADF `Rollback for:` go through
`resolveDisplayText` like step names. Never print `rb.name`/`step.name` raw.

## Snapshot workflow

After changing a generator, run `npm run test:snapshots:update`, review the
diffs carefully, and commit generator changes + updated snapshots together.

## `when:` never renumbers: left-out steps are one-line entries

Step numbers are AUTHORED in every renderer (single-env `renderStep`,
multi-env `generateManualContent` via a `stepNumbers` map, Confluence and ADF
`stepEntries`), because the run, `--from-step`, the pickers and `report.md`
use the same number. A step or sub-step whose `when:` names none of the
manual's environments is NOT filtered out of the step list: each renderer
checks `isStepInScope` (`src/lib/step-scope.ts`) and prints
`renderOutOfScope` / `outOfScopeTableRow` / `confluenceOutOfScopeRow` /
`adfOutOfScopeRow` (name + `outOfScopeNote`, `—` cells) and nothing else of
it: no command, instructions, expect, evidence, sub-steps or rollback.
Sections that list what the environments DO (Rollback Procedures, the
Rollback Plan) still use the filtered list (`filterScopedSteps` /
`filterStepsForEnvironments`). Before: the multi-env table renumbered after
dropping a step scoped to an undeclared env, the HTML `--env` manual
renumbered from 1, and ADF `--env` printed a left-out step's rollback.
Tests: `tests/manuals/when-scope-gaps.test.ts`.

**A sub-step inherits its parent's `when:`.** The per-environment tables check
each row on its own, so all three table generators and `diffEnvironments`
first apply `withInheritedWhen` (`src/lib/when-inheritance.ts`). Before, an
unscoped sub-step under `when: [staging]` printed its command in the
production column. No shared environment = `[NO_SHARED_ENVIRONMENT]`, never
`[]`. Tests: `tests/operations/uses-when.test.ts`.

## `renderExpectParts(expect, format)` — pass the target format

`lines_match` templates hold `<placeholder>`s: raw in Markdown they are HTML
tags (swallowed), and `-text-` is strikethrough in Confluence wiki. Markdown
call sites pass `'markdown'` (lists) or `'markdown-table'` (table cells: `|`
escaped), Confluence `'confluence'` (`{{…}}`, wiki characters escaped), ADF
and the run loop keep the `'plain'` default. Only `lines_match` uses the
format; the compiled pattern never appears in a manual.
