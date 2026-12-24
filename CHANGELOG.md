# Changelog

All notable changes to this project are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Behavior change (next release: minor)

- **`when:` on a `uses:` entry now takes effect.** It was accepted and passed
  `validate`, then ignored: steps imported with `when: [dev, staging]` were in
  the production manual and run. If a runbook has one, check it before you
  upgrade:
  - The listed environments keep the imported steps and rollback entries, the
    others lose them.
  - An imported step whose own `when:` shares no environment with it is not
    added, so later step numbers move up and a `needs:` on it is an error.
    `validate` names each such step (`flow/uses-leaves-out`).
  - A name that is not under `environments:`, an empty list and a malformed
    value are errors in every command, so a typo cannot remove steps silently.

### Fixed

- **`uses:` in the `sub_steps` of a rollback entry is expanded.** It passed
  `validate`, then reached the manual and the run as an empty entry. A missing
  `with:` value there is now an error too.
- **`validate` checks rollback entries like steps**, at every depth of a
  step's `rollback`, `variants.<env>.rollback` and `rollback.steps`: undefined
  variables, broken variable chains, names that shadow a built-in, required
  evidence without types, and `--strict` hard-coded environment names. Expect
  new warnings where a rollback command uses an undefined variable; they do
  not change the exit code.
- **Manuals show the gates and notes of a rollback entry**, in every format: a
  `type: approval` is marked, and `description`, `needs`, `ticket`, `timeline`
  and required evidence are shown. An entry that is only an approval, a
  `confirm:` or required evidence was missing from the manual of a step's
  rollback, though the run stops there. With
  `aggregate_step_rollbacks`, `[g]` now stops at it too. `--minimal` also keeps an entry's `if:`.
- **`validate` warns about `needs` and `expect` in `variants.<env>.rollback`**,
  which it did not look at, and no longer calls an approval-only entry empty.
- **`generate docs` lists the sub-steps of a step's rollback**, and each
  entry's description, timeout, evidence and confirmation. A grouping entry
  printed only "See rollback instructions".

### Added

