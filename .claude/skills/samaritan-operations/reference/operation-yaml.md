# SAMARITAN Operation YAML Reference

`src/schemas/operation.schema.json` is the source of truth. `examples/*.yaml` are
validated, copy-ready samples. Below is a field map; prefer copying an example
over writing from scratch.

## Top level

```yaml
name: string                 # required
version: string              # e.g. 1.0.0
description: string
environments:                # multi-env matrix
  - name: staging
  - name: production
common_variables: { ... }    # shared vars (priority: common_variables > variables > env_file)
variables: { ... }
steps: [ ... ]               # required
rollback:                    # operation-level rollback plan
  automatic: false
  conditions: [ ... ]
  aggregate_step_rollbacks: false  # opt-in: group step.rollback[] into this plan
  steps: [ ... ]             # each a full step body (shares StepContent base)
```

The top-level `rollback` is a **RollbackPlan object** (`automatic`, `conditions`,
`steps`) — not a bare array. It renders as a **🔄 Rollback Plan** section
in every manual format (Markdown multi-env + single-env, Confluence ADF, and
Confluence wiki). Per-step `rollback:` (under `Step-only structural fields`) is a
separate, bare array of rollback steps.

A rollback step **IS a normal step** — the `rollbackStep` schema is kept at full
field parity with a normal step (enforced by `tests/schemas/rollback-parity.test.ts`),
so anything you can author on a step you can author on a rollback step, at any
depth (`sub_steps`) and in `variants.<env>.rollback`: its
`StepContent` body plus `name`, nested `sub_steps` (a recursive list of rollback
steps, for multi-part rollbacks), **`foreach`/`matrix`**, and **`uses`/`with`**
file composition. A rollback step with `foreach` expands at parse time into one
rollback step per combination, and a rollback entry with `uses:` expands into the
imported file's steps (with `${VAR}`s filled from `with:`) — exactly like a normal
step — in every format and for **both** the operation-level plan
(`operation.rollback.steps[]`) and per-step rollback (`Step.rollback[]`). A step
may carry **multiple** rollback entries (authored siblings, foreach-expanded, or
imported via `uses:`); all of them render (not just the first). Nested sub-steps
render recursively — operation-level as **Rollback Step N**, **N.M**, …;
step-level inline under the step's **🔄 Rollback** section. The rollback step
schema is strict (`additionalProperties: false`), so a typo'd key fails validation
rather than being silently dropped. The ONLY excluded field is `rollback` itself
(no rollback-of-a-rollback; nest via `sub_steps`). Examples:
`examples/rollback-with-substeps.yaml`, `examples/rollback-with-foreach.yaml`,
`examples/rollback-with-uses.yaml`.

Set `rollback.aggregate_step_rollbacks: true` to **group** every step's own
`rollback` into the global plan: after the explicit `steps:`, each step's
rollback is appended in **reverse step order**, labelled `↩ Rollback for "<step>"`.
One step's own entries keep their **authored order** (restore, then verify) —
only the steps are reversed.
This drives both the rendered Rollback Plan ("see all rollbacks at once") and the
interactive `[g]` global-rollback jump (which uses only **completed** steps).
Opt-in (default false). Example: `examples/global-rollback-aggregated.yaml`.

With this flag on, the generated manuals also **centralize** per-step rollbacks:
each step's inline rollback collapses to a **jump-link** labelled `Rollback for
"<step>"` into its folded entry in the Rollback Plan, and the duplicate **Rollback
Procedures** section is dropped — so the rollback content lives in one place and
the step flow stays readable. In Markdown the target is a renderer-safe **heading
slug** (`### Rollback for "<step>"`) so the link jumps in sanitized previews
(GitHub); Confluence wiki uses a `{anchor}` macro and ADF an anchor-macro node.
Each step gets its own target: when two names slug the same (`Deploy app` /
`Deploy-App`), the later heading and link read `Rollback for "Deploy-App" (2)`.
Applies to all formats. With the flag off, rendering is unchanged.

## Step content fields (shared by steps AND rollback steps — `StepContent`)

`command`, `script`, `instruction`, `timeout`, `description`, `evidence`,
`options`, `session`, `pic`, `reviewer`, `expect`.

> Rule: never author execution/content fields outside this set on a step;
> they live on `StepContent` so steps and rollback steps both get them.

