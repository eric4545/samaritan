---
paths:
  - "src/lib/lint/**"
  - "src/lib/lint/**/*.ts"
  - "src/cli/commands/lint.ts"
  - "tests/lib/lint-*.test.ts"
---

# Procedure lint (`samaritan lint`)

## Layout

| Piece | File | Holds |
|---|---|---|
| Lexer | `shell-lexer.ts` | Shell text → simple commands. No expansion, ever (determinism). Marks `background` (ended by `&`), `loop` (in a `while`/`until`/`for`/`select` condition or body; a `$( … )` there inherits it from its word; a `for` list and what follows `done` do not) and `assignedTo` (commands inside a `NAME=$( … )` that is the whole value, also after `export`/`local`/`declare`/`readonly`/`typeset`). |
| Command model | `command-model.ts` | argv → executable / options / operands / assignments / redirects, using a `SpecLookup`. Patterns (`banned:`/`required:`). |
| Tool profiles | `tools/*.ts`, `tools/registry.ts` | Everything lint knows about a program, as data: option spec, verbs that mutate / back up / delete data / read / print a secret / hide their input, resource options, how an invocation names its resource (`resources`, `scopeOptions`, `kindAliases`), output format. |
| Resource keys | `resource-key.ts` | `resourceKeyOf(cmd, profile)` → `{kind, names, whole, scope}` from a profile's `resources`; `compareKeys` → `same` / `different` / `unknown` (variable on one side, scope on one side, kind `*`). Generic: never names a tool. |
| Rules | `command-lint.ts` (family A), `step-dataflow.ts` (B), `expect-consistency.ts` (C), `instruction-lint.ts` (step prose: `instruction/vague-decision`, `style/terminology`; phrase lists and the glossary are data), `existing-rules.ts` (validate checks) | One rule = id + tier + default severity + `check`. |
| Registry, presets | `rules.ts` | The canonical list of rule ids; `samaritan:recommended|strict|all`. |
| Engine | `engine.ts` | Builds step infos (variants included), runs rules, locates (`source-index.ts`), suppresses, sorts. Wraps a crashing rule in `LintRuleError`. `info.resolved()` (lazy, cached) gives the step's command per environment it runs in, `${VAR}` filled by the run loop's `substituteVariables` (common vars, the env's vars, then owner / ancestors / step `variables`); run-time values stay literal. `text` / `commands` stay raw: rules about `${…}` syntax read those. |
| Config | `config.ts` | `lint:` section, `extends`, `tools`, `overrides`, ajv-validated. `rules` entries are ESLint-style (`id: severity` or `[severity, ...options]`, `warn`/`0`/`1`/`2` accepted); options → `LintConfig.ruleOptions`. `overrides` stay data on `LintConfig.overrides` (each with its `extends` flattened to `layers`); `configFor(config, file, env)` folds the matching ones with the same `merge`. |

## Per-environment config (`overrides`)

ESLint `.eslintrc` `overrides`, copied: `files` / `excluded_files` (globs
relative to the declaring config) plus our `environments` /
`excluded_environments` (globs over env names, `globMatches`). Do not invent
other merge rules: options replace, severity-only keeps options, later wins.
`overrides` is structure, not a rule setting, so it is the one new top-level
key; an environment is a config-level selector (like `files`), not an entry
key like `loop:`.

The engine (`envGroups`) groups environments by `policyKey(configFor(…))`
and runs the rules once per group. One group over every environment (no env
overrides, no `env` option) is the old single pass, byte for byte: keep it
that way. In a split run a command rule sees only steps that `runsIn` a
group env, an operation rule gets `ctx.environments` = the group's envs,
and each hit's envs = the group's ∩ where its step runs (∩ `hit.env`). Hits
collapse on rule + severity + message + location; the tag is omitted when
the union is every checked env. A rule that checks `info.resolved()` sets
`hit.env`.

`env/foreign-reference` (`env-lint.ts`) searches the RAW command with
`${…}` blanked out (`literalText`), not `info.resolved()`: a leaked value
must be typed, and a resolved text contains the env's own values, which can
hold another env's value (false positive). It uses `resolved()` only for the
envs a step's command runs in (variants replace the base).

`ctx.environments` is only the group's environments: a check for "is this
name declared" reads `ctx.operation.environments` (`flow/when-undeclared`
once reported `production` as undeclared under `lint --env staging`). A hit on
a `uses:` entry has no step: set `hit.source` from `getUsesImports`.