- **`when:` on a `uses:` entry** scopes the whole import (see "Behavior
  change" above), on steps, sub-steps and rollback entries. It is intersected
  with each imported step's own `when:`: an import narrows, never widens.
  Example: `examples/uses-per-environment.yaml`.
  - New lint rule `flow/uses-leaves-out` (a `validate` warning) names each step
    an import leaves out.
  - `compat/unused-field` warns about keys on a `uses:` entry that do nothing
    (`if`, `needs`, `pic`, a typo such as `wehn`).

- **The sidecar shows how long a command has run.** The `⏳ Running…` line
  counts up in place and says how long the output has been quiet
  (`· 1m 05s · no output for 4s`), `✔  Finished.` says how long it took, and
  a wait of 10 s or more rings the terminal bell (tmux marks the window).
- **Easier to read reports.** The summary names the steps marked done with a
  failed verify or without running their command (`⚠️ Needs a look: …`), and
  a resumed run says how long it was open besides the time from start to end.
  The HTML report links "Steps at a glance" to each step, shows every step as
  a card with its outcome in words and color, lists the steps beside the
  report on a wide screen, and scrolls long output on screen while printing
  it in full.

- **`needs` on sub-steps is enforced.** From a feature request, reproduced
  first: the schema documented `needs` on any step, but on a sub-step the
  field was skipped with one warning. `validate --strict` passed, even for a
  name that matched no step, and the run had no dependency at all. Now a
  sub-step's `needs` resolves like a nested scope (its siblings first, then
  each enclosing level up to the top-level steps; in a `uses:` file, that
  file's copy first), `validate` errors on it like on a top-level one
  (unknown, later step, cycle, `when:`-excluded, and new: the step that
  contains it, as `deps/self-ref`), and the run walks an unmet one first,
  then comes back, through `resume` too. Example:
  `examples/needs-substep.yaml`.
  - The warning and the lint rule `deps/sub-step-needs` are removed. A
    `lint:` config that names that rule now stops with `unknown rule`:
    delete the entry.
  - `flow/duplicate-command` now suggests `needs:` for a sub-step too.

- **`resume` continues a run whose runbook was edited under it.** From a
  feature request, checked against the code first: an edit before the step
  the run stopped on made `resume` refuse, and both ways out lost something
  (the fix in the file, or the session's progress and evidence). `resume`
  now matches the recorded steps to the file by step name, prints
  `Step | Recorded → Now | Disposition` (`kept`, `kept …, ⚠ command
  changed`, `new: runs first, then back`, `pending`, `not in the runbook
  now`) and asks once. `y` continues the same session: new steps added
  before the resume point run first, removed steps keep their record in the
  report under "Runbook changed during the run". The log is never
  rewritten: a `runbook_reconciled` event holds the mapping and every reader
  applies it. Anything but `y` refuses as before. `session_start.steps`
  gains `command_hash`. Example: `examples/resume-edited-runbook.yaml`.

- **Lint: checks that pass for the wrong reason.** From four feature
  requests, each checked against the code with a probe file first.
  Example: `examples/lint/weak-checks/`.
  - `vars/shell-assigned` (on): `${NAME}` where an earlier command sets
    `NAME` in the shell (`SNAP_ID=$(…)`). SAMARITAN fills `${NAME}` before
    the shell sees the command, so the shell's value was never used, on any
    run (the declared placeholder went to the pane instead). The message
    says to write `$NAME`. It replaces `vars/undefined` for such a name.
  - `shell/interactive-prompt` (on): `read -p` / `read -s` (also inside
    `bash -c`) with stdin from the terminal. The sidecar cannot answer it and
    the run does not record what the operator types. Teams list their own
    prompting tools with the new tool-profile key `prompts`.
  - `expect/common-word` (opt-in): a `contains` that is one common status
    word (`active` also matches `inactive`). Options `words` and `allow`.
  - `flow/mutate-without-verify` option `{ confirm: with-result }`: a change
    checked only by a `confirm` without `result: required` is reported.

- **`expect.lines_match`: checks a manual reader can read.** A regex check
  printed as raw regex in the manual (or, for `matches`, mangled: `\d{12}`
  read as `12`), so checks were deleted for readability; a `contains` could
  pass on the echoed command line. Each `lines_match` template is plain text
  with placeholders from a fixed catalog (`<word>`, `<timestamp>`, `<ipv4>`,
  `<hostname>`, `<port>`, `<aws-sg-id-list>`, …) and must match one whole
  output line. The manual prints the template as written; the run compiles it
  to one anchored pattern, so the echoed command cannot satisfy it, and a
  failed check shows the pattern under the template on the `[v]` screen and
  in `report.md`. An unknown placeholder (`<timestmp>`) or a stray `<` stops
  `validate`, `lint`, `generate manual` and `run` when the file is parsed. No
  wildcard placeholder, by design. Example: `examples/expect-lines-match.yaml`.
- **`expect/token-from-command` sees `${VAR}`.** `contains: web-server` with
  `--filters Values=${APP}` (APP=web-server) passed on the echoed filter and
  was not reported, because the check compared the command before
  substitution. It now also compares the command resolved for each
  environment the step runs in, and names them.
- **`run` and `generate` say which field failed to parse.** They printed only
  "Operation validation failed"; they now list each error under it, and
  `lint`'s `cannot parse:` line names the first one.

- **A manual explains the step numbers it skips.** A staging manual whose
  first step is production-only started at "Step 2" with nothing saying why.
  Every manual (`--env` or not; Markdown, HTML, Confluence, ADF) now lists
  every step number in order and shows a step `when:` leaves out as one line:
  `## Step 1: Warm web-server cache (not in staging)` with "Not in staging:
  runs only in production", or a `⏭` row with `—` cells in a table. Its
  command, instructions, checks, evidence, sub-steps and rollback are never
  shown there. Numbers do not change: they stay the ones the run, `--from-step`,
  the pickers and `report.md` use. Example: `examples/when-scoped-steps.yaml`.
- **`flow/when-undeclared`.** A `when:` naming an environment the operation
  does not declare (`prod` for `production`) is a lint error and a `validate`
  warning. A step whose `when:` names only such environments ran nowhere and
  silently vanished from every manual.

- **Step `if:` is evaluated, and `ask_if:` asks a person first.** `if:`
  was accepted by the schema and printed as "Condition" in every manual, but
  never evaluated: a conditional step always ran. It is now a small
  expression language (`success()`, `failure()`, `always()`,
  `steps.<id>.status == 'completed'`, `${VAR} == 'x'`, `env.VAR`, `&&`
  `||` `!`, optionally in `${{ }}`), decided before the step's command is
  shown or offered to `[p]`/`[y]`/`[!]`, on steps and rollback entries. A
  false condition skips the step (a section: its sub-steps too) and records
  the expression and the values it read on `step_skip`. The new `ask_if:`
  asks the operator before the command appears (`Does it hold? [y / N]`,
  Enter skips) and records the question, the answer and who gave it
  (`condition_answered`). `report.md` shows `⏭ skipped (condition)`,
  `❓ attested`, the reason and the answer; a rollback counts only the
  entries that applied. `--mock` evaluates `if:` against the replayed state
  and skips `ask_if:` steps as `human-condition:not-attested`; the
  `--dry-run` plan lists each condition. Manuals show `❓ Ask first: …` next
  to the existing `🔀 Condition: …`, now on rollback entries too. Opt-in
  lint rule `flow/destructive-without-gate` flags a data deletion with no
  `if:`, `ask_if:` or `confirm:`. Example:
  `examples/conditional-recovery.yaml`.
- **`env/foreign-reference` (on, warning, `lint` only).** Reports a step
  whose command (or own `variables`) has a value typed in that only other
  environments declare, such as production's package URL in a step that
  also runs in `dev`, and names the environments it is wrong in. A value
  that arrives through `${VAR}`, a `common_variables` value, one shorter than
  8 characters or one inside a longer word is never reported. Options:
  `ignore_values`, `min_value_length`.
- **`lint --env <name>` and `lint --print-config <file>`.** `--env` lints
  one environment: its config (`lint.overrides`) and only the steps that run
  there. `--print-config` prints the lint config that applies to an
  operation, one YAML document per group of environments that share it, as
  ESLint's `--print-config` does (`--format json` for JSON).
- **Per-environment lint: ESLint-style `lint.overrides`.** Each entry selects
  operation files (`files`, `excluded_files`, as in ESLint) and/or
  environments (`environments`, `excluded_environments`: globs such as
  `'prod*'`) and sets `rules` (and `extends`) for them, merged the ESLint
  way: in order, later wins, a severity-only entry keeps the options, an
  entry with options replaces them. Lint runs once per distinct
  per-environment config; a finding that holds in only some environments
  names them, and the same finding at two severities is two lines. Without
  environment overrides the output is unchanged. Example:
  `examples/lint/env-scoped/` (a ticket's build in `dev`, the shared release
  zip in `staging` and `production`).
- **`matches:` on `step/restricted` entries: lint by the value an
  environment gives.** A regex tested against the command as it runs in each
  environment, `${VAR}` filled from that environment's variables, so
  `--parameters url=${PACKAGE_URL}` is checked against each environment's
  URL. A finding that holds in only some environments names them
  (`[dev]` in text and `validate`, `"environments"` in `--format json`).
  Example: `examples/lint/env-scoped/`.
- **`q` asks before it aborts.** A single `q` at an action bar (and `a` on a
  rollback entry) prints `Abort this run? [y/N]` (`Abort this rollback?`)
  instead of ending the run on one key. `y` aborts as before (saved,
  resumable). `n`, Enter or any other key returns to the bar with nothing
  changed. `[y]`'s wait ends on any key and the next key lands on the bar,
  so a `q` pressed to stop waiting used to abort the run. The typed words
  `abort` / `quit` and `Ctrl+C` are unchanged and act at once.
- **No other stray key acts on a still-running command.** While the
  command `[y]` started is not back at its prompt, `!` / `p` ask `Paste
  anyway? [y/N]` (a stray `!` pasted the next command into a program
  waiting for input and pressed Enter on it), and `↵` / `s` ask `Mark done
  anyway?` / `Skip anyway?`. `[r]` previews the step's rollback and asks
  `Run this step's rollback? [y/N]`, as `[g]` already did. A failed-verify
  override needs a reason: `o` then Enter no longer accepts the failed
  check.

- **Lean 4 proofs of the core algorithms.** `formal/` proves the `needs`
  prerequisite walk (each runs once, only unsatisfied ones, in dependency
  order, exactly what is needed), the cycle check (no false positive or
  negative) and stable sort, the operation-level rollback order (a step that
  `needs` another is undone first), `resume` restoring the return stack,
  `report merge` (status independent of session order), the executor
  counters (progress never passes 100 %), the `[y]` Enter guard and `[p]`
  paste text, the manual step numbers (no two steps share one, and the
  single-env and multi-env numbers never name different steps) and the
  rollback jump-link anchors (pairwise distinct). `tests/formal/vectors.test.ts` checks the TypeScript against
  the proved models; a CI job checks the proofs. See
  `docs/formal-verification.md`.

- **`needs` runs a missing prerequisite first, then comes back.** A step
  whose `needs` have not completed in this run (skipped by `[j]`,
  `--from-step` or `s`) asks once: Enter walks each prerequisite as a normal
  step in the same pane (listed order, its own needs first), then returns to
  the step that needs it; `y` starts without it. A prerequisite that already
  completed is never walked again, so a value it recorded stays the one it
  recorded. One derivation step (`ACTIVE_COLOR=$(…)`) can now serve every
  step that uses the variable, instead of a copy in each. The report notes it
  on both steps. A run stopped during the detour resumes on the prerequisite
  and still comes back (also for `[b]` → re-run only). Works on rollback
  entries within their own list. Example: `examples/needs-prerequisite.yaml`.
- **`needs` in `uses:` files and rollback lists.** A step from a `uses:` file
  resolves a name inside its own copy of the file first, so one file used
  twice keeps its own derivation each time. Rollback entries `needs` entries
  of the same list.
- **`flow/duplicate-command` points repeated derivations at `needs`.** A
  step that sets a variable from a read the earlier step already made
  (`ACTIVE_COLOR=$(kubectl get service web …)`) in the same session, with
  nothing between them that may change what it reads, is reported. The
  message names the step to list in `needs:`, or says to remove the copy
  when the step already needs it. Copies inside two uses of one `uses:`
  file are not compared. The `allow` option is left for checks repeated on
  purpose, such as an identity check at a phase boundary.
- **`inert` in tool profiles.** Verbs that print or test and change nothing
  (`echo`, `printf`, `true`, `export`, `jq` are built in). A team profile can
  add its own (`inert: [version]`). `sleep` is not inert.

- **`loop: outside` / `loop: inside` on bans.** A `lint.banned` entry (and a
  `step/restricted` entry) can apply only to commands outside, or inside, a
  `while` / `until` / `for` loop. `pattern: 'sleep *'` with `loop: outside`
  reports a fixed wait (`sleep 30 && aws … describe-stacks`) and leaves the
  tick of a polling or sampling loop (`while sleep 0.2; do …; done`) alone,
  with no suppression comment per loop. Without `loop:` a ban applies
  everywhere, as before.
- **ESLint-style rule entries in `lint.rules`.** A rule is `id: severity` or
  `id: [severity, ...options]`, and `warn`, `0`, `1` and `2` are accepted as
  in ESLint. Each rule that takes options declares their schema; bad options,
  or options for a rule that takes none, are a config error (exit `2`). A
  later preset or file that sets only a severity keeps the options set
  before it. The rules that take options are listed on the generated lint
  rules page. No new top-level `lint:` keys.
- **Team rules as data (`step/restricted`).** Like ESLint's
  `no-restricted-syntax`: each option entry picks commands by pattern
  and/or by what the tool profiles say they do (`read`, `mutating`, `backup`,
  `deletes-data`, `secret-read`), limits them to forward steps or rollback
  entries, names the step fields that make them fine (`expect`, `confirm`,
  `capture`, `evidence`, `rollback`) and gives the message. No code runs.
- **`flow/duplicate-command`.** A command an earlier step already ran, with
  the same `expect`, when only reads happened in between: usually a
  copy-paste leftover. A change, a `sleep`, an unknown script or a manual
  step in between resets it; each step's own `${VAR}`s (`foreach` items) are
  put in first. Repeats on purpose go in its `allow` option.
- **`flow/read-without-verify` (opt-in).** A step that only reads state and
  has no `expect`, `confirm`, `capture` or required evidence. Steps that
  change state stay with `flow/mutate-without-verify`: one finding per step.
  A warning under `samaritan:strict` and `samaritan:all`.
- **`expect/verb-token`.** An `expect` that waits for the status of another
  kind of change: `CREATE_COMPLETE` after an `update-stack`. Statuses are
  tool-profile data (`outcomes`), built in for CloudFormation stacks, RDS,
  ElastiCache and ECS services; teams add their own in `lint.tools`.
- **`cmd/unknown-option`.** An option an invocation does not take, with the
  closest valid one (`--filter` → `--filters`). Checked only where a tool
  profile gives the complete list (`known_options` + `global_options`):
  built in for a few stable `aws` reads.
- **`shell/secret-printed` covers secret files.** `cat`, `head`, `tail`,
  `less`, `base64`, `xxd` and `grep` (without `-q`/`-c`/`-l`) of a path that
  looks secret (`*credentials*`, `*.key`, `.env`, `id_rsa`, …) is reported;
  the patterns are the rule's options (`paths`, `ignore_paths`,
  `default_paths`). `*.pem` is not a default: public certificates use it.

- **Read back what you changed (`flow/read-back`, opt-in).** A step that
  changes a named resource (`kubectl create deployment web-server`,
  `aws secretsmanager put-secret-value --secret-id x`, `systemctl restart
  nginx`, `sed -i … app.conf`) must be followed, in the same step or the
  next, by a command that reads that same resource back (`kubectl rollout
  status deployment/web-server`, `describe-secret --secret-id x`,
  `systemctl is-active nginx`, `grep … app.conf`). An `expect` on the change
  alone does not count, a read of another kind, name, namespace or region
  does not count, and it is checked per environment. When the text cannot
  tell (a variable on one side, `kubectl apply -f`), it passes. Turn it on
  with `flow/read-back: warning` or `samaritan:all`.
- **Secrets read back without printing them (`shell/secret-printed`,
  opt-in).** `aws secretsmanager get-secret-value`, `aws ssm get-parameter
  --with-decryption` and `kubectl get secret -o yaml|json|jsonpath` print the
  value into the pane, the evidence and `report.md`. Piping into a digest
  (`| sha256sum`), `grep -q` or `wc`, capturing with `$( … )`, or
  redirecting to a file passes.
- **Tool profiles describe resources.** `lint.tools` takes `reads`,
  `resources` (how an invocation names its kind and name), `scope_options`,
  `kind_aliases`, `read_back_exempt`, `secret_reads` and `hides_input`, so a
  team's own CLI is checked like `kubectl`. See `docs/linting.md` and
  `examples/lint/paired-actions/`.
- **Undo what the run set up (`flow/cleanup`, `flow/hold-release`,
  opt-in, errors under `samaritan:all`).** A temporary path
  (`TMP=$(mktemp -d)`), a debug pod without `--rm`, a background
  `port-forward`, a temporary security-group rule, an access key or an
  Alertmanager silence must be removed later in the run or in any rollback;
  a `cordon`/`drain`, `rollout pause`, suspended autoscaling, deregistered
  targets, a stopped/disabled/masked unit, a read-only MySQL or `crontab -r`
  must be released the same way. The two halves must name the same resource
  when both name one; checked per environment. `keep: true` on a team pair
  marks one left in place on purpose.
- **Put back the value that was there (`flow/restore-original`, opt-in).**
  `scale --replicas=0` then `--replicas=3`, or a rollback that sets a
  written image tag, is flagged unless a read of the same resource saved the
  old value to a file or as required evidence first, or the restore puts back
  the captured `${NAME}` (an unused capture is named in the message). Scaling
  3 → 6 is a rollout, not a restore.
- **The lint parser sees background jobs and assigned substitutions.** A
  command ended by `&` and the commands inside `NAME=$( … )` (also after
  `export`/`local`) carry that, so tool profiles can match
  `{ background: true }` and name a resource `$NAME` (`from_assignment`).

- **A minimal Markdown manual.** `generate manual --env <name> --minimal`
  writes a plain cheat sheet: a one-line `# 3. <name>` heading per step
  (`## 3.1. <name>` for a sub-step, the numbers of the `--env` manual and
  the run), the raw command with variables resolved, and one
  `### expect <check>` line per check, plus `### rollback` commands. No
  tables, front matter or labels. A plain line is always a command:
  description and instruction prose are `### note` lines (numbered items as
  written), and a code block that is not shell, such as a message to post
  or a query to paste into a UI, keeps a fence, so it is visibly not a
  command and a rendered page shows its text literally (a `[label](url)`
  stays text, `<!here>` stays visible). A fence does not make a mis-paste
  into a shell safe. Gates stay visible (`### if`, `### approval`,
  `### confirm`), and rollback entries keep their own checks. Works with
  `--all-envs`; a file with one environment needs no `--env`, and an
  undeclared one is refused. See `docs/generating-manuals.md` and
  `examples/minimal-manual.yaml`.
- **A team glossary for the words a runbook uses.** `style/terminology`
  (a warning, also in `validate`) flags a term your team replaced, listed
  under `lint.glossary` as wrong term → replacement (`revert: rollback`).
  It reads step names, instructions and descriptions, including sub-steps,
  variants and rollback steps, but not commands, expects, fenced blocks or
  inline code. Whole words, any case. Without a glossary nothing changes.
  See `docs/linting.md`.
- **Lint names top-level keys that do nothing.** `tags`, `matrix`,
  `reporting` and `last_executed` are parsed and then used by no manual, run
  or report. `compat/unused-field` now names them with what to use instead
  (a step `foreach: { matrix: … }` for per-region steps). They stay valid.
  `examples/complex-deployment.yaml` advertised a multi-region `matrix:` and
  Confluence/Slack `reporting:` that never did anything; both are gone.
- **Every field in the YAML reference says what it does.** 40 rows had no
  description (environment fields, every `expect` check, step `id`,
  `command`, `needs`, …); each now states its actual effect, including what
  is only displayed (`targets`, `restrictions`) and what is not enforced
  (`approval_required` warns, `continue_on_error` applies only to
  `--auto-approve`). A test fails the build on an undescribed field.
  `compat/unused-field` also names a step's `env:`: it was never passed to
  the command or shown. `examples/common/database-steps.yaml` relied on it
  for `PGPASSWORD` (with a password stored in `deployment-with-imports.yaml`);
  it now tells the operator to set it from a secret store.
- **A misspelled top-level key is reported.** `rolback:` or `variabels:`
  passed `validate` and was silently ignored, losing the rollback plan or the
  variables. `schema/unknown-key` (a warning, also in `validate`) names it and
  the key you probably meant. `x-…` keys stay allowed for YAML anchors. It
  found `examples/deployment-with-overview.yaml`, whose `postflight:` steps
  and `global_rollback:` plan never reached the manual or the run: they are
  now `phase: postflight` steps and a `rollback:` plan.
- **Lint names the fields that do nothing.** `compat/unused-field` (a
  warning, also shown by `validate`) flags `retry:` on a step (samaritan never
  re-runs a command: use `expect.retry` to poll), `manual_override`,
  `manual_instructions` and any `approval` key other than `required`. They
  stay valid; the schema marks them deprecated. `compat/common-variables`
  (opt-in, on in `samaritan:strict` and `samaritan:all`) suggests
  `variables:` instead of `common_variables:`. Three examples that taught
  step `retry:` and `approval.approvers` now use `expect.retry` and
  `reviewer:`.
- **Short forms in the operation YAML.** A step can be just its command
  (`- kubectl get pods -n web`: a manual step named after the command),
  `type:` can be left out (`manual`), `when:` can name one environment
  (`when: production`), and a rollback entry can be just its command. Each
  parses to exactly its long form, so manuals, `validate`, `lint` (with
  `line:col`), `run` and reports are unchanged, and every existing file stays
  valid. See "Short forms" in `docs/operation-yaml.md` and
  `examples/shorthand-steps.yaml`. Schema errors for a step without a `name`
  now name that field instead of listing every `oneOf` branch.
- **Pick a step by its `id`, and find it by typing part of it.** The `[b]`
  back, `[j]` jump and completion-screen rollback pickers list each step's
  `id` in its own column (`2.1  scale-down  Scale down old  (completed)`) and
  take the id as an answer, so you no longer read `2.3.1` off the list. Part
  of a name or id narrows the list to the steps it matches and asks again
  (`🔎 2 steps match "scale":`); a typo asks again too, Enter cancels. Before,
  an ambiguous or unknown answer dropped you back to the step bar.
  `--from-step` (on `run` and `resume`) takes the id as well.
- **`resume` takes a short session id**, any unique leading part of it, the
  way git takes a short hash: `samaritan resume 3f2a9c1e`. `samaritan
  sessions` prints the shortest unique one in its `Resume:` line.
- **Evidence report as one self-contained HTML file (`--format html`).** A
  Markdown report with screenshots is a directory: move `report.md` without
  `evidence/` and the images break, and ticket tools do not render images
  embedded in Markdown. `samaritan report <events.jsonl> --format html -o
  report.html` (also `report merge --format html`, and `run --report <dir>
  --report-format html` for the `--report` copy) writes the same report, same
  headings and sections, with screenshot/photo evidence embedded as `data:`
  URIs. Other files stay links; an image that is missing is named, not shown
  broken. Offline, no new dependency, every text HTML-escaped. Markdown stays
  the default and `report.md` beside the operation is unchanged. No PDF:
  print the HTML from a browser. See `docs/evidence-and-reports.md`.

- **Lint flags instructions that leave the decision to the operator
  (`instruction/vague-decision`).** "consider pausing", "surface them", and
  "as needed" / "as appropriate" / "if necessary" next to an action ("retry
  as needed") in a step's `instruction` read like a check but give no
  condition and no action. Only `instruction` is read (not `description`,
  `command` or `expect`); fenced paste blocks and inline code are skipped;
  variants, sub-steps and rollback steps are checked. A warning by default
  (`validate` prints it), an error under `--strict` / `samaritan:all`. Teams
  add phrases with `lint.vague_phrases`. See `docs/linting.md`.

- **Teach lint about your own tools (`lint.tools`).** What lint knows about
  a program (how its options parse, which verbs change state, take a backup
  or delete data, which options name a resource, its output format) is now a
  tool profile. The built-in ones cover `aws`, `kubectl`, `git`, `helm`,
  `psql`, `systemctl`, `terraform`, `docker`, `crontab`, `sed`, `curl` and
  more; a team adds its in-house CLI, or extends a built-in profile, in
  `samaritan.config.yaml` and shares it through presets. See
  `docs/linting.md` and `examples/lint/presets/ops-team.yaml`.
- **`samaritan lint`: named rules for how an operation is written.** Three
  families, each rule with a stable id, a tier (how sure it is) and a
  severity: the command itself (each step's command is parsed: `&&`, `|`,
  new lines, `$( )`, assignments, redirects, `sudo`/`env`/`exec`), checks
  between steps (a `${NAME}` used before the step that captures it, a
  capture whose producer does not run in an environment, a `capture:` group
  that does not exist, an undeclared `session:`, a state change with no check
  or rollback), and `expect` against the command's output format. The checks
  `validate` already ran have rule ids too. Syntax the parser cannot read
  (heredoc, backticks, …) is reported, never skipped. Exit `0`/`1`/`2`,
  `--max-warnings`, `--strict`, `--format json`, `--list-rules`.
- **Lint findings have a position, and comments suppress them.** Each finding
  carries `line:col`, also inside `uses:` files and for `foreach` copies.
  `# samaritan-lint-disable-next-line <rule>` above a field,
  `# samaritan-lint-disable <rule>` above a step (or the file), and
  `# samaritan-lint-disable-line <rule>` at the end of a line; `-- reason`
  is allowed.
- **Team lint policy in `samaritan.config.yaml`.** A `lint:` section sets a
  severity per rule, bans commands (`banned: - pattern: 'git add -A'`),
  requires flags (`required: - pattern: 'kubectl *'  flags: [--context]`),
  names protected branches, and `extends` presets: `samaritan:recommended`,
  `samaritan:strict`, `samaritan:all`, or a local file. The nearest file
  above the operation is used. See `docs/linting.md` and `examples/lint/`.
- **`run --mock --fail-on-skipped`** fails a mock run that skipped a step or
  evaluated nothing, so it can gate CI; `--min-evaluated <n>` fails below
  `n` evaluated steps. An evidence `file` that cannot be read
  now skips the step (the reason names the file) instead of replaying the
  part that could be read.
- **`validate` shows the new lint rules as warnings**
  (`lint [<rule id>] (line:col): …`). They never fail `validate` or change
  its exit code; a rule turned off, or a suppression comment, applies there
  too.
- **`[!]` runs a sidecar step in one key**: it pastes the command into the
  attached pane and presses the same guarded Enter as `[p]` then `[y]`, waits
  and verifies. `[p]` and `[y]` work as before, for looking at the command on
  the pane's input line before it runs.
- **`run.advance_on_pass: true`** in the operation completes a step when its
  `expect` verify passes, without waiting for Enter. A step with no `expect`,
  a failed verify, missing required evidence or a `confirm:` gate still waits.
  Off by default.
- **`confirm:` — a gate you check outside the terminal** (a dashboard, a
  browser, another operator). `samaritan run` asks the question before the
  step can be marked done, and records who confirmed, when, and the result
  they typed (`result: required` refuses an empty one). `report.md` shows
  `Confirmation (out of band): ✅ CONFIRMED by … at …` with the question and
  the result, so a checked gate no longer looks like a step that was simply
  passed. Works on steps, rollback steps and `variants`; every manual format
  prints it as a checkbox line. Example: `examples/confirm-out-of-band.yaml`.
- **`report.md` opens with a "Steps at a glance" table**: one row per step
  with its outcome, how it was checked (verify, confirmation, approval), the
  evidence count and the duration.
- **A URL is evidence too.** At `[e]`, paste the link to a chat message, a CI
  build or a dashboard and it is recorded as `link` evidence; `report.md`
  shows it as a clickable link. In the operation YAML, `type: link` with the
  URL in `content` works in `evidence.types` and `evidence.results`, and every
  manual format (Markdown, Confluence, ADF) renders it as a link. Typed or
  pasted text is recorded as the new `text` type instead of being labelled
  `command_output`.
- **`Ctrl+V` at the evidence prompt takes the screenshot on your clipboard.**
  The image is saved beside the report as a `screenshot`. It needs a helper
  on the machine where SAMARITAN runs: built in on macOS, `wl-paste` or
  `xclip` on Linux. On a host reached over SSH the clipboard is not
  available; give a file path or a link instead.
- **`generate postmortem --timezone <tz>`** shows every timestamp in one IANA
  time zone (default `UTC`), e.g. `--timezone Asia/Tokyo`.
- **A postmortem timeline entry can be a range**: add `until` (same form as
  `at`). It renders as `14:35:00 – 14:58:00 UTC (23m)` in the table and
  `14:35–14:58` in the chart.
- **A postmortem timeline event can hold one fact per line.** Each line of a
  `|` block renders on its own line in Markdown, Confluence and ADF, and
  `**Lead-in:**` renders bold.
- **A run step says up front that it wants evidence**, and which kind:
  `Evidence : required — screenshot, link  ([e] adds it)`.
- **`validate` warns about `evidence.results` that do nothing**: a key that is
  not one of the operation's environments, a `file` that does not exist, a
  `link` without a URL, an image type given inline text.

### Changed

- **A sidecar run with `sessions:` starts much faster.** Sessions were opened
  and waited for one after the other, and a prompt that does not end in
  `$ # % > ❯` (or has a right-hand part) waited out 10 s, twice for a session
  with `env`. They now start together and any prompt that holds still counts.
  Two sessions with a custom prompt and `env`: 40 s before, 1 s now. A login
  that asks for a password or a host key is reported at once, and the
  session's `env` is no longer typed into that question.
- **Long runs stay fast.** Progress is saved from the newly appended events
  instead of re-reading the whole log after every step, verify reads only the
  new part of the pane capture, and a pane check is one tmux call, not two.

- **An `if:` that does not parse is now a `validate` error.** Before, any
  text was accepted and the step ran anyway. Also errors: a `steps.<id>`
  that names no step or a later one, `=` instead of `==`, a bare `${VAR}`
  with no comparison, a misspelled step status, and a condition on a
  rollback entry that has `sub_steps`. A variable no environment defines is
  a warning in `validate` and stops `run`/`resume`/`--mock` before the first
  step unless `--var` supplies it. Every `if:` already in `examples/` and the
  docs keeps working.
- **`validate` errors on every `needs` that can never be met**: a name that
  matches no step (was a warning), a dependency `when:` leaves out of an
  environment the dependent step runs in (reported per environment), and a
  rollback entry that needs a forward step (the rollback may run before the
  forward flow got there; import the shared step with `uses:`). New lint rules
  `deps/env-excluded` and `deps/rollback-forward-ref`; `deps/unknown-ref` is
  an error by default.
- **`flow/read-back` checks rollback entries.** A rollback entry that changes
  a named resource (`kubectl rollout undo deployment/web-server`, `kubectl
  scale … --replicas=3`, `helm rollback`) must be read back in that entry or
  the next entry of the same rollback list (a step's `rollback:`, or
  `rollback.steps`). A forward step or another step's rollback does not
  count. Still opt-in.
- **A bare `git log` no longer reads back a `git push`.** It reads `HEAD`,
  not the pushed ref; `git log origin/main` and `git ls-remote origin` still
  do. Tool profiles (and `lint.tools` `resources`) take `default_name`: the
  name an invocation means when it names none.
- **`flow/cleanup` and `flow/hold-release` read `trap` handlers.** `trap 'rm
  -rf "$WORK"' EXIT` in the step that runs `WORK=$(mktemp -d)`, or later,
  cleans it up. `trap - EXIT` and a trap with no signal do not.
- **Approval steps fail closed.** `reject` on a `type: approval` step used
  to skip it and run the next step; a bare Enter or any other input skipped
  it too. Now `reject` stops the run (saved: `resume` asks for the approval
  again; the report says `Stopped at Step N — approval rejected`), `s`
  skips only a step with the new `approval.allow_skip: true`, and anything
  else asks again. `r` and `g` need Enter on the approval bar (so `reject`
  can be typed on a terminal, where `r` used to fire the rollback on the
  first letter) and come back to the same approval instead of moving past
  it. Migration: a procedure that skipped an approval on purpose sets
  `approval: { allow_skip: true }` on that step.
- **A rollback entry is walked as a step.** `[r]`, `[g]` and the
  nearest-upstream rollback run their entries through the run's step loop,
  so everything a step does, an entry does: `type: approval`,
  `evidence.required`, `[e]`/`[n]`/`[x]`, `[v]` and `[!]`, `[b]`/`[j]`,
  `--pic` focus, `needs:`, `script:` entries (they were dropped), section
  labels (`[↩ Rollback 1.2 · 3/5]`, grouping entries were dropped), and
  `when:` on nested sub-steps (it was ignored). An entry has no `[r]`/`[g]`;
  `q` (or `a`) aborts the rollback. The report lists each entry with its
  number, approval, verify checklist, notes and evidence, and rollback
  approvals join the Approval Trail. `rollback_start` / `rollback_step` /
  `rollback_complete` are still emitted; the entry's own events carry
  `context` and `index`. Older logs render as before.
- **samaritan no longer sends rollback commands by itself.** A non-sidecar
  run with spawned `sessions:` sent every rollback command with Enter and
  recorded `success`, with no gate of any kind. An entry with no `type:` is
  now `manual`, as a step's short form is; give it `type: automatic` for the
  `↵ send` bar (one key per command, like an automatic step).

- **Behaviour change: a sub-step runs in its parent's session.** A sub-step
  without `session:` now runs in the session of its nearest ancestor that
  sets one (its own `session:` still wins). Before, it fell back to the run's
  default pane while the parent named another: in a spawned sidecar run the
  sub-step had no pane (`[p]`/`[v]` not offered), the manual showed no session
  for those sub-steps, and `flow/aws-local-session` / `flow/sts-before-mutate`
  / `flow/cwd-lost` warned about the very style that should work (declare the
  session once on the parent). The run loop, every manual format and lint
  now share one rule (`src/lib/session-inheritance.ts`). A procedure that
  relied on a sub-step falling back to the default pane must now give it a
  `session:` naming a declared entry (for example `local: {}`). See
  `examples/substep-sessions.yaml`.
- **Behaviour change: a rollback entry runs in its step's session.** A
  rollback entry without `session:` now runs in the session of the step it
  rolls back (its sub-steps: their rollback parent's). The non-sidecar tmux
  path already did this, but the sidecar `[r]`/`[g]` did not: in a spawned
  run the entry had no pane, so `p` was not offered. In the operation-level
  `rollback.steps` plan only sub-steps inherit. Manuals show the inherited
  session on rollback entries too.
- **`compat/inherited-session` (new, opt-in) lists what the two changes
  above move.** Every step with a command that sets no `session:` and now
  runs in an inherited one. Turn it on once after upgrading to review them.
- **`run --dry-run` shows what it would do and what it checked.** It printed
  only `Steps: N` and `🎉 Operation completed successfully!`, and exited 0 on
  a file with an undefined variable or a broken regex. It now prints every
  step's command with variables resolved (`[dry-run] Would execute: …`), its
  session and any unresolved `${NAME}`; runs the checks of
  `validate --env <env>` (lint rules included) and lists the findings; and
  ends with what it did and did not check. It exits 1 when `validate` reports
  an error (warnings keep exit 0), and no longer says the operation completed.
  A dry run is no longer saved: `sessions --all` listed it as a completed run
  at 100%, and it is not resumable.

- **One step number everywhere in a run: the manual's.** The `[b]` back and
  `[j]` jump pickers list each step once, under the number the heading and
  `generate manual --env` show (`1.2.1  Deploy database  (completed)`), with
  no second row number beside it. Messages, `samaritan sessions` and
  `report.md` use the same number (`## Step 1.2.1: …`; reports of older runs
  keep their position numbers). At the picker you can type that number, the
  number the multi-environment manual prints for the same step (`1b1`),
  `Step 1.2.1:` copied from a heading, or the step name or part of it.
- **`--from-step` takes the manual's step number or a step name**, for `run`
  and `resume`: `--from-step 2.7`, `--from-step "Deploy database"`.
  **Behaviour change for runbooks with sub-steps:** a plain number is now the
  step number, no longer the position in the flattened list, so
  `--from-step 2` starts at Step 2. A number that is no step is refused with
  a message. Runbooks without sub-steps are unaffected.
- **A step rolled back with `[r]` says so in the report** (`↩ rolled back`
  in the table and the step heading). It used to read as an unfinished step.
- **The report title shows the operation file, not its absolute path** on the
  operator's machine.
- **The operator name falls back to `$LOGNAME`, then the OS account** when
  `$USER` is unset; before, every action in such a shell was recorded as
  `unknown`.
- **The run banner shows the first paragraph of the description**, not all of
  it.
- **The postmortem timeline is rendered in time order**, not YAML order, so
  an entry appended later lands where it happened. Bare clock times
  (`16:20`, `18:05-18:10Z`) mixed with full timestamps are placed on the
  timestamps' day. When that is not possible (the timestamps span several
  days, or an `at` is not a time) the YAML order is kept and `generate
  postmortem` says why.
- **The postmortem Mermaid timeline is left out above 8 entries**, and a
  long or multi-line event is cut to its first line in the chart, marked
  `(see table)`. The table always has every entry in full.
- **The postmortem timeline table shows `Who` and `Ref` only when some entry
  has them.**
- **`generate postmortem` lists each validation error with its field**, not
  only `Schema validation failed`.
- **`[e]` evidence is one prompt.** Give it a file path (drag a screenshot
  in), a URL, or text; press Enter alone to capture the pane; `Esc` cancels.
  The kind is worked out from what you give. The old `f` / `t` answers still
  work. `evidence.types` is shown in the prompt as what the step asks for;
  recording another kind still counts and prints a note.
- **Files attached as evidence are stored beside the report**, in
  `.samaritan-runs/<session-id>/evidence/`, not under `~/.samaritan/`. Runs
  made before this keep their files where they are.
- **Misspelled keys under `evidence` are a validation error.** `require:` or
  `type:` used to pass and the evidence gate then never applied. If
  `validate` now rejects a file, rename the key to `required` / `types`.
- **`aggregate_step_rollbacks` keeps each step's own rollback entries in the
  order you wrote them.** Only the steps are reversed. Before, the whole entry
  list was reversed, so a step's `restore` → `verify restore` came out as
  `verify` → `restore`. If you wrote entries in reverse to work around this,
  put them back in their natural order.

### Fixed

- **No rollback list loses its entries.** In a rollback entry's `sub_steps:`
  a `uses:` was not expanded, and in `variants.<env>.rollback` neither
  `uses:`, a bare command (`- kubectl rollout undo …`) nor `foreach` was: the
  manual and the run showed an empty rollback, with only a `rollback/empty`
  warning. Both now work like every other rollback list.
- **A sub-step under a step that `when:` leaves out no longer shows its
  command.** In the manuals with one column per environment (Markdown,
  Confluence, ADF) a sub-step without its own `when:` printed its command in
  the columns its parent is not in, and `diff` compared it there. The run and
  the `--env` manuals were right already.
- **`flow/when-undeclared` with per-environment lint config.** Under `lint
  --env` or an `environments:` override, a declared environment outside that
  pass was reported as undeclared.

- **A parent step's own work is no longer skipped in a run.** A step with
  `sub_steps` was always taken for a section heading: its command was never
  shown or pasted, and its approval, required evidence and `confirm:` passed
  by themselves, while every manual showed them. A parent with work or a gate
  of its own is now a step, and its sub-steps follow. The same goes for a
  rollback entry. A parent that only groups its sub-steps is still a heading.
- **Rollbacks per environment in multi-environment manuals.** Every column
  showed the base rollback, so with `variants.production` (its `variables`,
  its own `rollback`, or `variants` on the entry) production's column named
  another environment's target. Markdown, ADF and Confluence are fixed, also
  under `aggregate_step_rollbacks`; an entry's own `variants` now work with
  `--env` too. A step `when:` leaves out of an environment shows `-` there.
- **Sub-step rollbacks were missing.** Confluence left out the rollback of a
  sub-step with no sub-steps of its own, and `Rollback Procedures` (Markdown,
  ADF) listed top-level steps only.
- **`needs` on a section** is met when its sub-steps have run, not by the
  heading alone. After a `resume`, "Its needs ran first" names every
  prerequisite, not only the last one.
- **The report shows a manual step's command** in sidecar mode, and whether
  `[y]` ran it. Before, only `type: automatic` steps had one.
- `validate` no longer warns about an `if:` variable in an environment where
  the step does not run because all its sub-steps are left out, and
  `flow/duplicate-command` no longer suggests a `needs:` name that a nearer
  step of the same name hides.

- **`[p]` / `[!]` changed a command that ends in `;`.** tmux takes a final
  `;` in an argument as its own separator, so `find … -exec ls {} \;` was
  pasted as `… {} ;` and failed. A command over ~16 KB was not pasted at all.
  Commands now reach tmux on stdin. The non-sidecar send had the same `;`
  problem.
- **`[p]` said "Pasted into …" when nothing was.** With the pane closed, or
  tmux refusing the paste, it now says `Nothing pasted` and records nothing.
- **`[t]` on samaritan's own pane lost the current capture.** The pick was
  refused after the working capture had been closed, so the next `[v]`
  failed on empty output.
- **Two runs pasting at the same moment** shared one tmux buffer; each
  process now has its own.
- **Reports with multi-line commands or backticks.** A multi-line command is
  a code block (it was an inline span running over several lines), and a
  ``` in captured output no longer ends its block early.
- **A session file is replaced in one step**, so a run killed while saving
  can still be resumed.

- **A sub-step sees its parent's `variables:`.** A sub-step is a step
  inside another one, but its `${NODE}` stayed literal in every manual
  format and in the run (heading, command shown and pasted, `report.md`),
  and `validate` called it undefined, while lint already resolved it. Now
  the parser gives each sub-step its parent's (and each ancestor's)
  variables, its own adding to them or winning, once for every consumer.
  A parent's `variants.<env>.variables` reach its sub-steps in that
  environment. A parent's broken chain is still reported once, on the
  parent. Example `examples/top-level-variables.yaml`; docs
  [Environments & variables](docs/environments.md).
- **A rollback entry's own `variables:` resolve in the manuals.** Every
  format (Markdown multi-env and `--env`, ADF, Confluence) printed an
  entry's own `${POOL}` literally, and the inline `↳` label of a nested
  entry kept its raw name, while the run resolved both. With
  `aggregate_step_rollbacks`, a folded entry also lost its step's variables,
  in the Rollback Plan and in the run's `[g]`.

- **Sub-steps get what top-level steps get.** A field that works on a
  top-level step was skipped on a sub-step, one consumer at a time
  (sub-step `needs` above was one). A new test walks every step field of
  the schema through every consumer at three depths and found these, now
  fixed:
  - `validate` checked these on top-level steps only. They now cover the
    whole tree, and their messages name the step by its manual number
    (`Step 1.2 (name)`):
    - duplicate `id` (an error)
    - required evidence with no types
    - an empty rollback entry
    - an undefined `${VAR}`, a variable chain, a shadowed built-in
    - the strict hard-coded `prod` check
    - the emergency approval check
  - `phase` on a sub-step was ignored without a word, except by the
    Gantt, which drew each sub-step in its own phase (one without `phase`
    under a preflight step landed in Flight). A sub-step now runs, and is
    drawn, in its top-level step's phase (`--gantt`, `generate schedule`),
    and `validate` warns when one sets `phase`. The parser no longer
    writes a default `phase` onto sub-steps.
  - `generate docs` listed top-level steps only and counted only them. It
    now renders every sub-step (`### 2.1 …`) and counts the whole tree.
  - `generate manual --run <manifest>`: evidence recorded for a sub-step
    landed under "Orphaned Evidence". It is now placed under its step.
  - `-v` did nothing on `validate`, `run`, `resume` and `qrh`. The root
    program also declared `-v` (and never read it), so Commander gave it
    to the root. The root option is gone. `validate -v` prints its summary
    again, with `Steps:` counting sub-steps like the run banner:
    `7 (3 top-level)`.
  - The Markdown and ADF "Rollback Procedures" section printed an empty
    heading for a step whose only rollback entry had no content.
- **A prompt that shows the directory no longer looks busy after a `cd`.**
  The busy-pane guard compared the cursor row with the prompt row letter for
  letter, so with a prompt like `[staging|alice@web-01:repo-a]$` every step
  that changed directory made the next `[!]`/`[p]` ask `Paste anyway?` on an
  idle pane, and every wait ended in the 3s quiet fallback with "may still be
  running". The row now counts as the prompt when it has the prompt's shape
  (same ending, same start, cursor at its end). When the question does ask,
  it prints the two rows it compared.
- **A stray `↵` no longer completes a step whose command was never sent.**
  The sidecar's "nothing pasted or run" question counted any pane output as
  proof the step ran, so while an earlier step's command was still printing,
  one Enter completed the next step, or recorded a rollback entry as
  executed, with nothing sent. Only this step's command echoed in the pane
  (or a `[p]`, or a passed `[v]`) counts now.
- **One extra Enter after a typed answer is debounced.** Finishing notes, a
  `confirm:` result, an override reason or an evidence description reset the
  400 ms double-Enter debounce, so an Enter pressed while finishing it landed
  on the next step's bar and completed it.
- **The un-run paste guard no longer locks `[p]` after the paste ran.** It
  matched the pane's cursor line by its end, so once a command whose last
  line was short (`done`, `top`) ran, an output row ending with that line
  read as the paste still sitting un-run, and every later `[p]` was refused.
  It now compares the pane with its state right after the paste landed.
- **Manual step numbers match the run in every format.** The multi-environment
  Markdown table numbered steps by counting the rows it printed, so a step
  scoped to an undeclared environment shifted every later number (the run's
  "Step 4" was the manual's "Step 3"); it also numbered by phase order. The
  HTML manual with `--env` renumbered from 1 after dropping left-out steps.
  Both now print the authored number, like the `--env` Markdown, Confluence
  and ADF manuals.
- **ADF `--env` no longer prints another environment's rollback.** Its
  Rollback Procedures section listed the rollback of a step `when:` leaves out
  of that environment (a production-only command in the staging manual).
- **A resumed run's report shows how it ended.** Every `run`/`resume`
  segment ends with its own `session_end`, and `report.md` read the first:
  a run aborted, resumed and finished read `Status: 🛑 cancelled` whenever
  a step had been skipped. The report now takes the last segment's status.
- **`run --var KEY=VALUE` is applied.** The option was parsed into a field
  the runner never read, so every `--var` was dropped and the run warned
  `Unresolved variable(s): … pass --var` about the value it had just been
  given. `run` (and `run --dry-run`) now layer `--var` over the
  environment's variables as documented.
- **`r` / `g` that ran nothing no longer skip the step.** At the
  non-sidecar `automatic` bars, a declined global rollback, a declined
  nearest-upstream rollback, or `r` on a step with no rollback anywhere
  moved the run to the next step, with this one never run and no skip
  recorded. The step bar did the same for `r`. They now stay on the step.

- **Executor counters no longer count a step twice.** Skipping or
  completing a step whose status already counted (done, or skipped before)
  raised the new counter without lowering the old one, and completing a step
  left out by `when:` counted it. Found by the counter proof; no CLI path is
  known to trigger it.

- **Rollback jump-links of steps with similar names jumped to the wrong
  undo.** With `aggregate_step_rollbacks`, `Deploy app` and `Deploy-App` (or
  `Scale up` and `Scale_up`, or any two names written outside A-Z) shared one
  anchor: both links landed on the second step's
  undo, and the first step's undo rendered without its heading. The anchor is
  now the one GitHub gives the heading (`Scale_up` → `scale_up`, `v1.2` →
  `v12`), and a later colliding name gets its own heading and link,
  `Rollback for "Deploy-App" (2)`. Manuals without a collision are unchanged.
  All four formats. Found while proving the anchors distinct
  (`formal/Samaritan/Manual.lean`).

- **`validate` warned that a captured variable was undefined.** A
  `${NAME}` that a step's or sub-step's `capture:` sets printed `Variable 'NAME' used in steps but not defined in
  environment '…'` once per environment. Captured names are now known.
- **`when:` on a nested rollback sub-step was ignored** by the run and every
  manual: `generate manual --env staging` showed a production-only sub-step,
  and the multi-environment table showed it in the staging row. A top-level
  rollback entry's `when:` was ignored by the `--env` manuals too. Each
  format now leaves such an entry out of the other environments, and the
  others keep their authored numbers.
- **A run with an `evidence.required` step ended `paused`.** The step was
  completed after `[e]`, but the executor's own evidence check (which never
  sees the run's evidence) left it `waiting`, so the run printed `Operation
  paused — manual interaction required` and `report.md` said `paused`. The
  run's evidence gate is the one that applies now.
- **`validate` warned on a valid rollback group.** An entry with only
  `sub_steps:` (or only `script:`) read `rollback defined but no command or
  instruction specified`, and only the first entry was checked. Every entry
  is checked now, and a group, script, expect or approval counts.
- **A blank `lint.vague_phrases` entry is a config error.** `' '` passed
  the config check and flagged every instruction line with an empty match;
  `lint` now exits `2` naming the entry, as for any other bad config.
- **Every example is lint-clean.** 14 examples and three shared files had
  findings: changes with no check (`expect` added from what the command
  prints), changes with no rollback (a real rollback, or an instruction where
  the previous value is not in the file), undefined variables, evidence
  without types and `needs` on sub-steps that were ignored. Where no rollback
  makes sense (a sent email, a pod restart, a create-if-missing namespace)
  the finding is suppressed with the reason. A shared template passed a
  registry password on the command line; it now reads a file at run time. A
  test keeps every example lint-clean.
- **Lint no longer counts `kubectl … --dry-run` as a change.** `kubectl
  create configmap … --dry-run=client -o yaml | kubectl apply -f -` was
  reported as an unverified, un-rolled-back `kubectl create`; the finding now
  names the `kubectl apply` that changes state. Team tool profiles can
  declare their own preview options with `dry_run:`.
- **`expect: { not_empty: false }` is no check.** It used to check the same
  as `true` (the output had to be non-empty), while the manual described no
  check for it.
- **`sessions.<name>.env` is set in the pane.** It was ignored: a
  `KUBECONFIG` from the YAML was empty in the spawned pane, so `kubectl` ran
  against whatever context the shell had. samaritan now exports each entry
  in the pane after connecting (literal, single-quoted values; an invalid
  name stops the bootstrap). With `--attach` nothing is spawned, and the run
  says which variables it did not set.
- **A step `when:` leaves out no longer counts in the run.** On a staging run
  of a file with a production-only step, every count included that step:
  `report.md` said `Steps completed: 2/3` for a finished run (and a Ctrl+C
  after the last step stayed `cancelled`), `sessions` showed 33% after one
  of two steps, the heading read `1/3`, and the banner `Steps: 3`. They now
  count only this environment's steps (`2/2`, 50%, `1/2`, `Steps: 2 (1 only
  for other environments)`). `sessions` also showed a finished run one step
  past its last (`Step: 3` for 2 steps); it now says `Step: all done`.
- **A resumed step keeps what was recorded on it before the stop.** Notes,
  evidence, commands and the verify result captured on a step before the run
  stopped vanished from `report.md` once `resume` started that step again
  (the evidence files stayed on disk). They are now kept and the resumed
  attempt adds to them. A step re-run with `[b]` in the same run still starts
  over.
- **`resume` no longer resumes blind.** Found with small repros of a stopped
  run:
  - Editing the operation between the stop and the resume (a step removed or
    added before the step the run stopped on) made `resume` continue on a
    different step, silently skipping one that never ran. `resume` now
    refuses when a step the run recorded, or the step it resumes at, is no
    longer at the same position, lists them, and prints a `run --from-step`
    command to start over. Changes to steps not reached yet are accepted.
    `session_start` records the step list for this; `report merge` refuses
    runs of two versions of a file the same way.
  - A step skipped before the stop came back as completed, so a later step
    that `needs` it no longer warned. Earlier steps now keep the status the
    run recorded.
  - The step the run stopped on now says what was done on it (pasted, Enter
    sent from samaritan, verify result), on screen and as a note in
    `report.md`. When samaritan had sent its command and the step has
    `expect`, the output left in the re-attached pane is checked first: on a
    PASS, `↵` completes the step without running the command a second time.
    See "Resuming safely" in `docs/running.md` and
    `examples/idempotent-resume.yaml` (steps that are safe to run twice, with
    the fields a step already has).

- **Clipboard screenshots on macOS: copy, then ↵.** A Mac terminal sends
  nothing at all for `⌘V` when the clipboard holds a screenshot or a copied
  file, so pasting one at the `[e]` prompt did nothing. The run now looks at
  the clipboard itself: a screenshot or file copied during the step is shown
  in the prompt (`📋 On your clipboard: the screenshot you just copied`) and
  `↵` attaches it, also when it was copied after `[e]` opened. A file copied
  in Finder is attached as the file, not as its icon. Also on a Linux
  desktop (`wl-paste`/`xclip`).
- **Clipboard screenshots on macOS: the real error is shown, and more
  images are read.** Every failure to read the clipboard used to print "the
  clipboard holds no image", even when the helper itself failed (not allowed
  to run, timed out); now the helper's own error is quoted. macOS now first
  reads the clipboard through AppKit, which also takes an image copied as
  TIFF (from Preview, Safari, Keynote) and does not depend on the terminal's
  locale; the AppleScript reader stays as a fallback. The evidence prompt on
  a Mac says to press `Ctrl+V`, not `⌘V` (`⌘V` is the terminal's text paste
  and sends nothing for an image; typing `v` works too), and the "no image"
  message reminds you that `⌘⌃⇧4` copies a screenshot while `⌘⇧4` saves a
  file.
- **A `]` in an evidence description no longer breaks the image.** A
  screenshot described as `Grafana [prod] panel]` ended the image early: the
  report showed the Markdown as text instead of the image, and the HTML
  report showed the screenshot's whole base64 as a paragraph. Brackets in a
  description or file name are now escaped.
- **`report merge -o <file>` wrote nothing.** The parent `report` command
  took `-o` given after `merge`, so the merged report went to stdout and no
  file was written. `merge` now honours `-o` (and `-f`).

- **`samaritan lint` output read through a pipe is complete.** `lint
  --format json | jq` (and the text report piped to a file reader) got only
  the first 64 KiB: the command exited before the pipe had taken the rest,
  so large reports were cut off and the JSON did not parse. `lint` and
  `schema` now exit only after their output is written. Exit codes are
  unchanged.

- **`psql -c '<sql>'` is read correctly by lint.** The SQL was never seen,
  so a `DROP`/`UPDATE` through psql did not count as a state change or a data
  deletion.
- **A lint rule that crashes no longer fails `validate`.** It made the file
  invalid with `Parsing error: …`, although lint findings are warnings only
  there. `validate` now warns `lint skipped: rule <id> failed: …`, and `lint`
  reports the file as not linted (exit 2) naming the rule, instead of
  `cannot parse`.
- **`lint` says when `shell/shellcheck` could not run.** With the rule on and
  shellcheck missing, it was skipped silently; the file now gets a notice.
- **`validate --lint` no longer reports SAMARITAN placeholders as shell
  problems.** `rm -rf ${DIR}` got SC2086 although SAMARITAN replaces
  `${DIR}` before the shell sees it, and a variable set by an earlier step got
  SC2154. Placeholders are masked for shellcheck (inline commands only) and
  those codes are skipped there; `$VAR` shell variables are still checked.
- **`variants.<env>` commands and rollback lists are linted.** shellcheck,
  regex-lint and evidence checks skipped them.
- **`validate` reports duplicate step IDs.** The check counted IDs after
  putting them in a set, so it never fired: two steps with the same `id`
  passed, or showed up only as a misleading "cannot depend on itself" error.
  It now prints `Duplicate step ID: deploy (steps 1, 3)`.
- **`validate --lint` checks rollback commands.** shellcheck skipped every
  step-level `rollback` and the operation's `rollback.steps`. Rollback
  commands now get the same warnings as forward ones, so `--lint` may report
  new warnings on existing files; the exit code is unchanged unless
  `--strict`.
- **regex-lint checks `rollback.steps`.** An invalid `expect` regex in the
  operation-level rollback passed validation and could never match at run
  time. It is now an error, like on any other step.
- **Spawned `sessions:` work with `base-index 1`.** With `base-index` or
  `pane-base-index` set to 1 in `tmux.conf`, the panes SAMARITAN opened were
  never found: nothing was captured and `[p]` reported a paste that did not
  arrive. Panes are now addressed by their tmux id.
- **A session name with a `.` (or other punctuation) finds its pane.** A step
  with `session: db.primary` said `No tmux pane attached`.
- **The attach hint works inside tmux.** `tmux attach -t samaritan-<id>` is
  refused by tmux when you are already in tmux. There SAMARITAN now prints a
  split that shows the session beside the run, and `switch-client`.
- **Sessions start in about a second instead of 10 s each** when the shell
  prompt does not end in `$` (root `#`, zsh `%`, `❯`).
- Each spawned session's window is named after it, so pane messages read
  `samaritan-<id>:web.0`.
- **A step skipped with `s` is reported as skipped.** `report.md` showed it
  as an unfinished step and left it out of `Steps skipped`.
- **A postmortem timestamp without a time zone renders the same on every
  machine.** `2026-01-01T14:00:00` was read as the local time of whichever
  machine rendered it. It is now read in the `--timezone` zone (default
  `UTC`), and `generate postmortem` warns so you can add `Z` or an offset.
  An impossible date (`2026-02-30`) is now an error instead of being shown
  as written.
- **Times in the postmortem Mermaid timeline keep their colons.** `16:20`
  was rendered as `16-20` and a range as `18-05-18-10Z`; colons are now
  written as Mermaid entity codes and display as `16:20`.
- **A multi-line postmortem timeline event no longer breaks the Markdown
  table**; in Confluence its lines were run together into one paragraph.
- **A multi-line paste at the evidence prompt is kept whole.** Only the first
  line was recorded; the second became the description and the rest were read
  by the step bar, where a line that was a single letter triggered that
  action (skip, abort, run). The same applies to `[n]` notes.
- **A screenshot attached with `[e]` opens from `report.md`.** The report
  pointed at a path under the home directory that Markdown viewers could not
  resolve, and a file name with a space broke the link. The report now links
  to the copy beside it; `run --report <dir>` and `report --output <file>`
  link back to it with a relative path.
- **`[e]` with nothing entered no longer records an empty item** that
  satisfied `evidence.required`, and a path that does not exist is reported
  instead of being stored as text.
- **Typed answers are no longer shown twice** at the note, evidence and other
  line prompts.
- **A variable whose value references another variable now resolves in the
  run, not just in the manual.** A group variable set to an environment
  variable (`CACHE_HOST: cache.${NAMESPACE}.example.com`), or a `with:` value
  set to a group variable, showed and pasted with `[p]` as a literal
  `${NAMESPACE}`, and `[v]` checked `expect` against the literal; the shell
  then expanded it to an empty string. Manuals resolved the same chain only
  when the variables happened to be declared in the right order. Every
  engine now follows chains to the end, in any order; unknown names
  (`${HOME}`) and cycles are left as written.
- **Chained variables also resolve inside reusable files, loops and every
  manual format.** A reusable file's own default that references another
  default (`PORT: ${PORT_BASE}1`), a `with:` value that references another
  `with:` value, and a `foreach` value that references a common variable
  stayed literal everywhere. With `--env --resolve-vars`, the Confluence, ADF
  and HTML manuals now resolve step names, operation rollback names, the
  description and the environments table like the Markdown manual does.
- A sidecar capture whose tmux pane no longer exists no longer latches onto
  another tmux session's pane. tmux answers a query for an unknown pane with
  empty fields instead of an error, and the empty answer was then read as
  "the current pane": the pane name shown and the capture re-attach could
  land on an unrelated session.
- `validate` warns when a variable's value references a name that no layer
  defines (`cache.${NAMESPCE}.example.com`), and no longer reports a step's
  own `variables:` as undefined.
- `report merge` refuses sessions of different groups or environments. It
  merges steps by position, so two groups were blended into one report that
  claimed every step was completed.

### Added

- **Groups: several near-identical runbooks in one file.** Declare `groups:`
  at the top level (each with its own `variables`) and put `groups: [name]` on
  the steps, `uses:` entries or rollback steps that only some groups have.
  `--group <name>` selects one on `validate`, `generate manual|docs|schedule`,
  `diff` and `run`; `generate manual --all-groups --output-dir <dir>` writes
  `<dir>/<group>/<file>.md` for every group. An operation with groups needs a
  group on every command except `validate`, which checks them all. See
  `docs/groups.md` and `examples/deployment-with-groups.yaml`.
- A run now records which runbook it was. `report.md` starts its summary with
  `Operation`, `Environment` and `Group`, `events.jsonl` has the same fields on
  `session_start`, and `samaritan sessions` lists the group. Before, two groups
  of one file produced reports that could not be told apart.
- `run` and `resume` resolve `${VAR}` in step and rollback names, so the step
  heading and `report.md` read `Deploy web-server`, not `Deploy ${APP}`.
- `[t]` pane picker lists named windows as `session:windowName.pane` (with the
  pane id) and checks your answer against the panes as they are when you
  answer: a number picks the pane by id, a pane that closed meanwhile re-lists
  with a warning, `r` refreshes. Names and ids can be typed too.
- `[y]` on a long command that goes quiet without returning to the prompt (a
  polling loop's `sleep` behind ssh) prints `may still be running` instead of
  `Finished`, and a failed check then reads `⏳ Command may still be running —
  output not final yet.` with `v=re-verify` first and no `y=re-run`.
- `[e]` on a step with no new pane output captures the pane screen, so a
  "record the result" step needs one key instead of retyping what is on screen.
  While required evidence is missing, `e evidence` is shown on the step bar and
  the gate line says `press [e] then ↵ to capture the pane output`.
- The first sidecar step with a pane prints the `p → y → ↵` flow once.
- Sidecar failed-verify prompt: `y=re-run` pastes the command again, presses
  the guarded Enter, waits and re-verifies — one key per attempt. The prompt is
  now single-key.
- Sidecar `↵` with nothing pasted or run in the attached pane since the step
  started asks `Mark done anyway?` (catches a stray Enter after a verify pass).
  `y` is logged as `done_without_run` and noted on the step in `report.md`.
- `[b]`/`[j]` accept the manual's step number (`2.7`) or part of the step name.
- `validate` warns (`expect-lint:`) when a `contains`/`any_line_contains` value
  also appears in the step's command, or is a bare short number.

### Fixed

- An attached pane stays attached when tmux renumbers the window. Before,
  closing an earlier pane in the window made `[p]` paste into whichever pane
  took the old position, including samaritan's own.
- The `[t]` picker listed no panes on tmux 3.4 (tmux prints TAB as `_` in
  `list-panes` output) and always asked for a raw target.
- Failed-verify prompt: Enter no longer reads `stop`. In `[v]` it always went
  back to the step bar and now says so (`Enter=back to step`). In non-sidecar
  `automatic` mode, where it stopped the run, stopping now takes `q`.
- Evidence captured from the pane is stored without terminal colour codes.
- `[v]` on a step without `expect` (and other keys that do not apply to the
  step, such as `[p]` without a command) no longer marks the step done.
- `validate --strict` counts `evidence.required` on sub-steps before warning
  `No steps require evidence collection`.

### Breaking Changes

- **Removed the deprecated flat evidence fields `evidence_required` and
  `evidence_types`.** These were superseded by the nested `evidence:` object and
  are no longer parsed, validated, or rendered. The parser now throws a clear
  migration error if either field appears in a step (or rollback step).

  **Migration** — replace:

  ```yaml
  - name: Deploy
    command: kubectl apply -f deployment.yaml
    evidence_required: true
    evidence_types: [command_output]
  ```

  with the nested form:

  ```yaml
  - name: Deploy
    command: kubectl apply -f deployment.yaml
    evidence:
      required: true
      types: [command_output]
  ```

  All bundled examples, fixtures, and the `init`/`create` scaffolding templates
  already use the nested form.

### Added

- **Configurable tmux session name — `run.tmux_session`.** Names the tmux
  session holding the `sessions:` windows (default `samaritan-${SESSION_ID}`).
  `${VAR}` resolves at run time, with built-ins `${ENV}`, `${SESSION_ID}` and
  `${OPERATION_ID}` — e.g. `${TICKET}-${ENV}` → `OPS-0000-staging`, so an staging
  command can't be pasted into a DEV pane. An unresolved variable stops `run` /
  `resume` before anything starts.
- **Reuse of an existing tmux session with that name.** Instead of spawning a
  duplicate, samaritan adopts the windows named after `sessions:` keys as-is
  (it types nothing into them, not even `ssh`), adds any missing ones, and never
  kills a session it did not create. `resume` after `Ctrl+C` re-adopts the
  run's own session.
- **`run.default_session`** — the `sessions:` key for steps and rollback steps
  with no `session:`, so `[p]` and `[v]` work for them. Run-time only;
  manuals are unchanged. `validate` errors when it names an undeclared session.

### Fixed

- `run --var KEY=VALUE` was silently ignored (Commander stored it as
  `options.var`, the runner read `options.variables`).
- The `[t]` pane picker listed no panes on tmux 3.4+: tmux rewrites a TAB in
  `-F` output to `_`, so the tab-separated rows never parsed.
- Spawned windows are addressed by stable pane id instead of `<session>:<i>.0`,
  which broke under a `base-index 1` tmux config.
