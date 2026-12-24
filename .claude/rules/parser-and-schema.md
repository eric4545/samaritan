---
paths:
  - "src/operations/**"
  - "src/validation/**"
  - "src/models/**"
  - "src/schemas/**"
---

# Parser, data model & schema

## StepContent is the shared base — never bypass it

`StepContent` is the shared base for both `Step` and `RollbackStep`, holding all
"what to do / who does it" fields: `command`, `script`, `instruction`, `timeout`,
`description`, `evidence`, `options`, `session`, `pic`, `reviewer`, `expect`,
`confirm`, `ask_if`.
**Never** add a content/execution field directly to `Step` or `RollbackStep` —
add it to `StepContent` so both types benefit automatically.

`Step`-only structural fields: `name`, `type`, `id`, `phase`, `if`, `foreach`,
`sub_steps`, `when`, `groups`, `variants`, `approval`, `needs`, `template`/`with`,
`variables`, `capture`, `retry`, `rollback`, `section_heading`, `timeline`,
`ticket`, `manual_override`, `manual_instructions`, `estimated_duration`, `env`,
`usesGroup` (parser-set: groups steps expanded from one `uses:` block for
block-aware phase grouping), `usesScope` (parser-set by `stampUsesScope` in
BOTH `uses:` branches, steps and rollback: one id per enclosing expansion,
outermost first; `buildStepDepGraph` resolves a `needs` ref inside the
innermost expansion that holds a match, then outwards, then globally).

## A new step field: register it in the parity test