`timeout` (seconds) and `session` (tmux pane name) both render in all four
manual formats — for steps, sub-steps, and rollback steps — as `⏱ Timeout: Ns`
and `🖥 Session: <name>`.

A sub-step without `session:` inherits the session of its nearest ancestor that
sets one (its own `session:` wins) — in the run loop, every manual and lint
(`src/lib/session-inheritance.ts`, lint `StepInfo.inheritedSession`). Declare
it once on the parent. To send one sub-step elsewhere, give it a `session:`
naming a declared entry (`local: {}`); `variants.<env>` cannot set `session`.
A step's `rollback` entries (and `variants.<env>.rollback`) inherit the step's
session, their sub-steps the rollback parent's; in the operation-level
`rollback.steps` only sub-steps inherit. Opt-in lint
`compat/inherited-session` lists every step this moves. Example:
`examples/substep-sessions.yaml`.

## Step-only structural fields

`name`, `type`, `id`, `phase` (`preflight`/`flight`/`postflight`), `if`,
`foreach`, `sub_steps`, `when`, `groups`, `variants`, `approval`, `needs`,
`template`/`with`, `variables`, `capture`, `retry` (deprecated: does
nothing, use `expect.retry`), `rollback`,
`section_heading`, `timeline`, `ticket`, `estimated_duration`, `env`.

### `when:` and step numbers

A step keeps its authored number in every manual and in the run. A manual
for an environment `when:` leaves out shows that step as one line
(`## Step 1: <name> (not in staging)` / `⏭ Step 1: <name>` row with `—`
cells), never its command, checks or rollback. A `when:` naming an
undeclared environment is `flow/when-undeclared` (lint error, validate
warning). A sub-step runs only where every step around it runs.

`when:` on a `uses:` entry (steps, `sub_steps`, rollback entries) scopes the
whole import. It is intersected with each imported step's own `when:`; a step
sharing no environment is not added (no number; warning
`flow/uses-leaves-out`). An undeclared name there is an ERROR in the operation
file (a warning in a shared file), as is an empty or malformed list; a loop
variable is allowed. Only `with`, `when` and `groups` act on a
`uses:` entry (`name` / `description` are labels): `if`, `needs`, `pic`, … there
do nothing (`compat/unused-field`). Example:
`examples/uses-per-environment.yaml`.

### Short forms (each parses to exactly its long form)

- A step that is only a command: `- kubectl get pods -n web` = `{ name:
  <command's first line>, type: manual, command: <command> }`. Also in
  `sub_steps:` and in `uses:` files. Give it a `name:` once another step
  `needs` it or the name should say why.
- `type` may be left out: it defaults to `manual` (a `uses:` entry stays a
  `uses:` entry; `uses` + `type` is still rejected).
- `when: production` = `when: [production]` (steps, rollback steps, `uses:`
  entries).
- A rollback entry that is only a command (`rollback: [kubectl rollout
  undo …]`, `rollback.steps`, rollback `sub_steps`, or `rollback: <command>`)
  = `{ command: <command> }`.

Accepted but unused (lint `compat/unused-field`, schema `deprecated`):
step `retry`, step `env` (never passed to the command; use `sessions.<name>.env`), `manual_override`, `manual_instructions`, every `approval` key
but `required` and, on a `type: approval` step, `allow_skip` (use `reviewer:` for the approver).

`type: approval` fails closed in a run: `approve` passes, `reject` stops the
run (resumable: `resume` asks again), `s` skips only with
`approval: { allow_skip: true }`, anything else asks again. A rollback entry
with `type: approval` is the same gate. A rollback entry with no `type:` is
`manual` (like a step's short form); rollback entries are walked by the same
step loop as steps, so every field above behaves on them as on a step,
`when:` on nested sub-steps included. Example: `examples/rollback-with-gates.yaml`. `common_variables:` is the
older name of `variables:` (opt-in `compat/common-variables`).

Expanded by `src/operations/shorthand.ts` before parsing, so manuals,
validate, lint (`line:col` still points at the string), run and reports see
the long form. Example: `examples/shorthand-steps.yaml`.

> Rollback steps accept these too (full parity), except nested `rollback`
> (use `sub_steps` for multi-part rollbacks). In particular `foreach`/`matrix`
> AND `uses`/`with` file composition expand on rollback steps at parse time
> just like normal steps.

### `groups` — several near-identical runbooks in one file

A second axis next to `environments`. Declare the groups at the top level and
list on each step the groups it belongs to; a step without `groups:` is in
every group.

```yaml
groups:
  - name: web-server
    variables: { APP: web-server }
  - name: api-gateway
    variables: { APP: api-gateway }
steps:
  - name: Deploy ${APP}            # every group
    type: manual
    command: kubectl apply -f ${APP}.yaml -n ${NAMESPACE}
  - name: Purge the CDN
    type: manual
    groups: [web-server]           # this group only
    command: curl -X POST https://cdn.example.com/purge/${APP}
  - uses: ./common/cache-probe.yaml
    groups: [api-gateway]          # file is only loaded for this group
```

- Selected with `--group <name>`; the parser then drops the other groups'
  steps and adds the group's variables (parse-time projection, so every
  manual format and the run loop see an ordinary operation).