## Rules never name a tool's verbs or options

Ask `ctx.tools` (a `ToolRegistry`: built-in profiles + the team's
`lint.tools`): `isMutating`, `isBackup` (via `classify.ts`), `isDataDeletion`,
`resourceIds`, `outputFormat`, `verbDepth`, `specOf`, and for pairing two
commands about one resource `isRead`, `needsReadBack`, `resourceKey`,
`sameTool`, `isSecretRead`, `hidesInput`, `showsContent`, `isInert`, `outcomeOf`,
`knownOptionsOf`, `pairsOpenedBy` / `closes`
(set-up / undo pairs; a matching `keep` pair returns none), `settingsOf`
(values a restore puts back). `sameTool` = some declared profile lists
both programs (compared by profile id, so a profile that adds to `cat`
does not split it from `ls`); `showsContent` is already false when
`hidesInput` matches (`grep -q`, `grep -l`). Defaults that depend on the
declaring profile (`pairs[].closeBinaries`, `outcomes[].family`) are
filled in by `withDefaults` before profiles merge; `resourceKey` is
memoized per command. `resourceIds` (loose, used by the
ordering heuristics) and `resourceKey` (kind + names + scope, used by
`flow/read-back`) are separate on purpose: changing `resourceIds` moves the
output of existing rules. To teach lint a tool,
add or extend a profile in `tools/` (and list it in `tools/index.ts`), never a
`switch` in a rule. `classify.ts` holds only generic helpers. Parse commands
with `ctx.tools.specOf` (`parseCommands`, `normalizeCommand`,
`compilePattern`) so a team's option specs apply to patterns too. A rule about
one tool's behaviour (`tmux/kill-commands`, `aws/no-pager`) is still a rule;
its tables live in that tool's module (`tools/tmux.ts`, `tools/aws.ts`).

Team profiles are data only (`lint.tools`, shareable through `extends`).
There is no JavaScript plugin loading: a config file in a cloned repository
must never run code, and the checker stays a small deterministic kernel.

## Rule options (ESLint style)

