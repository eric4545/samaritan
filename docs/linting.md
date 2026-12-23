# Linting

`samaritan validate` answers **"can this operation run?"**: the schema, the
variables, the step references. `samaritan lint` answers **"should it be
written this way?"**. It checks each operation against named rules, each with
a severity your team can change and a tier that says how sure the rule is.

```bash
samaritan lint ops/release.yaml               # one file
samaritan lint ops/*.yaml --max-warnings 0    # CI: fail on any finding
samaritan lint ops/release.yaml --strict      # the strict profile
samaritan lint ops/release.yaml --format json # for tooling
samaritan lint --list-rules                   # every rule, its levels and tier
```

```text
ops/release.yaml
  19:7                  error    shell/exit-verbs    step "Clean up" (line 2): `exit` ends the operation shell; fail with a non-zero command (`false`) or move the logic into a `script:`
  43:14                 warning  git/protected-push  step "Push release": `git push` targets protected branch 'main'
  common/steps.yaml:6:5 error    aws/no-pager        step "Describe": `aws cloudformation describe-stacks` without `--no-cli-pager` opens a pager in the pane and waits for `q`

✖ 3 problems (2 errors, 1 warning)
```

Each finding has a position: `line:column` in the operation file, or
`file:line:column` when the step comes from a `uses:` file (a remote one
included: the copy the parser fetched is used, never fetched again). A step expanded
from `foreach` / `matrix` points at the entry you wrote.

## Exit codes

| Exit | Meaning |
| --- | --- |
| `0` | No error-severity findings. Warnings may be present. |
| `1` | At least one error-severity finding, or more warnings than `--max-warnings`. |
| `2` | A file could not be linted: not found, does not parse, its lint config is invalid, or a rule crashed on it (`rule <id> failed: …`). The other files are still linted and reported. Bad usage (`--format xml`, `--max-warnings -1`, no file) also exits `2`. |

When `shell/shellcheck` is on but shellcheck is not installed, the file gets a
`notice` and the rule is skipped; the exit code does not change.

`--format json` follows
[`src/schemas/lint-report.schema.json`](https://github.com/eric4545/samaritan/blob/main/src/schemas/lint-report.schema.json):
keys are added, never removed or renamed.

## What the rules look at

There are three families of rules, checks on step prose, plus the
checks `validate` already did, now under rule ids. The full list, generated from the code, is on
[Lint rules](/reference/lint-rules).

| Family | Looks at | Examples |
| --- | --- | --- |
| The command itself | One step's `command`, parsed | `shell/exit-verbs`, `shell/errexit`, `tmux/kill-commands`, `git/protected-push`, `aws/no-pager`, `cmd/banned` |
| Between steps | The steps in run order, per environment | `flow/forward-var`, `flow/unproduced-capture`, `flow/session-undeclared`, `flow/when-undeclared`, `flow/mutate-without-verify` |
| `expect` vs the command | The check against the output the command declares | `expect/json-shape`, `expect/contains-vs-matches`, `expect/multiline-contains` |
| The instruction prose | Each step's `instruction` text, line by line | `instruction/vague-decision` |
| The team's terms | Each step's `name`, `instruction` and `description`, against `lint.glossary` | `style/terminology` |
| Existing checks | What `validate` reported before `lint` existed | `expect/invalid-regex`, `deps/cycle`, `steps/duplicate-id`, `vars/undefined` |
| Fields that do nothing | Keys the parser accepts but nothing reads | `schema/unknown-key`, `compat/unused-field`, `compat/discarded-verify`, `compat/common-variables` (opt-in) |

Rules read the steps, sub-steps, each step's `variants.<env>` (its command
and its rollback list, reported as `<step> [variants.<env>]`), each step's
`rollback` and the operation's `rollback.steps`. A `script:` file runs in a child shell, so `exit` or
`set -e` there is normal error handling: scripts go to shellcheck
(`validate --lint`, or the `shell/shellcheck` rule), not to the command rules.

`schema/unknown-key` warns about a top-level key samaritan does not read:
a typo such as `rolback:` or `variabels:` used to pass `validate` and silently
drop the rollback plan or the variables. It suggests the key you probably
meant (`did you mean \`rollback\`?`). Keys starting with `x-` are allowed, for
a block that only holds YAML anchors or notes (`x-anchors:`).

`compat/unused-field` warns about step fields that are accepted but change
nothing: `retry:` on a step (samaritan never re-runs a command; to poll until a
check passes, use `expect.retry`), `manual_override`, `manual_instructions`,
and every `approval` key other than `required` (`approvers`, `timeout`, …;
name the approver in `reviewer:`), plus any key on a `uses:` entry other than
`with`, `when`, `groups` and its label (`if:`, `needs:`, `pic:`, a typo such as
`wehn:`), plus the top-level `tags`, `matrix`,
`reporting` and `last_executed`, which the parser stores and nothing uses (to
repeat steps per region, use a step `foreach: { matrix: … }`). Your file stays valid; the warning says
what to write instead. `compat/common-variables` (off unless you use
`samaritan:strict` or `samaritan:all`) suggests renaming `common_variables:` to
`variables:`, the same thing under one name.

### How a command is read

The command is parsed, not searched as text:

- `&&`, `||`, `|`, `;` and each new line start a new command; a `\` at the end
  of a line continues it. `# comments` are dropped.
- Commands inside `$( … )` are checked too, also inside double quotes.
- Leading `NAME=value` assignments, redirects (`2>&1`), and wrappers (`sudo`,
  `env`, `exec`, `timeout`, …) are separated from the command they apply to.
- `--flag=value` is split, and for tools that allow it `-Av` means `-A -v`.
  Global options are skipped with their values (`git -C dir push`).
- Nothing is expanded: `$VAR`, `${VAR}` and `${VAR:?msg}` stay literal, so
  the result is the same on every machine and in every directory.

Syntax the parser cannot analyse is reported as `analysis/unsupported`
(heredoc, process substitution `<( )`, backticks, `case`, function
definitions), never skipped silently. Lines after a heredoc's `<<` are not
checked. `echo git push origin HEAD:main` is an `echo`, not a push.

### Instructions that leave the decision to the operator

`instruction/vague-decision` (tier 3, a warning by default, an error under
`--strict` and `samaritan:all`) reads each step's `instruction`, line by line,
for wording that hands the operator a run-time decision with no condition and
no action: the manual reads as if a check exists, but nothing says when or
what to do.