- Accepted on steps, sub-steps, `uses:` entries and rollback steps.
- Variable precedence: `common_variables` < group `variables` < environment
  `variables` < `step.variables`.
- In a run, a parent with a `command`, `script`, `expect`, `confirm`,
  `type: approval` or required `evidence` is a step (done first, its
  sub-steps follow); any other parent is a heading the run passes by itself.
- A sub-step sees its parent's (and each ancestor's) `variables:`; its own
  add to them or win. A parent's `variants.<env>.variables` reach its
  sub-steps in that env. A rollback entry's own `variables:` sit on top of
  its owning step's; its sub-steps see both; an aggregated (folded) entry
  keeps its step's. Same scope in validate, lint, every manual format and
  the run. Example: `examples/top-level-variables.yaml`.
- A value may reference another variable in ANY layer (common, group, env,
  `step.variables`, `with:` incl. with → with, a reusable file's own
  `common_variables`, `foreach` values), e.g.
  `CACHE_HOST: cache.${NAMESPACE}.example.com`. Chains resolve fully,
  independent of declaration order, identically in every manual format and
  the run (`resolveVariableChains`); unknown names (`${HOME}`) and cycles stay
  literal. `validate` warns `Variable 'X' references '${Y}', which is not
  defined…` for a chain ending at an undefined name. Multi-env manuals keep
  env-specific placeholders in the shared name cell (by design).
- An undeclared name in a step's `groups:` is a parse error.
- Not supported: per-group `variants`, per-group environment lists.
- Example: `examples/deployment-with-groups.yaml`.

### `needs` — step dependencies (GitHub-Actions style)

`needs: [<id-or-name>, …]` references earlier steps by `id` or `name` (a
foreach step is matched by its original authored name → all expanded instances).
Forward flow: every step, sub-steps too. A name resolves like a nested scope:
siblings first, then each enclosing level up to the top-level steps (first
level with a match wins); a top-level step cannot name a sub-step, and a step
needing the step that contains it is a self-ref error. Needing a step with
sub-steps means needing all of them (not those for another environment or
left out by their own condition).
A step from a `uses:` file resolves inside its own copy of the file first, then
in the importing operation. Rollback entries `needs` entries of the SAME list
(a step's `rollback:`, `rollback.steps:`, an entry's `sub_steps:`), never a
forward step: import a shared derivation into the rollback with `uses:`.
`validate` errors: unknown ref, self-ref, forward-ref (a LATER step), cycle,
a dependency `when:` leaves out of an env the dependent runs in
(`[staging] Step 2 …`), a rollback entry needing a forward step; ambiguous ref
→ warning (lint: `deps/*`). Run: an unmet need is walked first (asked once:
`Enter=run … first, then come back`, `y` starts without it), then the run comes
back; a completed need is never re-run (run-once, safe for recorded values).
This replaces copy-pasted derivations: one step sets `ACTIVE_COLOR=$(…)`,
every step using `${ACTIVE_COLOR:?}` `needs` it. Also drives `[r]` nearest
upstream rollback and reverse-topological global-rollback order.
Examples: `examples/needs-prerequisite.yaml`,
`examples/deployment-with-needs.yaml`.

## command vs script

```yaml
- name: Inline
  command: kubectl get pods            # short, typed into a terminal

- name: External
  script: ./scripts/deploy.sh          # file content embedded as bash block
```
Mutually exclusive — a step cannot have both.

## Evidence