`tests/parity/step-position-parity.test.ts` reads every step field from
`operation.schema.json` and fails while one is missing from `PARITY_FIELDS`
(`tests/parity/step-position-probes.ts`). Give the field a probe: the YAML
that turns it on, placed by the harness at top level, as a sub-step and as a
sub-sub-step. Every consumer (validate `--strict`, manual multi-env and
`--env`, with and without `--resolve-vars`, ADF, `generate docs`, the run
plan and the run's `needs` graph) must change the same way at all three
depths. Other entries:
- `topLevelOnly`: validate must name the field on a sub-step (as `phase`).
- A probe's `layout`: the field shows in a format, but laid out differently
  by depth.
- A probe's `todo`: a known gap, in the open.

A top-level-only field is a decision you write down, never an accident.

## YAML short forms — expanded BEFORE parsing, never after

`src/operations/shorthand.ts` (pure): `expandStepShorthand` (bare command
string → `{name: first line, type: 'manual', command}`; missing `type` →
`manual` unless `uses`; `when: 'x'` → `['x']`) runs at the top of
`resolveStepReferences` (steps, `sub_steps`, `uses:` files) and the
no-importContext `sub_steps` fallback; `expandRollbackShorthand` (string →
`{command}`, `when` string → list) at the top of `resolveRollbackReferences`
and `normalizeRollbackStep`. Downstream code must never see a shorthand: a
new place that reads raw step entries must expand first. Schema:
`#/definitions/bareCommand` is `steps.items.oneOf[2]` (the step object MUST
stay `oneOf[1]`: many `$ref`s point at it) and `rollbackEntry`
(`rollbackStep | bareCommand`) is the item type of every rollback list. The
step object requires only `name`, plus `anyOf: [required type, not required
uses]`, so `{uses, name}` stays a `uses:` entry exactly as before (both
branches matching = oneOf failure). `pruneOneOfErrors` breaks a tie between
object branches by how many of the data's keys each declares. gen-docs
renders a node with `properties` as `object` even when it has an `anyOf`.
Proof the forms are identical: `tests/operations/shorthand.test.ts`
(deepStrictEqual of parsed steps/rollback, schema, uses files, lint
`line:col`).

## A rollback step IS a normal step — FULL field parity

`RollbackStep extends Omit<Partial<Step>, 'sub_steps'>` with
`sub_steps?: RollbackStep[]`. It accepts the **full** normal-step field surface
(its `StepContent` body plus `name`, `sub_steps`, `foreach`/`matrix`,
`variables`, `if`, `uses`/`with`, …). The ONLY excluded field is `rollback`
itself (no rollback-of-a-rollback; nest via `sub_steps`). This holds for BOTH
rollback concepts — step-level `Step.rollback: RollbackStep[]` and
operation-level `operation.rollback.steps[]` — and in ALL formats.

**Why this kept regressing:** rollback was a hand-maintained subset of a normal
step, duplicated across three places, so `name`, then `sub_steps`, then
`foreach` each got silently dropped in turn. The durable fixes — do NOT undo
them:

1. **Parser** — `normalizeRollbackStep()` is a **spread pass-through**
   (`{ ...r, evidence, expect, options, sub_steps }`), carrying EVERY authored
   field. Don't turn it back into a field-by-field allowlist.
2. **Schema** — rollback shape is defined in exactly ONE place,
   `#/definitions/rollbackStep` (strict `additionalProperties:false`,
   `not:{required:[command,script]}`), referenced by both
   `operation.rollback.steps` and inline `Step.rollback`. Kept at full parity
   with the normal step via `$ref` + `#/definitions/foreach`. The guardrail test
   `tests/schemas/rollback-parity.test.ts` fails CI if any normal-step field is
   missing from `rollbackStep` (minus documented `ROLLBACK_EXCLUDED_FIELDS` =
   just `rollback`). When you add a `Step` field, add it to `rollbackStep` too,
   or to the exclusion list with a reason.
3. **Renderers** — see `.claude/rules/manuals.md` (iterate all entries, route
   through the one shared per-format helper).

**Accepted is not the same as used.** The schema test only proves the field is
allowed. `tests/parity/rollback-position-parity.test.ts` proves it has an
effect, per rollback list and depth, and lists the known gaps. A `needs` that
cannot resolve in a `variants.<env>.rollback` is a `validate` warning, not an
error (`DepIssue.inVariant`), and lint leaves it out: files with one were valid
before it was checked.

**Run-time parity is structural too:** the run walks a rollback's entries
with the SAME step loop as steps (`walkSteps`, see `.claude/rules/run-loop.md`),
so a field that works on a step works on a rollback entry without new code.
Never add a rollback-only execution path.

**`foreach`/`matrix` and `uses`/`with` on rollback steps expand at PARSE TIME**,
exactly like a normal step, via `expandForeachItem()` + `expandRollbackForeach()`
and `resolveRollbackReferences()`. The uses-loading core (circular guard,
per-file `baseDirectory` scoping, template load + `with:` merge + required-`${VAR}`
validation + substitution) is factored into ONE shared helper `expandUsesEntry()`
that BOTH the normal-step `uses:` branch and `resolveRollbackReferences` call —
do NOT re-duplicate the uses-loading logic (that duplication is the exact
parity trap).

**Every rollback list goes through `resolveRollbackReferences`**: a step's
`rollback`, `rollback.steps`, an entry's `sub_steps` (it recurses) and
`variants.<env>.rollback` (`resolveVariantRollbacks`). The last two once
bypassed it, so `uses:`, a bare command and `foreach` there were lost and the
rollback was empty. A new place that holds a rollback list calls it too.
Tests: `tests/operations/uses-when.test.ts` ("a rollback list means the same
wherever it is written").

**Global rollback grouping** (`operation.rollback.aggregate_step_rollbacks`) is
one pure helper `buildGlobalRollback(globalSteps, stepsToAggregate, { aggregate })`
(`src/lib/global-rollback.ts`): explicit `rollback.steps` followed by every
step's own rollback (recursing `sub_steps`) in reverse step order, each named
`↩ Rollback for "<step>"`. It returns `EffectiveRollbackStep[]` — folded entries
also carry `sourceAnchor` / `sourceHeading` (from the `rollbackAnchors` table, `src/lib/anchor.ts`),
the jump-link target the manuals' inline rollback links point at (see
`.claude/rules/manuals.md`). `EffectiveRollbackStep extends RollbackStep` with an
OPTIONAL `sourceAnchor`, so it stays assignable to `RollbackStep[]` and the run
loop / renderers that ignore it are unaffected. All four operation-level renderers
iterate its output unchanged. Fixtures: `global-rollback-substeps.yaml`,
`step-rollback-substeps.yaml`, `rollback-foreach.yaml`, `rollback-with-uses.yaml`,
`aggregated-global-rollback.yaml` (the sub-step jump-link case reuses
`nested-substep-with-rollback.yaml` with the flag set in-test).

## `when:` on a `uses:` entry (`import-scope.ts`)

Two phases. `importSteps` (both `uses:` branches) records the entry and puts its
list on each expanded step as `importScopes`; `applyImportScopes` runs once on
the finished tree, after `foreach`, and intersects. Never intersect at the
`uses:` itself: `when: ["${T}"]` under a loop has no value yet, and a `[dev]`
step was dropped from every item.

**`when: []` means EVERY environment**, so an empty intersection must never be
stored: the step is dropped, like one of another group. For the same reason a
malformed or empty list on an entry in an imported file, which the schema never
sees, throws (`malformedImportWhen`, after `with:` substitution).

`importScopeErrors`: an undeclared name on an entry of the operation's own file
is a parse error (like an unknown group), in a shared file only
`flow/when-undeclared`; an unfilled `${VAR}` is an error in both. The step's own
list is kept as `authoredWhen` on its `StepSource`, and each entry on the
operation (`getUsesImports`, non-enumerable): that is all lint can see of an
entry. A new key that acts on a `uses:` entry goes in `IMPORT_KEYS`, else
`compat/unused-field` reports it. Tests: `tests/operations/uses-when.test.ts`.

## Per-step provenance (`step-source.ts`) — keep it on every step you build

`src/operations/step-source.ts`: the parser stamps every Step / RollbackStep
with `{file, path}` (absolute file or URL, YAML path such as
`['steps', 2, 'rollback', 0]`) as a NON-ENUMERABLE symbol property, so
deep-equality, JSON, snapshots and session files never see it, and object
spreads drop it. Set in `resolveStepReferences` (regular steps, path
`[...basePath, i]`), `resolveRollbackReferences`
(every depth; object-form `rollback:` has no index), and carried by
`copyStepSource` in `expandForeachItem` and `expandRollbackForeach`.
`expandUsesEntry` switches `importContext.sourceFile` to the `uses:` file and
passes its steps path (`[]` for a bare list, `['steps']` for an operation
file). `samaritan lint` turns it into `line:col` and matches
`# samaritan-lint-disable…` comments (`src/lib/lint/source-index.ts`, eemeli
`yaml` for positions; js-yaml stays the parser). If you add a code path that
builds a step object (a new expansion), copy the source onto it or lint
findings for it lose their position. Test:
`tests/operations/step-source.test.ts` (every step of 10 examples resolves).

## Groups are a parse-time projection (keep generators group-unaware)

Top-level `groups:` + step-level `groups: [name]` are a second axis next to
environments. `parseOperation(file, { group })` projects the operation onto one
group: `inSelectedGroup()` drops other groups' entries at the top of BOTH
`resolveStepReferences` and `resolveRollbackReferences` (before `uses:`
expansion, so another group's file is never loaded; both recurse into
`sub_steps`), the group's
`variables` are merged over `commonVariables`, and `operation.name` gets a
` (<group>)` suffix. Generators, validate checks and the run loop therefore
need NO group FILTERING: do not add group filtering to a renderer. The run
ARTIFACTS still have to say which group they are (`session.group`,
`session_start.group`, the report's `- Group:` line, `sessions`), and
`report merge` refuses mixed groups because it merges by step index. See
`.claude/rules/feature-surface.md`.

Commands that act on one runbook call `parseOperationForGroup(file, group)`,
which throws when the operation has groups and none was chosen. `validate`
without `--group` validates every projection (`validateFileAndGroups`). The
session stores `group` and `resume` re-applies it, because step indices depend
on the projection. Undeclared names in a step's `groups:` are a parse error in
every parse, selected or not. Tests: `tests/operations/groups.test.ts`,
`tests/cli/groups.test.ts`; example `examples/deployment-with-groups.yaml`.

## Variable resolution layering (don't conflate the two layers)

1. **Parse time** (`resolveStepReferences`): `${VAR}` inside `step.foreach`
   (values/matrix/include/exclude) is substituted against
   `{ ...commonVariables, ...step.variables }` **before**
   `generateMatrixCombinations`/`filterMatrixCombinations`. `commonVariables` =
   `common_variables:` + top-level `variables:` + `env_file`
   (priority `common_variables > variables > env_file`). This resolves expanded
   step **titles** and bakes the loop value into the expanded step's **content**
   (command/script/instruction/expect + recursively `sub_steps`/`variants`) via
   `substituteVariables(injected, literalCombo)` — for ALL formats, independent
   of `--resolve-vars`. Only combo values that are themselves plain literals are
   baked in (`literalCombo` filters out combo values still holding a `${VAR}`);
   unmatched `${VAR}`s pass through untouched. Env-specific vars are NOT in scope
   here (no env selected yet) — they stay literal, deferred to `--resolve-vars`.
   The authored step **name template** is only suffixed with the combo, not
   substituted, so `${REGION}` can still appear literally in a name.
2. **Generation time** (`--resolve-vars`, `src/lib/step-resolution.ts`
   `substituteVariables(command, envVariables, stepVariables?)`): resolves
   remaining `${VAR}` (including env-specific) against the selected env's
   variables, `step.variables` taking priority. `stepVariables` values that are
   themselves `${VAR}` references are pre-resolved against `envVariables` in one
   pass before merging, so chained references resolve in a single call.
3. **Chains, every engine** — `resolveVariableChains(vars)`
   (`src/lib/variable-resolver.ts`) expands `${OTHER}` INSIDE variable values
   against the same map (DFS, order-independent, any depth; unknown names and
   cycles stay literal — never throw, `${HOME}` in a value is a shell var).
   `substituteVariables`, `resolveVars`/`resolveVarsSafe` (run TUI display +
   `[p]`) and `SessionState.interpolate` (`[v]` expect, automatic send) all
   call it first. Never add a substitution engine that skips it: the run
   pasted `${GROUP_VAR_TARGET}` literally while manuals resolved it, because
   each engine resolved chains differently (or not at all).
   `tests/lib/variable-chain-parity.test.ts` asserts the engines agree.
   **Parse time too:** names that only exist inside a `uses:` expansion
   (template `common_variables` defaults + `with:`) are chain-resolved in
   `expandUsesEntry` (`mergedVars`), and `expandForeachItem` chain-resolves
   its `contextVars` — nothing downstream can resolve those names later.
   `validate` (`validateVariables`) chain-resolves each env (and each
   `step.variables` scope) and warns on a leftover undefined name; a step's
   own `variables:` count as defined for its command/instruction.
   `tests/cli/variable-chains.test.ts` + fixture `variable-chains.yaml` walk
   every consumer (parse, validate, 4 formats, multi-env, run).

Shell parameter expansions (`${X:?}`, `${X:-default}`, `${X##*/}` — any name
that isn't a plain `\w+` identifier) are NOT template variables:
`extractVariables`/`substituteVariables` match only `${\w+}`, so shell guards
pass through untouched (same rule in `variable-resolver.ts`, `session-state.ts`
`interpolate`, `validate.ts` warnings).

## Phase grouping is block-aware

Phase-grouped generators call `groupByPhase(items, getStep)`
(`src/lib/phase-grouping.ts`), NOT raw `step.phase`. Standalone steps bucket by
their own phase; steps expanded from one `uses:` block stay contiguous — the
parser stamps every expanded step with a shared `step.usesGroup = { id, name }`
(outermost `uses:` wins; expansion recurses inner-first), and `groupByPhase`
routes the whole block into one effective phase (`flight` if any step is flight,
else `postflight`, else `preflight`). `usesGroup` is Step-only + parser-set (not
authored, not applied to imported rollback steps). Example
`examples/scoped-preflight.yaml`; helper tests `tests/lib/phase-grouping.test.ts`.
Only TOP-LEVEL steps have a phase. The parser defaults `phase: 'flight'` on
them alone, after `resolveStepReferences`. A sub-step runs in its top-level
step's phase, and `validate` warns when a sub-step sets `phase`. The
Gantt (`--gantt`, `generate schedule`) reads `timelineSteps`
(`src/lib/step-walk.ts`), which gives each sub-step its top-level step's
phase: never group a sub-step by its own `phase`.

## A sub-step inherits its parent's `variables:` (parse time)

`inheritStepVariables` / `inheritRollbackVariables`
(`src/operations/variable-inheritance.ts`), called once in `parseOperation`,
give every `sub_steps` entry `{...parent's variables, ...its own}` (copies,
step source kept), every rollback entry's `sub_steps` their entry's, and the
`sub_steps`/`rollback` of a `variants.<env>` that env's scope. A parent whose
`variants.<env>.variables` change a value gives each child a
`variants.<env>.variables` with its whole scope there, so the one variant
merge (`mergeStepVariant`) resolves it. A rollback entry is NOT given its
owner's variables at parse time: every consumer lays the owner's (as
resolved for the env, variant included) under the entry's at use time
(`rollbackPlan`, the renderers' `{...stepVariables, ...rb.variables}`,
`underOwner` in `buildGlobalRollback` for folded entries). Copying them in
would let the base value beat the variant's. `inheritedVariableNames(step)`
(non-enumerable) lists the inherited names: a check that reports per
declaration (validate's chain check, `env/foreign-reference`) skips them so
a parent's variable is reported once, on the parent. Parity probe:
`variables` (inherited); tests `tests/operations/variable-inheritance.test.ts`,
`tests/manuals/rollback-entry-variables.test.ts`.

## Templates (`template:` / `with:`)

`loadTemplateSteps` loads a step-array OR full-operation file; `extractVariables`
finds `${VAR}` recursively; `substituteVariables` replaces them type-preservingly
(`${TIMEOUT}` with `60` yields number `60`); `resolveStepReferences` inserts
template steps inline at the import location. All `${VAR}` must have a value in
`with:` or the parser throws. Fixtures `tests/fixtures/templates/*.yaml`.

## Postmortem is a separate document type (not embedded in operation.yaml)

Model `src/models/postmortem.ts`, schema `src/schemas/postmortem.schema.json`,
parser `src/operations/postmortem-parser.ts` (validates via shared Ajv
`SchemaValidationError`; parses with js-yaml `JSON_SCHEMA` so unquoted
timestamps stay strings). Renderers live in `src/manuals/postmortem-*.ts`.
Because a postmortem has its OWN sections (not operation steps), the
four-render-path `StepContent` parity concern does NOT apply. See the skill's
`reference/postmortem-yaml.md` for the authoring surface.

The parser also runs `validatePostmortemTimestamps` (impossible dates, and a
timeline `until` of another kind than `at` or before it, are errors). Never
read a postmortem time with `new Date(ts)`: it reads a zone-less value as the
RENDERER's local time. Every time goes through `parseInstant(ts, timezone)`
(zone-less = wall time in the `--timezone` zone, default UTC), and
`postmortemWarnings()` tells the author which fields had no zone. The three
renderers draw the Timeline ONLY from `timelineView()` in
`postmortem-shared.ts` (sort, chart-or-not, which optional columns) and split
events with `eventLines()`; never iterate `pm.timeline` directly in a renderer
or the formats drift. In Mermaid `timeline`, `:` must be written `#58;` (a bare
colon is a parse error; verified on Mermaid 9.4, 10 and 11).

## Schema errors — prune `oneOf` noise, name the field

Ajv (`allErrors`) reports EVERY failed branch of a `oneOf`. One wrong value in a
step therefore also produced `must have required property 'uses'` (the `uses:`
branch), `expect must be string/array` and two `must match exactly one schema`
lines (#118). `pruneOneOfErrors` (`src/validation/schema-validator.ts`) picks
the branch the DATA takes (`applicableBranches`: branch `type` vs the value's
JSON type; a branch whose `required` keys are all absent while another's are
present is ruled out) and drops the other branches' errors. A `oneOf` error
survives only when nothing more specific is left under it. Errors inside a
`$ref` branch carry the referenced path (`#/definitions/x/...`), and another
branch can reach the same definition deeper (expect list items), so a `$ref`
match only drops errors at the oneOf's OWN instance path (`fromBranch`).
`SchemaValidationError.message` = `schemaFailureMessage(errors)` (headline +
`formatValidationError` lines, capped at 10), and the parser forwards that
message, so `generate`/`run`/`resume` print the field too; `validate` prints the
headline once plus every line. Tests: `tests/schemas/schema-errors.test.ts`.

## `evidence` is strict; `types` is a hint

`evidence` and each `results` item are `additionalProperties: false`: a
misspelled `require:` / `type:` used to validate, the parser dropped it and
the run's evidence gate silently never applied. `EvidenceType` adds `link`
(URL in `content`, rendered as a link by ALL four manual paths via
`evidenceLinkUrl`) and `text`; the enum lives in the operation schema (twice)
AND `run-manifest.schema.json`. What the schema cannot see is linted by
`lintEvidenceResults` (`src/lib/evidence-lint.ts`, warnings from `validate`):
a `results` key that is no environment, a missing `file`, a non-URL `link`,
an image type with inline `content`.

## `expect.lines_match` templates are checked on every parse

`parseOperation` collects `operationLineTemplateErrors` (`src/lib/line-templates.ts`,
via `walkOperationSteps`: steps, sub-steps, `variants.<env>`, step rollbacks,
`rollback.steps`) AFTER `uses:`/foreach/rollback expansion and throws them as
`OperationParseError`s, so `validate`, `lint`, `generate` and `run` all stop on
an unknown placeholder. The schema only says "array of strings": the catalog
is code (`LINE_PLACEHOLDERS`), fixed, no team extensions, no wildcard.
`run`/`generate` print each collected error under the headline via
`describeParseError`; `lint` names the first one in its `fatal` line.