| Flagged | Why |
| --- | --- |
| `consider pausing` / `consider stopping` / `consider aborting` | No condition that decides it. |
| `surface them` | No destination. `surface them to <channel>` names one and passes. |
| `as needed` / `as appropriate` / `if necessary` | Only on a line that also names an action (`retry`, `re-run`, `restart`, `roll back`, `scale`, `escalate`, …): `retry as needed` says neither how often nor when to stop. |

Write the condition and the action instead:

```yaml
instruction: |
  If 5xx responses exceed 1% after the switch, ask the web-server owners to redeploy.
  STOP if 5xx continues for 5 minutes.
```

Only `instruction` is read: `description`, `command` and `expect` are not.
Lines inside a ``` or `~~~` fence (text the operator pastes as written) and
`inline code` are skipped. Each `variants.<env>` instruction, sub-step and
rollback step is checked like any step. Add your team's phrases with
`lint.vague_phrases` (literal, case-insensitive, whole words). Silence one
finding with `# samaritan-lint-disable-next-line instruction/vague-decision`
above `instruction:`.

### One term per concept: the team glossary

`style/terminology` (tier 3, a warning, also in `validate`, which never changes
its exit code) flags a word your team has agreed to replace. The vocabulary is
yours: list each wrong term and its replacement under `lint.glossary`.

```yaml
lint:
  glossary:
    revert: rollback
    undo: rollback
    "roll back": rollback
```

```yaml
steps:
  - name: Revert traffic
    type: manual
    description: A revert takes one minute.
    instruction: Run the rollback if 5xx exceeds 1%.
```

```text
  8:5   warning  style/terminology  step "Revert traffic": "Revert" → "rollback" (team glossary)
  10:5  warning  style/terminology  step "Revert traffic" (description): "revert" → "rollback" (team glossary)
```

When a runbook says "revert the change" in one step and "run the rollback" in
the next, the operator cannot tell whether those are the same action. The rule
reads the prose a manual renders: each step's `name`, `instruction` and
`description`, and the same fields of every sub-step, `variants.<env>` entry
and rollback step (a step's `rollback` and the operation's `rollback.steps`).
It does not read `command` or `expect`, `inline code`, or lines inside a
``` or `~~~` fence, so `git revert HEAD` in a paste block is fine.

A key matches literally, in any case, across any whitespace, as whole words:
`revert` does not match `reverted`. Add the inflections you want flagged as
their own keys. The replacement is printed as written, so a longer reason fits
there (`revert: rollback (revert means git revert only)`). Without a
`glossary` the rule reports nothing. Silence one finding with
`# samaritan-lint-disable-next-line style/terminology` above the field, for
example when the text quotes a vendor UI button.

### Between steps

These rules walk the steps in the order a run takes them (a parent before its
sub-steps) and, where it matters, once per environment, using `when:`:

- `flow/forward-var`: a `${NAME}` used before the step whose `capture:` sets it.
- `flow/unproduced-capture`: `expect.equals_captured` naming a capture no step
  makes, or a capture whose only producer does not run in an environment where
  the reader does (reported as "may not execute in 'production'").
- `flow/capture-group-oob`: a `capture:` that can never set its variable
  (`group: 2` on a pattern with one group, a pattern that does not compile).
- `flow/session-undeclared`: a `session:` (after `${VAR}` resolution per
  environment) that is not under `sessions:`.
- `flow/when-undeclared`: a `when:` naming an environment that is not under
  `environments:` (a typo such as `prod` for `production`). A step whose
  `when:` names only undeclared environments runs nowhere; every manual shows
  it as a one-line "not in this environment" entry.
  On a `uses:` entry of the operation file it is an error in every command;
  this rule reports the ones in shared files.
- `flow/uses-leaves-out`: a `uses:` entry whose `when:` shares no environment
  with a step of the file, so that step is not added, or that leaves no step
  running in a declared environment.
- `flow/mutate-without-verify` and `flow/no-rollback-on-mutate` (tier 3): a
  step that changes state (`kubectl apply`, `aws … create-`, `git push`,
  `systemctl restart`, …) with no check on it or the next step, or with no
  rollback anywhere.
- `flow/read-without-verify` (tier 3, opt-in; a warning under `samaritan:strict`
  and `samaritan:all`): a step whose commands only read state (`kubectl get`,
  `aws … describe-*`, `cat`) with nothing that checks what they print, no
  `expect`, `confirm`, `capture` or required evidence. A step that changes
  state is left to `flow/mutate-without-verify`, so a step gets one finding,
  never two. Output redirected to a file and `type: approval` steps count as
  checked; a command no tool profile calls a read (`./check.sh`) is not
  reported.