```yaml
evidence:
  required: true                              # run blocks ↵ until ANY item is recorded
  types: [screenshot, link, command_output]   # hint shown to the operator, not a filter
  results:                                    # hand-written, embedded into the manual, keyed by env
    staging:
      - type: command_output
        file: ./evidence/staging-deploy.log   # file content read + embedded
        description: Deploy output
      - type: link                            # URL in `content` → rendered as a link
        content: https://ci.example.com/job/web-server-deploy/42/console
    production:
      - type: command_output
        content: |                            # OR inline content (not both — oneOf)
          deployment.apps/web created
```

Types: `screenshot`, `photo`, `video`, `file`, `command_output`, `log`, `text`,
`link`. `evidence` and each result are strict (`additionalProperties: false`): a
misspelled `require:` / `type:` is a schema error. `validate` warns when a
`results` key is not an environment of the operation (never rendered), a `file`
is missing, a `link` holds no URL, or an image type has inline `content`.

When `results` are absent for an environment, every manual format (Markdown, single-env
Markdown, Confluence markup, ADF) renders a `# Paste command output here` code block for
`command_output` evidence. Other evidence types show only the metadata, with no placeholder.

`evidence.required: true` is **enforced live** in `samaritan run`: a step can't be
completed (or, for `type: approval`, approved) until at least one evidence item is
recorded via `[e]` (a file, a URL or typed text all count), or the operator `[s]`
skips it. See "Evidence-required gate" in `reference/cli.md`. A run never writes
`results`; what the operator records goes to the run's `report.md` (files to
`evidence/` beside it).

## Run settings (`run:`)

```yaml
run:
  advance_on_pass: true   # default false
  capture_output: true    # default false
```

`advance_on_pass`: in a sidecar/manual run a passing `expect` verify completes
the step without `↵` (evidence and `confirm:` gates still ask; no `expect` or
a failed verify still waits). `capture_output`: a step completed without a
verify records its command's output (`events.jsonl`, `report.md`), so
`run --mock --from-run` can judge an `expect` added later; output can hold
secrets. `auto_send` / `auto_exec` are older settings for
the non-sidecar tmux mode.

## Confirm gate (`confirm`)

A check made outside the pane (dashboard, browser, another operator):

```yaml
confirm:
  prompt: Error rate below 1% on the ${APP} dashboard?
  result: required        # optional (default) | required
# short form: confirm: "Release note posted?"
```

On `StepContent`, so it works on steps, rollback steps and `variants.<env>`.
Every manual format prints `Confirm: <prompt> (record the result | result
optional)`; `run` asks it before `↵` completes the step (see "Confirm gate" in
`reference/cli.md`). Example: `examples/confirm-out-of-band.yaml`.

## Step conditions (`if`, `ask_if`)

```yaml
- name: Warm the premium tier
  if: "${TIER} == 'premium'"          # machine check, fail closed
  command: kubectl rollout restart deployment/web-cache-warmer
- name: Post a status update
  ask_if: The incident channel asked for an update   # asked first, Enter = skip
  instruction: Post the cache status.
```

`if:` grammar (`src/lib/condition.ts`, no shell): `success()` / `failure()`
(the step just before completed / failed; the first step counts as success),
`always()`, `steps.<id>.status == 'completed'|'failed'|'skipped'|'pending'`,
`${VAR}` / `env.VAR` compared with `==` / `!=` as text, `&&` `||` `!( )` `( )`,
optionally wrapped in `${{ }}`. A bare value, `=`, an unknown function or a
misspelled status is a syntax error with `line:col`. `validate` errors on
unknown / later `steps.<id>`; an undefined variable is a warning there and an
error when `run`/`resume`/`--mock` starts (`--var` counts).

`if` is a `Step` field (rollback steps inherit it); `ask_if` is on
`StepContent`. Neither is in `variants.<env>`. In a rollback, `success()`
reads the entry before it in the same rollback and `steps.<id>` finds an
earlier entry first; a condition on a rollback entry with `sub_steps` is an
error. A false condition on a section skips its sub-steps. Manuals: `🔀
Condition: …` and `❓ Ask first: … — skip the step if not` (Confluence `(?)`)
on steps, sub-steps and rollback entries. Lint `flow/destructive-without-gate`
(opt-in) flags a data deletion with no `if`/`ask_if`/`confirm`. Example:
`examples/conditional-recovery.yaml`.