A rule that takes options declares `options: { schema, description, check? }`
(`RuleOptionsSpec`, like ESLint's `meta.schema`): `schema` is a JSON Schema
for the options ARRAY (everything after the severity), `description` is the
Markdown the generated reference prints (`formatRuleOptions`), `check` catches
what a schema cannot (a pattern that must parse). The registry exposes them
as `LINT_REGISTRY.options`; `config.ts` validates at load time (bad options
→ `LintConfigError`, exit 2; options for a rule without a spec → "takes no
options"). The engine hands each rule its own `ctx.options` (`[]` when
unset); a rule reads `ctx.options[0]` and applies its own defaults. Merge: a
later layer's severity-only entry keeps earlier options, an array replaces
them. **New per-rule settings go in options, never as a new top-level
`lint:` key** (the old flat keys — `known_binaries`, `aws_create_allowlist`,
`glossary`, … — stay for compatibility). Option keys are snake_case like the
rest of the file. Tool knowledge stays in profiles (`lint.tools`), policy in
options: `shell/secret-printed` gets the programs that print files from
`shows_content` and the secret path globs from its options.

Entries that pick commands (`banned`, `step/restricted`) take `loop:
inside|outside` (schema `LOOP_SELECTOR` in `config.ts`, `loopMatches` in `command-model.ts`). Context
selectors go on the entry, never as a tool special case in a rule (a loop's
`sleep` is not exempt unless the team says `loop: outside`).

`step/restricted` is the data-only way for a team to write its own rule
(ESLint `no-restricted-syntax`): entries `{command, class, in, unless,
message}`; `class` asks the registry (`isRead`, `isMutating`, …), `unless`
reads step fields (a variant's base step's count; a rollback entry satisfies
`rollback`). Extend `RESTRICTED_CLASSES` / `RESTRICTED_UNLESS` rather than
adding a JS hook.

## Review-feedback rules

- `flow/duplicate-command`: per env, over `sequencesIn(ctx, env, true)`
  (command-less steps kept; a step with only `sub_steps` is transparent,
  any other command-less step resets). Identity = parsed command with the
  step's own variables substituted, options sorted, + the step's `expect`
  for its output command. Only `isRead`/`isMutating` commands are reported;
  every non-read resets what was seen. Derivations (`repeatedDerivations`):
  commands with `assignedTo` NAME, some `isRead`, the rest `isInert`
  (profile `inert`: `echo`, `jq`, …), same `sessionOf` and innermost
  `usesScope`; a command between that is not read/inert/`NAME=…` resets,
  unless `isMutating`, `sameTool` and the same key kind with `compareKeys`
  `different` (kinds are related: never trust a different kind). Message
  suggests `needs: [<id or name>]` (`canNeed`: forward, the earlier step
  sits on the later one's level or an enclosing one and does not contain it,
  as the `nested` `DepScope` resolves; rollback, sibling entries; never a name
  a nearer step hides, `isShadowed`), or "remove the
  copy" when already needed.
- `flow/read-without-verify`: no mutating command in the step, a top-level
  `isRead`, no `expect`/`confirm`/`capture`/required evidence (base step's
  count), not `type: approval`, last command not redirected. Disjoint from
  `flow/mutate-without-verify` by construction.
- `expect/verb-token`: profile `outcomes` (`registry.outcomeOf` → tokens +
  the family's other tokens). Candidate change = nearest earlier (or own)
  command with an outcome, of the same tool as some command of the expect
  step, keys not `different`. Positive fields only; tokens matched as whole
  words without building a RegExp from config text.
- `vars/shell-assigned` (`existing-rules.ts`): names from
  `shellAssignedNames` (standalone `NAME=…` with no program, and
  `NAME=…` operands of `export`/`declare`/`typeset`/`local`/`readonly`;
  `NAME=${NAME}` skipped) anywhere in `ctx.all`, against `${NAME}` in
  command / instruction / expect. `vars/undefined` skips those names: one
  finding, the right advice (`$NAME`).
- `shell/interactive-prompt`: registry `holdsPrompt` (profile `prompts`,
  built in `read -p|-s` in `tools/shell.ts` `READ`), plus the `-c` script of
  a `shells` profile command parsed with `parseCommands`. Stdin from a pipe
  (`prefix === '|'`) or a `<`-family redirect passes.
- `expect/common-word`: `lintExpectMatches(op, { commonWords })`, kind
  `common-word`, checked after `self-match` and `bare-number` (one finding
  per value). Validate's own call passes no words, so it never reports it.
- `flow/mutate-without-verify` option `confirm: any | with-result`: the
  step list (which step is "next") is the same in both modes.
- `cmd/unknown-option`: `registry.knownOptionsOf` (first `knownOptions`
  entry whose verb matches + `globalOptions`); `--no-x` passes for `--x`.
  Lists never change parsing (value-taking options still need
  `value_options`).

## Adding a rule

1. Implement it in the family file; `inValidate: 'warning'` if `validate`
   should print it, `'already'` if validate reports it another way.
2. Add a firing sample to `tests/lib/lint-conformance.test.ts` (coverage is
   enforced) and must-not-fire cases to `tests/lib/lint-rules-negative.test.ts`.
3. Default `off` means it is in the locked opt-in list in the conformance test.
4. Settings for the rule are `options` (above), not a new `lint:` key.
5. `docs/reference/lint-rules.md` is generated; update `docs/linting.md` prose
   and the skill's `reference/cli.md` when behaviour users see changes.

Refactors must keep `samaritan lint --format json` identical over
`examples/` and `tests/fixtures/operations/` with `extends: [samaritan:all]`
(compare before/after; the tool-profile refactor was checked this way).

## A step's session: `sessionOf(info)`

Rules read the session a step runs in with `sessionOf(info)`
(`rule-types.ts`): `info.step.session ?? info.inheritedSession`. The engine
sets `inheritedSession` while walking (a sub-step: nearest ancestor's
`session:`; a variant: its base step's; a step-level rollback entry: its
owner's, then its nearest rollback ancestor's) — the same rule as the run
loop and manuals (`withInheritedSessions`). Never read `info.step.session`
for routing. `compat/inherited-session` (opt-in) reports every step with a
command that uses an inherited session: the migration list.
`flow/session-undeclared` stays on the explicit field (`fieldIn`): an
inherited name was already checked on the ancestor.

## Top-level keys (`schema/unknown-key`)

Known = the schema's `properties` + `PARSER_ONLY_TOP_LEVEL_KEYS`
(`src/validation/schema-validator.ts`: keys the parser reads that the schema
never listed, e.g. `id`, `tags`). A test greps `rawOperation.<key>` in the
parser, so a new key read there must be added to the schema or that list.
`x-…` keys are allowed (anchor holders). A path hit can name a key with
`field` (`path: []`, `field: key`), so `line:col` points at the key itself.

## `flow/read-back`: what counts

A command with `needsReadBack` and a resource key (`whole`, or at least one
name) must be followed, later in its own step or in the next step WITH a
command, by an `isRead` command whose key is not `different`
(`compareKeys`); a read with no key counts only when it is the same program
(`sameTool`). Checked once per environment over `commandStepsIn(ctx, env)`
(forward steps that run in `env`, with the `variants.<env>` command where one
is set). The message names the environments that miss the read-back
whenever they are not all of the operation's environments. Rollback entries are
checked too, per list (`sequencesIn`: the forward steps, then one list per
rollback `owner`, the plan's `rollback.steps` being `owner: undefined`;
variants applied by `variantsIn` + `effectiveIn`, shared with
`commandStepsIn`): the
read must be in the entry or the next entry of THAT list, never a forward
step or another step's rollback. An `expect` /
`confirm` never counts (product decision: it checks the command's own
output). New tool knowledge goes in the profile (`reads`, `resources`), not in
the rule. A resource entry with `defaultName` names that when the invocation
names nothing (git `log` → `HEAD`), so it is no longer a listing that covers
every name.

## `flow/cleanup`, `flow/hold-release`, `flow/restore-original`

One implementation for the two pair rules (`pairRule(family, …)`): every
forward command that `pairsOpenedBy` (per env, `commandStepsIn`) must be
followed by a command that `closes` it, later in its step, in a later step,
or in ANY rollback entry that runs in that env (`rollbackStepsIn`), with
`sameResource` (no key or no names on either side → counts; else
`compareKeys !== 'different'`). The handler of a `trap '<cmds>' <signal>…`
(`trapParts` in `classify.ts`, shared with `shell/errexit`: not `trap -
…`, not without a signal) anywhere in the opening step or later is parsed
once per check and counts as a close. `keep: true` is resolved in the
registry, so the rules never see a kept open.

`flow/restore-original`: per env, every command with `settingsOf` and a key
with names, forward first then rollback entries. A later one B restores an
earlier forward one A when the keys are `same` and they share a setting, and
B is a rollback entry or A set it to `0`/`false`/`off`/`none`/`disabled`.
A restore whose value holds `$` is fine. Else it needs an earlier read
(`isRead`, before A, key not `different`) that redirected stdout to a file or
whose step requires evidence. A `capture:` alone does NOT count (product
decision: a capture is used by putting back `${NAME}`); the message names it.