- `flow/duplicate-command` (tier 3): a command an earlier step already ran,
  with the same `expect`, when nothing in between could change what it shows.
  It also reports a variable derived again (`NAME=$(read)`) and names the
  step to list in `needs:` instead.
  See [Checks from review feedback](#checks-from-review-feedback).

### Read back what you changed

`flow/read-back` (opt-in, tier 3) asks for proof that a change landed: a
command that changes a named resource must be followed, later in the same step
or in the next one, by a command that **reads that same resource**. An
`expect` on the change itself does not count: it checks what the command
printed ("created"), not the resource.

```yaml
- name: Create the deployment
  command: kubectl -n web create deployment web-server --image=nginx:1.27
  expect: { contains: created }       # checks the message, not the deployment
- name: Check it
  command: kubectl -n web get pods    # flow/read-back: pods are another resource
```

Reading `kubectl -n web rollout status deployment/web-server` in the second
step makes it pass. How lint decides two commands are about the same
resource:

| The text says | Result |
| --- | --- |
| Same kind and name: `create deployment web-server` → `get deploy/web-server` (`deploy`, `deployments`, `deployment.apps` are one kind) | read back |
| A listing of the kind: `kubectl get deploy`, `helm list` | read back |
| Different identifier options for one name: `create-secret --name x` → `describe-secret --secret-id x` | read back (aws: same service, same value) |
| A directory or prefix above the path: `sed -i … /etc/web/app.conf` → `ls -l /etc/web` | read back |
| Another kind or name: `get pods`, `get deploy api-gateway` | **not** read back |
| The same `-n` / `--context` / `--region` / `--profile` option with another value | **not** read back |
| A variable on one side only (`deploy/${APP}` vs `deploy/web-server`), a scope option on one side only, `kubectl get all` | cannot tell: passes |
| The change names nothing (`kubectl apply -f web.yaml`, `git push` with no ref) | not checked (`flow/mutate-without-verify` still is) |

It is checked once per environment: a read whose step has `when: [staging]`
does not read back a change that also runs in production ("reads it back in
'production'"), and `variants.<env>` commands are used where they apply.

Rollback entries are checked the same way, inside their own list: a change in
a rollback entry must be read back in that entry or the next entry of the
same list (a step's `rollback:`, or the operation's `rollback.steps`). A
forward step, or another step's rollback, does not read it back: the
rollback runs instead of them.

```yaml
rollback:
  - command: kubectl rollout undo deployment/web-server
  - command: kubectl rollout status deployment/web-server   # reads it back
```
Built in: `kubectl` (get, describe, wait, rollout status), `helm` (status,
get, list), `aws` (describe-, get-, list-, head-, wait, `s3 ls`), `systemctl`
and `service` (status, is-active, …), `git push` (ls-remote, log of the
pushed ref: a bare `git log` reads `HEAD`, not the remote), `crontab`
(`-l`), and file changes by `sed -i`, `mv`, `chmod`, `chown` (ls, cat, grep,
stat, diff, sha256sum, …). Removing a file (`rm`) needs no read-back. Teach
it your own tools with `reads` and `resources` under `lint.tools` (below).

`shell/secret-printed` (opt-in, tier 2) is the other half of reading a secret
back: `aws secretsmanager get-secret-value`, `aws ssm get-parameter
--with-decryption` and `kubectl get secret … -o yaml|json|jsonpath` print the
value into the pane, the captured evidence and `report.md`. Compare it
instead: pipe it into a digest (`| sha256sum`), `grep -q` or `wc`, capture it
with `X=$( … )`, redirect it to a file, or read the metadata
(`describe-secret`, `kubectl get secret web-db` without `-o`).

### Undo what the run set up

Three more opt-in rules check that a run leaves things as it found them.
Each is checked per environment, like `flow/read-back`, and matches the two
halves on the same resource when both name one (`cordon node-1` is not
released by `uncordon node-2`). When the text cannot compare them (`$WORK`
against `/tmp/other`, `kill %1`), the undo counts.

`flow/cleanup` (error under `samaritan:all`) flags something set up for the
run that nothing removes, later in the run or in **any** rollback:

| Set up | Undone by |
| --- | --- |
| `TMP=$(mktemp -d)` | `rm -rf "$TMP"` (`${TMP}` is the same variable) |
| `kubectl run debug --image=busybox` (without `--rm`) | `kubectl delete pod debug` |
| `kubectl port-forward svc/web 8080:80 &` (in the background) | `kill` / `pkill` |
| `aws ec2 authorize-security-group-ingress` / `-egress` | `aws ec2 revoke-security-group-ingress` / `-egress` on the same group |
| `aws iam create-access-key` | `aws iam delete-access-key` for the same user |
| `ID=$(amtool silence add …)` | `amtool silence expire "$ID"` |

`flow/hold-release` (error under `samaritan:all`) flags something paused that
nothing resumes:

| Hold | Release |
| --- | --- |
| `kubectl cordon` / `drain` | `kubectl uncordon` (same node) |
| `kubectl rollout pause` | `kubectl rollout resume` |
| `aws autoscaling suspend-processes` / `enter-standby` | `resume-processes` / `exit-standby` |
| `aws elbv2 deregister-targets` | `aws elbv2 register-targets` |
| `systemctl stop` / `disable` / `mask` (also `service … stop`) | `start` or `restart` / `enable` / `unmask` |
| `mysql -e 'SET GLOBAL read_only = ON'` | `… read_only = OFF` |
| `crontab -r` | `crontab <file>` |

A release in a rollback is enough: an abort after the hold runs it. So is a
`trap '<undo>' EXIT` (or `INT`, `TERM`, …) set in the same step, before or
after the set-up, or later: lint reads the handler as commands
(`trap 'rm -rf "$WORK"' EXIT` cleans up `WORK=$(mktemp -d)`). In an inline
`command:` that trap only runs when the operation shell exits, which
`shell/errexit` reports separately. If you
leave something in place on purpose, say so once for the team with
`keep: true` (see `pairs` below), or for one step with
`# samaritan-lint-disable-next-line flow/cleanup -- <why>`.

`flow/restore-original` (warning under `samaritan:all`) flags a value put
back by hand when nothing recorded the old one:

```yaml
- name: Pause the worker
  command: kubectl -n batch scale deployment/batch-worker --replicas=0
- name: Resume the worker
  command: kubectl -n batch scale deployment/batch-worker --replicas=3   # was it 3?
```

Record it first with a read of the same resource, before the change: save it
to a file (`kubectl get deployment/batch-worker -o yaml > before.yaml`), keep
the read as required evidence, or `capture:` it and put back `${NAME}`. A
capture the restore does not use is not enough: the message names it ("step
"Record replicas" captured it as `${REPLICAS}`: put that back instead"). A
later set counts as a restore when it is in a rollback, or when the first set
turned the thing off (`0`, `false`, `off`); `--replicas=3` then `6` then `10`
is a rollout, not a restore. Built in: `kubectl scale --replicas`, `kubectl
set image|env`, `aws autoscaling update-auto-scaling-group`
(`--desired-capacity`, `--min-size`, `--max-size`), `aws ecs update-service
--desired-count`.

`examples/lint/paired-actions/` has two operations that pass all five rules,
and lists in each file how to break them.

The opt-in ordering rules match identifiers where the command writes them: a
snapshot counts as the backup only for the resource it names
(`--db-instance-identifier web-db`), a `wait` only for its `--stack-name`, an
`aws sts get-caller-identity` only in the same `session:`. Where a command
names no identifier, any matching step counts.

### Checks from review feedback

These rules come from what reviewers keep asking for on operation manuals.
Each looks at the parsed commands and the tool profiles, so a team teaches
them its own CLI with `lint.tools`, never by changing the rule.

| Rule | Reports | Passes |
| --- | --- | --- |
| `flow/duplicate-command` | `kubectl get pods -n web` in two steps in a row, same `expect`; `ACTIVE_COLOR=$(kubectl get service web …)` in two steps of one session with only reads between | the second read after a change (`kubectl scale`), a `sleep`, a step done by hand, or with another `expect`; `foreach` items (each step's `${VAR}`s are put in first); a derivation in another `session:` or another copy of a `uses:` file |
| `expect/verb-token` | `update-stack`, then `describe-stacks` expecting `CREATE_COMPLETE` | the status the change ends in (`UPDATE_COMPLETE`), another stack, a `not_contains` check, a command with no known status |
| `cmd/unknown-option` | `aws ec2 describe-instances --filter …` (did you mean `--filters`?) | a valid or global option (`--region`, `--query`, `--no-cli-pager`), `--no-x` for a known `--x`, an operation with no option list |
| `shell/secret-printed` | `cat /etc/app/credentials.env`, `tail ~/.ssh/id_ed25519`, `grep PASSWORD secrets.yaml` | `sha256sum`, `grep -q`, `ls -l` of the same file, `\| sha256sum`, `> file`, `X=$(cat …)`, `cat ca.pem` |
| `flow/read-without-verify` (opt-in) | `kubectl get pods` with no check | any `expect`, `confirm`, `capture` or required evidence |

`flow/duplicate-command` compares the parsed command, so option order does
not matter. Only reads in between keep two commands "the same moment"; any
other command (a change, a `sleep`, an unknown script) or a step with no
command resets it.

**Derivations.** A step that sets a variable from a read
(`ACTIVE_COLOR=$(kubectl get service web …) && echo "${ACTIVE_COLOR:?}"`) is
compared with the earlier derivations of the same variable in the same
`session:`. Commands between them that only print or test (`echo`,
`printf`, `jq`: the profiles' `inert` verbs) do not count. A change counts
unless it is by the same tool to another resource of the same kind
(`kubectl patch service api` between two reads of `service web`): kinds are
related (a deployment owns pods, `helm` changes services). The fix is one
derivation step and `needs:` on the steps that use the variable (see
[`needs`](operation-yaml.md#step-dependencies-needs)): `run` walks that step first when it has not
run, so the variable is set in the pane. The message names the step to
list, or says to remove the copy when the step already needs it. Two uses
of one `uses:` file each keep their own derivation and are not compared.

A repeat on purpose goes in the rule's `allow` option. Since derivations
move to `needs`, `allow` is for checks repeated on purpose, such as an
identity check at a phase boundary:

```yaml
lint:
  rules:
    flow/duplicate-command: [warn, { allow: ['aws sts get-caller-identity'] }]
```

`expect/verb-token` takes the nearest earlier change of the same tool on the
same resource (or the step's own) and reads the status that change ends in
from the tool profile's `outcomes`. Built in: CloudFormation stacks
(`create-stack` → `CREATE_COMPLETE`, `update-stack` → `UPDATE_COMPLETE`,
`delete-stack` → `DELETE_COMPLETE`, `deploy` → either), RDS (`stop-db-instance`
→ `stopped`, `start-db-instance` → `available`, …), ElastiCache and ECS
services. A status is a whole word, case sensitive: `UPDATE_ROLLBACK_COMPLETE`
is not `UPDATE_COMPLETE`. Statuses of other families never count, so an RDS
`available` after a CloudFormation change is not compared.

`cmd/unknown-option` checks only invocations whose complete option list a
profile gives (`known_options`). Built in for a few `aws` reads whose
parameters have been stable for years (`sts get-caller-identity`,
`ec2 describe-instances`, `cloudformation describe-stacks`, `ssm get-parameter`,
…), plus the AWS CLI's global options. An operation with no list is not
checked: no data, no finding. Lists go stale as a CLI grows; add yours from
`<tool> <command> --help`, and suppress a finding the list is wrong about.

`shell/secret-printed` reports a program that prints a file (`cat`, `head`,
`tail`, `less`, `base64`, `xxd`, `grep` without `-q`/`-c`/`-l`, …: tool-profile
`shows_content`) when the file's path matches a secret pattern. The defaults
are `*credentials*`, `*secret*`, `.env`, `*.env`, `*.key`, `*.p12`, `*.pfx`,
`*.jks`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `.netrc`, `.pgpass`,
`.my.cnf` and `/etc/shadow`; not `*.pem`, which is also every public
certificate. A pattern without `/` matches the file name, `**` spans
directories, case is ignored. Add, drop or replace patterns with the rule's
options:

```yaml
lint:
  rules:
    shell/secret-printed:
      - warn
      - paths: ['*.vault']                  # added to the defaults
        ignore_paths: ['/etc/ssl/certs/*']  # never counts
        # default_paths: false              # only your own patterns
```

`examples/lint/review-checks/` has an operation that passes all of these
under its `samaritan.config.yaml`, and lists how to break it for each rule.

### Checks that pass for the wrong reason

Four checks for steps that look verified but are not, or that need input
the run does not record. `examples/lint/weak-checks/` passes all four under
its `samaritan.config.yaml`, and says the one-line change that breaks each.

| Rule | Reports | Passes |
| --- | --- | --- |
| `vars/shell-assigned` (on) | `SNAP_ID=$(./snapshot.sh create)`, then `./snapshot.sh wait ${SNAP_ID}` | `$SNAP_ID` (the shell's value), `REGION=eu-west-1 ./sync.sh` (a prefix assignment for that command only), `export REGION=${REGION}` |
| `shell/interactive-prompt` (on) | `read -p "Continue? " ans`, `read -s PW`, the same inside `bash -c '…'`, a team tool listed under `prompts` | stdin from a pipe, a file or a here-string (`<<< yes`), a plain `read -r line` |
| `expect/common-word` (opt-in) | `contains: active`, `any_line_contains: Ready`, `expect: ok` | an id or a whole status line, `equals`, `matches`, `not_contains`, a word the command itself prints (that is `expect/token-from-command`) |
| `flow/mutate-without-verify` with `{ confirm: with-result }` | `kubectl apply` checked only by `confirm: "Did it apply?"` | a confirm with `result: required`, an `expect`, required evidence |

**`${NAME}` is SAMARITAN's, `$NAME` is the shell's.** SAMARITAN puts a
value in every `${NAME}` before the command reaches the pane: the declared
one, or the one `run` asks for at the start. A value the shell assigns in an
earlier step never gets there, on every run, not only after a `resume`
(`run --dry-run` prints the command with the declared value in place).
`vars/shell-assigned` names the step that assigns it. Write `$NAME` to use
the shell's value, and remember that it lives in that shell only: another
pane or a `resume` in a new shell starts without it. For an undeclared
`${NAME}` it replaces `vars/undefined`, whose advice (declare it) would not
help.

**A prompt the sidecar cannot answer.** In sidecar mode the operator's keys
go to the sidecar, and `[y]` sends the command: the answer to a script's own
`Continue? [y/n]` has to be typed in the pane, and the run does not record
it. `shell/interactive-prompt` reports what lint can see in the step's
`command` (prompts inside a `script:` file are shellcheck's). Teach it your
own tools with `prompts` in [`tools`](#teaching-lint-about-a-tool-tools):

```yaml
lint:
  tools:
    - binaries: [web-deploy.sh]
      prompts: [{ without_option: --yes }]   # asks "Proceed? [y/N]" without --yes
```

**One common word.** `contains: active` is a substring check, so it also
passes on `inactive` and on `not active`. `expect/common-word` is opt-in
(a warning under `samaritan:strict` and `samaritan:all`). It ships a short
list (`active`, `available`, `complete`, `created`, `deleted`, `enabled`,
`error`, `ok`, `ready`, `running`, `success`, `valid` and their opposites);
`words` adds yours and `allow` takes built-in ones out:

```yaml
lint:
  rules:
    expect/common-word: [warn, { words: [Healthy], allow: [ok] }]
```

**A bare `confirm`.** By default `flow/mutate-without-verify` counts any
`confirm` as the check on a change. With `{ confirm: with-result }` it
counts one only when it has `result: required`: a bare confirm records that
someone answered, not what the change did.

```yaml
lint:
  rules:
    flow/mutate-without-verify: [warn, { confirm: with-result }]
```

## Tiers: how sure a rule is

Config can change a rule's severity, never its tier.

| Tier | Claim | Examples |
| --- | --- | --- |
| 1 | The shape is in the procedure, exactly. Whether that is a defect may be team policy. | `shell/exit-verbs`, `flow/capture-group-oob`, `cmd/banned` |
| 2 | A reliable signal from an analysis with known gaps. | `var/colon-unresolved`, `analysis/unsupported`, `vars/undefined` |
| 3 | A heuristic: the pattern is present. A review tripwire, not a verdict. | `git/protected-push`, `flow/mutate-without-verify`, `expect/json-shape` |

A clean `lint` means no finding from the enabled rules. It does not mean the
operation cannot fail.

## Suppressing a finding

Put a comment above the field (or the step) in the YAML:

```yaml
steps:
  - name: Fast-forward the release branch
    type: manual
    # samaritan-lint-disable-next-line git/protected-push -- approved release path
    command: git push origin v1.4.0:refs/heads/release

  # samaritan-lint-disable shell/exit-verbs
  - name: Legacy cleanup            # the whole step, its sub-steps included
    type: manual
    command: exit 0

  - name: One line
    type: manual
    command: aws s3 ls # samaritan-lint-disable-line aws/no-pager
```

| Comment | Applies to |
| --- | --- |
| `# samaritan-lint-disable-next-line <rule> …` | The next line: put it above the field's key (`command:`, `expect:`, …). |
| `# samaritan-lint-disable <rule> …` | The YAML block below it: above a step's `-`, that step with its sub-steps and rollback. At the top of the file, the whole file. |
| `# samaritan-lint-disable-line <rule> …` | Its own line (a comment at the end of the line). |

- Several rules: separate them with spaces or commas. No rule: every rule.
- Text after `--` is a reason for reviewers and is ignored.
- A `#` line inside a `command: |` block is shell, not a directive: put the
  comment above `command:`.
- A comment in a `uses:` file applies to findings in that file.
- A directive naming a rule that does not exist is reported as
  `lint/invalid-directive`.

`validate` honours the same comments.

## shellcheck and SAMARITAN placeholders

`validate --lint` (and the `shell/shellcheck` rule) run shellcheck on each
inline command with SAMARITAN's `${NAME}` placeholders replaced by
underscores of the same length: SAMARITAN substitutes them before the shell
sees the command, so `rm -rf ${DIR}` is not an unquoted variable. Shell
syntax (`$X`, `${X:?}`, `${X%.txt}`) is kept. For inline commands these
codes are not reported: SC2154 (a variable set by an earlier step runs in the
same shell), SC2050, SC2194, SC2157, SC2043 (a masked placeholder reads as a
constant) and SC1091. `script:` files are checked as they are.

## What `validate` shows

`validate` runs every enabled rule that it did not already have, and prints
the findings as warnings, prefixed `lint [<rule id>] (line:col):` (with
`[<environments>]` after the rule id when a finding holds in only some
environments). They never
fail `validate` and never change its exit code, even under `--strict`. Rules
your config turns `off` stay off there too. A broken `lint:` section is
reported as `lint config ignored: …` and the defaults are used. A rule that crashes is reported as
`lint skipped: rule <id> failed: …`, a warning, never an error.

## Team config: `samaritan.config.yaml`

`lint` and `validate` read the nearest `samaritan.config.yaml` at or above the
operation file. The global `--config <path>` option, when you give it, is used
instead. Only the `lint:` section matters here:

```yaml
lint:
  extends: [samaritan:recommended, ./presets/ops-team.yaml]

  rules:                         # off | warn | warning | error (or 0 | 1 | 2)
    git/protected-push: error
    analysis/unsupported: off
    flow/duplicate-command: [warn, { allow: ['aws sts get-caller-identity'] }]

  protected_branches: [main, release]   # git/protected-push (default: main, master)

  banned:                        # → cmd/banned
    - pattern: 'git add -A'
      message: stage explicit paths
    - pattern: 'AWS_PAGER='      # matches the assignment, any value
      message: use --no-cli-pager instead
    - pattern: 'sleep *'
      loop: outside              # a loop's `sleep` is its tick, not a wait
      message: wait for the state (aws … wait, a status poll), not a fixed time

  required:                      # → cmd/required-flag
    - pattern: 'kubectl *'
      flags: ['--context']
      message: name the cluster explicitly

  identities: [alice, bob]       # style/hardcoded-identity
  known_binaries: [web-ctl]      # cmd/unknown-binary
  aws_sessions: [ops]            # flow/aws-local-session
  aws_create_allowlist: [create-topic]   # aws/cli-create-managed
  vague_phrases: [use your judgement]    # instruction/vague-decision
  glossary:                      # style/terminology: wrong term → replacement
    revert: rollback
```

An unknown key, an unknown rule id or preset, a severity other than `off` /
`warn` / `warning` / `error` / `0` / `1` / `2`, options for a rule that takes
none or that do not fit the rule's schema, an `extends` cycle, or a pattern that is not a single
command, a `glossary` value that is not text, or a blank `vague_phrases` entry
or `glossary` key (it would match every line) is a config error (`lint` exits `2`).

### Presets and `extends`

`extends` applies presets in order, then the file's own keys. A preset is:

| Preset | What it sets |
| --- | --- |
| `samaritan:recommended` | The defaults: what you get without `extends`. |
| `samaritan:strict` | What `validate --strict` tightens, as severities (`expect/redos-prone` → error, `style/hardcoded-env` on, …). `samaritan lint --strict` applies it before your config. |
| `samaritan:all` | Every rule on, the opt-in ones included, at their preset level. |
| `./path/to/preset.yaml` | A local file, relative to the file naming it: a `lint:` section (or the section itself), which may `extends` further. |

`rules` merge (later wins; a later entry that gives only a severity keeps
the options set before it, an entry with options replaces them; the same
holds for `overrides`, below), `banned`, `required` and `vague_phrases` add up,
`glossary` adds up with a later key replacing the same term (any case), and the other lists
(`protected_branches`, `identities`, …) are replaced by the later one. Remote
presets are not supported.

Some rules are off until a preset or your config turns them on: team policy
(`git/explicit-staging`, `git/no-verify`, `tmux/input-injection`,
`aws/region-required`) and ordering heuristics (`flow/sts-before-mutate`,
`flow/backup-before-delete`, `flow/destructive-without-gate`,
`flow/checksum-before-exec`, …). They ship off
on purpose: the defaults apply to every SAMARITAN user, team policy belongs
to the team that sets it, and most of the ordering heuristics are tier 3,
which would bury the exact findings under review tripwires. `extends:
[samaritan:all]` turns them all on at their preset level; a team preset can
pick some. `--list-rules` shows each rule's level by default, under
`samaritan:strict` and under `samaritan:all`.

The session rules (`flow/aws-local-session`, `flow/sts-before-mutate`,
`flow/cwd-lost`) take a step's session the way a run does: its own
`session:`, else the one it inherits (a sub-step from its nearest ancestor, a
rollback entry from the step it rolls back). An `aws` sub-step under a parent
with `session: bastion` is in `bastion`, not in the default pane.

`compat/inherited-session` (opt-in) lists every step with a command that sets
no `session:` and now runs in an inherited one. Before sessions were
inherited, those steps ran in the default pane: turn the rule on once after
upgrading, check each session it names, then write `session:` on the step or
turn the rule off again.

### Rule options

Rules are configured the way ESLint configures them: `id: severity`, or
`id: [severity, ...options]` with the options the rule documents. The
options of each rule, and what they mean, are on
[Lint rules](/reference/lint-rules#rule-options). A rule that takes no
options rejects them, and options are checked against the rule's schema
when the config is read, so a typo fails the run (exit `2`) instead of
being ignored.

```yaml
lint:
  rules:
    shell/secret-printed: [warn, { paths: ['*.vault'] }]
    flow/duplicate-command: [error, { allow: ['kubectl get nodes'] }]
```

### Team rules as data (`step/restricted`)

A team writes its own rules as options of `step/restricted`, the way ESLint
teams use `no-restricted-syntax`: no code, nothing to install, checked like
any other rule (suppression comments, severities, `--format json`). Each
entry picks commands and says what makes them fine:

```yaml
lint:
  rules:
    step/restricted:
      - error
      - command: 'aws cloudformation delete-stack'   # a pattern, as in `banned`
        in: forward                                   # forward | rollback
        message: stacks are deleted by the platform pipeline
      - class: mutating             # read | mutating | backup | deletes-data | secret-read
        in: forward
        unless: [rollback]          # expect | confirm | capture | evidence | rollback
        message: every change carries its own rollback
```

| Key | Meaning |
| --- | --- |
| `command` | A pattern over the parsed command, matched as in `banned` (whole tokens, `*` any one). |
| `class` | What the tool profiles say the command does: `read`, `mutating`, `backup`, `deletes-data`, `secret-read`. With `command`, both must hold. |
| `matches` | A regex tested against the command as it runs in each environment, `${VAR}` filled from that environment (see below). With `command` or `class`, all must hold. |
| `in` | Only `forward` steps or only `rollback` entries. Default both. |
| `loop` | Only commands `inside` or `outside` a `while` / `until` / `for` loop (its condition or body). Default both. |
| `unless` | Step fields that make the command fine: `expect`, `confirm`, `capture`, `evidence` (required evidence), `rollback` (a step-level rollback; a rollback entry counts as one). |
| `message` | What the finding says after the command. |

An entry needs `command`, `class` or `matches`. Without entries the rule
reports nothing.

#### Values that come from the environment (`matches:`)

`command` patterns read the command as written, so a value that lives in an
environment's `variables` (`--parameters url=${PACKAGE_URL}`) is invisible
to them. `matches` is a regex tested against the command **as it runs in
each environment**: `${VAR}` is filled the way a run fills it (common
variables, the environment's, then the step's own `variables`), only for the
environments the step runs in (`when:`; where a `variants.<env>` replaces the
command, the variant's command). Run-time values (`${DATE}`, captures) stay
as written.

The regex sees the command's words joined by one space: the program, its
operands, then each option and its value (`--image example.com/web:1.4.0`).
Quoting and line continuations do not matter.

```yaml
lint:
  rules:
    step/restricted:
      - error
      - command: 'aws ssm send-command'
        matches: ':latest(\s|$)'
        message: deploy a pinned image tag
```

A finding that holds in only some environments names them, before the
message; one that holds in every environment has no tag:

```
  41:7  error    step/restricted  [dev] step "Send the package to the fleet" (line 1): `aws ssm send-command`: deploy a pinned image tag
```

`--format json` gives them as `"environments": ["dev"]`, and `validate`
prints `lint [step/restricted] [dev] (41:7): …`. See
`examples/lint/env-scoped/`.

#### Bans that depend on a loop (`loop:`)

A `banned` entry, like a `step/restricted` entry, can take `loop: outside`
or `loop: inside`. The usual case is `sleep`: a fixed `sleep 30` before a
`describe-stacks` waits for a state and should be `aws … wait` or a status
poll, but in `while sleep 0.2; do …; done` or `until …; do sleep 5; done` the
sleep is the loop's clock. `pattern: 'sleep *'` with `loop: outside` reports
the first and leaves the loops alone, without a suppression comment at each
one. Without `loop:` the ban applies everywhere, as before.

A command is in a loop when it is in the condition or the body of a
`while`, `until`, `for` or `select` (a `$( … )` there too). The list of a
`for` (`for x in $(seq 3)`) and what follows `done` (`done | tee log`) are
not: they run once. Its severity is the rule's: split entries that need another
severity into a preset that sets it differently, or use `cmd/banned`.

### Per-environment rules (`overrides`)

One operation runs in several environments, and a team often wants lint to
say different things in each: a ticket's build is right in `dev` and wrong
in `production`; deleting a namespace is routine in `dev` and an error in
`production`. `overrides` does this the way ESLint's `.eslintrc` `overrides`
does for files, with one more selector, `environments`:

```yaml
lint:
  rules:
    kubectl/delete-ns: off
    step/restricted:
      - error
      - &pinned-build
        command: 'aws ssm send-command'
        matches: '/latest/'
        message: deploy a pinned build

  overrides:
    - environments: [staging, 'prod*']     # globs over environment names
      rules:
        kubectl/delete-ns: error           # severity only
        step/restricted:
          - error
          - *pinned-build                  # options replace: repeat what you keep
          - command: 'aws ssm send-command'
            matches: 's3://[^ ]*/tickets/'
            message: staging and production deploy the shared release zip

    - environments: [dev]
      rules:
        step/restricted:
          - error
          - *pinned-build
          - command: 'aws ssm send-command'
            matches: 's3://[^ ]*/releases/shared/'
            message: dev deploys the ticket's build, not the shared release
```

| ESLint `.eslintrc` | SAMARITAN `lint:` | |
| --- | --- | --- |
| `overrides: [ … ]` | `overrides: [ … ]` | Same |
| `files: ['src/**']` | `files: ['ops/web/**']` | Same: operation files, relative to the config file that declares the override; a glob without `/` matches the file name |
| `excludedFiles` | `excluded_files` | Same, snake_case like the rest of the file |
| — | `environments: ['prod*', staging]` | New: globs over the operation's environment names (`*`, `?`; case ignored) |
| — | `excluded_environments` | New, the same way |
| `rules`, `extends` inside an override | `rules`, `extends`, and the older keys (`banned`, `required`, `protected_branches`, …) | Same |
| Several overrides match: applied in order, later wins | Same | |
| A severity-only entry keeps the options set before it | Same | |
| An entry with options **replaces** them (never adds up) | Same | Repeat the entries you keep; a YAML anchor (`&name` / `*name`) keeps that short |

An override needs `files`, `environments` or `excluded_environments`, and
every selector it gives must hold. `tools` cannot be set in an override:
tools describe what a program does, which is the same everywhere. Overrides
in a file named by `extends` apply before the section's own; a file an
override itself extends cannot have `tools` or `overrides`. An operation
that declares no environments gets only the overrides without
environment selectors.

**What you see.** Lint works out each environment's config and runs once per
distinct config (two environments with the same config share a run). A
finding that holds in only some environments names them, in the order the
operation declares them; one that holds in all of them has no tag. The same
finding at two severities is two lines:

```
  12:5  warning  kubectl/delete-ns  [dev] step "Reset the namespace": …
  12:5  error    kubectl/delete-ns  [staging, production] step "Reset the namespace": …
```

With per-environment overrides, a step that runs in only some environments
(`when:`) is tagged with them. Without any, lint runs once over everything
and its output is what it was before overrides existed. `validate` uses the
same config, so its lint warnings follow the overrides and carry the tags.
See `examples/lint/env-scoped/`.

**Checking what applies where.** As with ESLint's `--print-config`,
`samaritan lint --print-config <file>` prints the config that applies to an
operation, one YAML document per group of environments that share it:

```
$ samaritan lint --print-config examples/lint/env-scoped/deploy-package.yaml
# examples/lint/env-scoped/deploy-package.yaml
# config: examples/lint/env-scoped/samaritan.config.yaml
---
# environments: dev
lint:
  rules:
    step/restricted:
      - error
      - …
---
# environments: staging, production
lint:
  rules:
    aws/region-required: error
    step/restricted:
      - …
```

It lists what the config sets (rules as `id: severity` or `[severity,
...options]`, and the other keys that differ from the defaults), not every
rule's default; `--list-rules` shows those. `--format json` gives the same
blocks as JSON.

`samaritan lint <file> --env <name>` lints one environment: that
environment's config, and only the steps that run there, without tags (like
`generate manual --env`). A name the operation does not declare is a fatal
error (exit `2`). `--print-config <file> --env <name>` prints that
environment's config alone.

#### Values from another environment (`env/foreign-reference`)

A step that runs in several environments but has one environment's value
typed into it runs that value everywhere: a production URL pasted into a
step that also runs in `dev`. `env/foreign-reference` (on, warning; `lint`
only, not `validate`) needs no configuration. It collects each environment's
variable values (chains resolved, so `tickets/${TICKET}/` counts as
`tickets/OPS-0000/`) and reports a step whose command, or whose own
`variables`, contains, typed literally, a value that only other environments
declare. The finding names the environments the value is foreign to:

```
  47:9  warning  env/foreign-reference  [dev] step "Send the package to the fleet" (line 3): `s3://example-bucket/releases/shared/web-server-1.4.0.zip` is ${PACKAGE_URL} of staging, production only, typed literally; write ${PACKAGE_URL} so each environment gets its own value
```

Only what the author typed is searched: a value that arrives through
`${VAR}` is never reported. Not reported either: values from
`common_variables` (every environment's), values shorter than 8 characters
(`true`, `web`), a value inside a longer word (production's `example.com`
in `api.example.com`), and a step that runs only where the value belongs
(`when:`, `variants.<env>`). Options: `ignore_values` (values never
reported) and `min_value_length`. Environment *names* typed into a command
are the opt-in `style/hardcoded-env`.

### Teaching lint about a tool (`tools`)

Everything lint knows about a program is a **tool profile**: how its options
parse, which of its verbs change state, take a backup or delete data, which
options name a resource, and how it declares its output format. `aws`,
`kubectl`, `git`, `helm`, `psql`, `systemctl`, `terraform`, `docker`,
`crontab`, `sed`, `curl` and others come built in. Add your own tool, or
extend a built-in one, under `lint.tools`:

```yaml
lint:
  tools:
    - binaries: [web-ctl]
      value_options: [--cluster]      # `--cluster prod` is one option, not an operand
      verb_depth: 2                   # messages say `web-ctl app purge`
      mutating: ['deploy|rollback|scale']
      backup: ['snapshot create']
      deletes_data: ['app purge']
      resource_options: [--app]       # `--app web-server` names the resource
    - binaries: [git]                 # extends the built-in git profile
      mutating: [tag]
```

Then `web-ctl deploy` counts as a state change (`flow/mutate-without-verify`,
`flow/no-rollback-on-mutate`), `web-ctl app purge --app web-server` needs an
earlier `web-ctl snapshot create --app web-server` (`flow/backup-before-delete`,
matched by `--app`), `web-ctl` is a known program, and `banned:` /
`required:` patterns parse it with its options.

To make `flow/read-back` check `web-ctl`, say which verbs read and how a
command names its app:

```yaml
lint:
  tools:
    - binaries: [web-ctl]
      value_options: [--cluster]
      mutating: ['deploy|rollback|scale']
      reads: [status]
      resources:
        - kind: app
          name_options: [--app]       # `--app web-server` names the app
      scope_options: [[--cluster]]    # another cluster is another app
```

`web-ctl --cluster c1 deploy --app web-server` is then read back by
`web-ctl --cluster c1 status --app web-server` in the same or the next step,
and not by `status --app api-gateway` or `--cluster c2`.

Pairs and settings work the same way, and `keep` turns a built-in pair off
for your team:

```yaml
lint:
  tools:
    - binaries: [web-ctl]
      mutating: ['freeze|unfreeze|scale']
      resources:
        - kind: app
          name_options: [--app]
      pairs:
        - family: hold
          open: freeze
          close: unfreeze             # `freeze --app x` needs `unfreeze --app x`
      settings:
        - verb: scale
          options: [--count]          # `--count 0` … `--count 4` is a restore
    - binaries: [kubectl]
      pairs:
        - family: cleanup
          open: run
          keep: true                  # our debug pods are reaped by a policy
```

| Key | Meaning |
| --- | --- |
| `binaries` | Program names the profile applies to (required). |
| `value_options` / `boolean_options` / `long_options_take_value` / `combine_short` | How options parse. |
| `verb_depth` | How many words name the action in messages (default 1). |
| `mutating` / `backup` / `deletes_data` | Verbs, see below. |
| `dry_run` | Verbs (usually an option, `{ option: --plan }`) that make a mutating invocation a preview: lint then does not count it as a change. Built in for `kubectl --dry-run` (any value but `none`). |
| `resource_options` / `resource_operand` | Options (they take a value) or the operand index that name a resource. |
| `output_options` | Option whose value is the output format (`expect/json-shape`). |
| `reads` | Verbs that only read state (`flow/read-back`). |
| `inert` | Verbs that print or test and change nothing (`flow/duplicate-command` looks past them between two derivations). Built in for `echo`, `printf`, `true`, `false`, `:`, `export`, `local`, `declare`, `readonly`, `typeset`, `jq`. |
| `resources` | How invocations name what they act on, a list where the first entry whose `verb` matches is used: `kind` (fixed), `kind_at` (operand index holding the kind; `kind/name` there gives both), `kind_prefix`, `name_at` (operand index; default right after the kind), `name_rest` (every operand from `name_at`), `name_options` (options whose value is a name; they take a value), `name_options_match` (a regex over option names), `name_matches` (a regex over operands), `name_pattern` (a regex whose group 1 is the name kept), `default_name` (the name meant when an invocation gives none: git `log` → `HEAD`; without it, no name is a listing of the whole kind). |
| `scope_options` | Lists of option spellings that scope a resource (`[[-n, --namespace], [--context]]`): two commands that give different values act on different resources. |
| `kind_aliases` | Kind spellings folded to one (`dep: deployment`). |
| `read_back_exempt` | Mutating verbs that need no read-back. |
| `secret_reads` / `hides_input` | Verbs that print a secret's value, and verbs that consume their input without printing it (`shell/secret-printed`). |
| `prompts` | Verbs that stop for an answer typed on the terminal (`shell/interactive-prompt`), such as `{ without_option: --yes }`. Not reported when stdin is a pipe, a file or a here-string. Built in for `read -p` and `read -s`. |
| `shows_content` | Verbs that print the content of the files they name (`shell/secret-printed` checks those paths). The files are the command's `resources` of kind `path`. |
| `outcomes` | The status a change leaves its resource in (`expect/verb-token`): `family` (entries compared with each other; default the profile), `verb`, `tokens` (whole words, case sensitive). A team entry without `family` is compared only with the profile's other entries without one. |
| `known_options` / `global_options` | Complete option lists per invocation (`verb`, `options`), and options every listed invocation also takes (`cmd/unknown-option`). They do not change how options parse: an option that takes a value still goes in `value_options`. |
| `pairs` | Set-up / undo pairs (`flow/cleanup`, `flow/hold-release`): `family` (`cleanup` or `hold`), `open` and `close` verbs, `close_binaries` (programs that close it; default the profile's), `keep: true` (an `open` left in place on purpose needs no `close`). |
| `settings` | Values a later step may put back (`flow/restore-original`): `verb`, `options` (whose value is the setting; they take a value), `operand_pattern` (a regex over `name=value` operands: group 1 the setting, group 2 its value). |

A verb object can also say `background: true` (the command ends with `&`) or
`without_option: --rm` (the option is absent), and a `resources` entry
`from_assignment: true` (the name is the variable a `NAME=$( … )` assigns,
`$NAME`).

A verb is words matched against the start of the operands: `*` inside a word
is any text, `|` separates alternatives, a lone `*` is any one word, `''` is
any invocation. Or an object: `{ verb, option, matches, any_operand, redirect }`,
all of which must hold, e.g. `{ option: -c, matches: '\bdrop\b' }`.

A profile for a program that already has one extends it: verb lists and
option lists add up, and only the settings you give change. Profiles in a
preset (`extends:`) and in your file add up too.

There are no JavaScript plugins: a `samaritan.config.yaml` in a repository you
clone never runs code, and lint stays deterministic. Rules are built in; tool
knowledge is data you can share, and a team's own rules are data too
(`step/restricted`).

### How a pattern matches

A pattern is parsed like a command. A command matches when it has:

- the same program (after wrappers such as `sudo`),
- every assignment in the pattern (`AWS_PAGER=` matches any value),
- every option in the pattern, anywhere in the command (`-A` matches
  `git add -Av` and `git add file -A`; `--max-results` matches
  `--max-results=1`),
- the pattern's other words, in order, at the start of the command's
  (`kubectl delete namespace` matches `kubectl delete namespace web -n x`).

`*` stands for exactly one word, never part of one: `aws *` matches any `aws`
command with a subcommand, `aws s3*` matches nothing.

## `git/protected-push` in detail

It reads the destination of each refspec: `HEAD:main`, `+HEAD:main`,
`HEAD:refs/heads/main`, `:main` (delete) and `--delete origin main` all target
`main`. `--all` and `--mirror` push every branch, so they always fire. With a
single word after `push` that word is the remote (`git push main` pushes to a
remote named `main`). It also looks one level inside `bash -c '…'`,
`ssh host '…'` and `eval`.

It does not resolve variables: `git push origin HEAD:${TARGET}` is not
flagged.

## Lint and mock runs in CI

Two offline gates, each proving something different:

```bash
samaritan lint ops/*.yaml
samaritan run ops/release.yaml --env staging --mock --fail-on-skipped
```

`lint` checks how the procedure is written. A mock run replays each
`expect` against recorded evidence; `--fail-on-skipped` makes a run that
skipped a step, or checked nothing, fail. Passing both means no violation
within those checks and those recordings, not that the operation cannot fail.
See [Running an operation](/running#mock-run-mock-replay-expect-against-captured-evidence).