## Verification (`expect`)

```yaml
expect:
  contains: "Running"
  not_contains: "Error"
  any_line_contains: "ready"
  no_line_contains: "Error"
  matches: "^pod/web-[0-9]+"               # whole-output regex
  all_lines_match: "Running|Ready"         # every non-empty line matches regex
  any_line_matches: "^pod/web-[0-9]+"      # ≥1 line matches regex (sibling of any_line_contains)
  no_line_matches: "Error|FATAL"           # no line matches regex (sibling of no_line_contains)
  lines_match:                              # each template = one whole line (trimmed)
    - 'restore id: ${CLUSTER}-restore-<timestamp>'
    - 'security groups: <aws-sg-id-list>'
  retry:                                    # retryable assertion (automatic verify path)
    max: 5
    interval: 5s                            # 5s / 500ms / 2m / bare ms
    while: "Pending"                        # only retry transient-matching failures
```

The `retry` policy is also rendered in generated manuals (all formats) as an
extra Expected criterion, e.g. `retry up to 5× every 5s while "Pending"`.

`lines_match` templates are plain text plus placeholders from a FIXED
catalog (`<word>`, `<identifier>`, `<number>`, `<timestamp>` 12-14 digits,
`<date>`, `<time>`, `<epoch-seconds|millis>`, `<uuid>`, `<ipv4>`, `<cidr>`,
`<port>`, `<path>`, `<hostname>`, `<aws-account-id|region|arn|sg-id|sg-id-list|instance-id|ami-id|vpc-id|subnet-id|volume-id|hosted-zone-id>`;
`src/lib/line-templates.ts`). Each compiles to one anchored pattern (so the
echoed command never matches); whitespace runs match spaces/tabs; the manual
prints the template, a failed `[v]`/report adds the pattern. An unknown
placeholder or stray `<` is a PARSE error (validate/lint/generate/run all
stop); literal `<` = `\<`. No wildcard placeholder by design. Prefer it to a
regex when the manual reader must see what is checked.

Regex fields (`matches`, `all_lines_match`, `any_line_matches`, `no_line_matches`)
use Node's default `new RegExp(pattern)` — case-sensitive, unanchored partial
match (anchor with `^...$` for full-line). `samaritan validate` regex-lints
these: uncompilable patterns are errors, ReDoS-prone ones are warnings
(errors under `--strict`).

Only `${VAR}` operation variables resolve in `expect` — a bare `$USER` is
compared as the literal text `$USER` (validate warns `expect-lint:`). validate
also warns `expect-lint:` when a `contains`/`any_line_contains` value appears in
the step's own command, also once `${VAR}` is resolved per environment (it can
match the echoed command line), or is a bare short
number (`'2'` also matches `12` — use `matches: '\b2\b'`). In a
sidecar capture the trailing shell prompt is stripped before checks, so
`line_count`/`all_lines_match`/`equals` see only the command's output.

## Templates (DRY reuse)

```yaml
steps:
  - template: ./templates/health-checks.yaml
    with:
      ENDPOINT: https://api.example.com
      TIMEOUT: 60          # type-preserving: stays a number
```
All plain `${VAR}` in the template must be supplied in `with:` or the parser
errors. Shell parameter expansions (`${X:?}`, `${X:-default}`, `${X##*/}` —
any name that isn't a plain identifier) are NOT template variables: never
required in `with:`, always passed through to the shell untouched. See
`examples/uses-with-shell-guards.yaml`.

## Environment reuse (DRY)

Pick the smallest mechanism that fits:

```yaml
environments:
  - uses: ./environments/shared-app-envs.yaml  # import ALL envs from a shared file
  - name: production                           # optional: override one by name
    variables: { DB_HOST: prod-db-replica }    # merged over the imported production
```

- **`common_variables:`** — values shared across *all* envs in one file.
- **`uses:`** (entry under `environments:`) — import a *whole* env set across files;
  expands inline in array order; later same-name entry merges its `variables`; booleans
  (e.g. `approval_required`) preserved unless re-stated. Accepts a plain
  `{ environments: [...] }` file or a `kind: EnvironmentManifest` file.
- **`from:`** (per-env) — inherit one named env from a manifest, with overrides.
- **YAML anchors** (`<<: *base`) — same-file env-to-env reuse, no SAMARITAN syntax.

Precedence (low → high): `common_variables` → imported/manifest env vars → inline override
vars → `step.variables`. Examples: `examples/reuse-envs-a.yaml`,
`examples/reuse-envs-b.yaml`, `examples/deployment-with-env-ref.yaml`.

## foreach / matrix

```yaml
- name: Notify ${TEAM}
  foreach:
    values: [team-a, team-b]   # or matrix: with include/exclude
  command: echo "ping ${item}"
```
`${VAR}` inside `foreach` resolves at parse time against
`common_variables` + `variables`; env-specific vars resolve later via
`--resolve-vars`. The loop value itself is a parse-time constant, so it is
baked into the expanded step's **content** (command/script/instruction/expect/
sub_steps) as well as its title — the manual shows the resolved value even
without `--resolve-vars`. Only env-specific `${VAR}`s stay deferred. See
`examples/foreach-variable-values.yaml`.

## Phase grouping is block-aware

Generators group by effective phase via `groupByPhase`. Steps expanded from one
`uses:`/template block stay contiguous (shared `usesGroup`) rather than being
hoisted by raw `phase`. See `examples/scoped-preflight.yaml`.
Only top-level steps have a phase (default `flight`). A sub-step runs in its
top-level step's phase, and `validate` warns when a sub-step sets `phase`.

## Sessions (execution engine)

Top-level `sessions:` is a **map** of session name → config naming the tmux panes
steps run in. `host:` present ⇒ Samaritan auto-runs `ssh user@host`; empty `{}` ⇒
local pane.

```yaml
common_variables: { ticket: JIRA-1234 }
sessions:
  "${ticket}": { host: prod-bastion.example.com, user: deploy }  # → "JIRA-1234"
  "${ticket}-local": {}                                          # → "JIRA-1234-local" (local)
```

`${VAR}` in session names/keys AND in a step's `session:` reference is resolved
against **common variables** at parse time (same scope as `foreach`; unmatched
`${VAR}` stay literal), so a session can be derived from e.g. a ticket id. Quote
keys that start with `${`. Remote-vs-local is **config-driven, not name-driven**.
Example: `examples/sessions-with-vars.yaml`.

`run.tmux_session` names the tmux session holding the windows (one per
`sessions:` key, named after it). Default `samaritan-${SESSION_ID}`. `${VAR}`
resolves at **run time**, with built-ins `${ENV}` / `${SESSION_ID}` /
`${OPERATION_ID}` (user vars win), e.g. `${TICKET}-${ENV}`. An unresolved var
stops `run`/`resume`; `validate` warns. An existing session with that name is
**reused**: same-named windows are adopted untouched, and it is never killed
unless samaritan created it.
`run.default_session` is the `sessions:` key for steps/sub-steps/operation-level
rollback steps without `session:` (a step's rollback still follows its step).
It is run-time only (manuals unchanged); `validate` errors if it's undeclared.
Example: `examples/tmux-session-name.yaml`.

## Built-in run-time variables

Resolve **late** (run time per step, or generation time with `--resolve-vars`);
never declared; user vars of the same name win (built-ins are lowest-priority
defaults). `validate` warns on shadowing.

- `${RUN_START_DATE}` / `${RUN_START_TIME}` — fixed at run/session start (resume-safe)
- `${CURRENT_DATE}` / `${CURRENT_TIME}` / `${CURRENT_DATETIME}` — per-step fresh
- `${ELAPSED_TIME}` — humanized time since run start (time-to-recover), e.g. `1h 16m`;
  left literal in generated manuals (run-only)

Example: `examples/builtin-variables.yaml`.

## Examples to copy from

- `examples/deployment.yaml` — canonical baseline
- `examples/sessions-with-vars.yaml` — `sessions:` map + `${VAR}` names
- `examples/tmux-session-name.yaml` — `run.tmux_session` + reuse + `run.default_session`
- `examples/deployment-with-scripts.yaml` — `script:` import
- `examples/deployment-with-templates.yaml` — templates
- `examples/multi-env-deployment.yaml` — environment matrix
- `examples/sidecar-deployment.yaml` — interactive `run` (sidecar)
- `examples/expect-retry.yaml` — retryable verification
- `examples/mock-run-expect.yaml` — `run --mock`
- `examples/replay-recorded-run.yaml` — `run --mock --from-run`, `run.capture_output`
