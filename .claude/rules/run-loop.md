---
paths:
  - "src/cli/commands/run.ts"
  - "src/lib/**"
  - "src/lib/**/*.ts"
---

# Interactive run loop (`run` / `resume`)

`samaritan run` is implemented (interactive loop only — NOT non-interactive
execution). **Default mode is `sidecar`**: SAMARITAN DISPLAYS each step's
resolved command but does NOT send it to tmux — the operator runs it, then
presses `[v]` to verify `step.expect`. Other modes: `manual` (operator-driven,
tmux-optional), `automatic` (tmux-backed send/verify), `hybrid`. `CaptureBackend`
in `src/lib/capture-backend.ts`; `TmuxPaneCapture` in `src/lib/tmux-session.ts`.

Non-interactive command execution is NOT implemented — `--auto-approve` /
`automatic` marks steps complete without running commands. Automatic evidence
collection is NOT implemented. (Check `ROADMAP.md`.)

## Action keys

The forward step bar (sidecar + manual) is COMPACT: `stepActionHints()` in
`src/lib/step-actions.ts` (pure, unit-tested) splits keys into `primary`
(`y` armed · `↵` · `p` · `v` · `e` only while required evidence is missing ·
`t` only while no pane attached · `s` · `r` · `?`) and `more` (printed by `?`: `c n e x`, `t` attach another pane, `b j g
abort`). The bar only decides HINTS — every key keeps working unshown, never
gate a handler on the hint list. `sidecarFlowLegend(ctx)` prints a one-time
`p → y → ↵` line (`flowLegendShown`) the first time the bar offers `[p]` with
a pane. `runCommandHeader()` gives the sidecar
command header (`Command — [p] pastes it into <pane>:` when a pane is
attached). CLI tests asserting a `more` key must send `?` first and keep to
one `?` per piped run (readline gotcha drops the lines after it).

- `[n]` note (`readMultiline`), `[e]` evidence, `[x]`
  remove evidence (only shown once evidence exists — deletes from the session
  record and from the run's `evidence/` directory on disk; logged
  `evidence_removed`), `[v]` verify (`step.expect` against captured output).
- Sidecar-only: `[t]` attach pane (fires immediately, `pickTmuxPane` in
  run.ts: numbered picker from `listTmuxPanes()`, rows `renderPaneRow` and the
  answer `resolvePanePick` in `src/lib/pane-picker.ts` — resolved against a
  FRESH `list-panes`, a number picks by pane id, a closed pane re-lists, `r`
  refreshes; names from `paneDisplayName`: `session:windowName.pane` only when
  `#{automatic-rename}` is 0, else positional), `[p]` send to pane (when step has a command + pane attached),
  `[y]` run it — Enter for that paste, guarded (see "`[y]` run it" below).
- `[b]` back (not on first step), `[j]` jump forward (not on last step),
  `[r]` per-step rollback, `[g]` global rollback (when `operation.rollback`
  exists), `q`/`quit`/`Ctrl+C` abort (`q` asks `[y/N]` first, see
  "`q`/`Ctrl+C` abort" below). See "Rollback delivery" below.

## One loop: `walkSteps(track)` walks steps AND rollback entries

The step loop is `walkSteps(track: StepTrack)` (run.ts). The forward run is
one walk (`executor`, `flatSteps`, `forwardSite`, `persistProgress`); every
rollback (`[r]`, nearest-upstream, `[g]`, the completion screen) is another
walk over its entries (`runRollback`): `rollbackPlan(rbSteps, ownerVars)` =
the entries as steps (`type` default `manual`, as a step's short form; name
default = first line; owner's variables under the entry's), flattened with
`flattenForEnv` (labels `1`, `1.2`; nested `when:` marks, NOT
pre-filtered, so siblings keep their numbers), its OWN `OperationExecutor`
(`excludeSteps(envFilteredIndices)`), `depGraphOf(flat)`, no persist. Never
re-add a separate rollback loop or a send-only path: that duplicate is what
dropped approval/evidence/script/when/labels (the parity bug).

Inside the walker `executor`/`flatSteps`/`steps`/`depGraph`/`persistProgress`
SHADOW the run's; `doRollback`/`doGlobalRollback`/`stepIsCompleted` outside
it are the run's. **`StepSite`** (`track.site(k)`) is where everything done
on a step belongs: `tag` is spread into EVERY event (`{step}` forward;
`{step: owner, index, context}` rollback), `key` = evidence `step_id` +
verify-pass / auto-evidence key (`rollback:<run>:<k>`), `where` = `[p]`/`[y]`
pin (`PendingPaste.where`). Helpers take a site, never a bare index:
`captureEvidence`, `stepEvidence`, `needsEvidenceGate`, `removeStepEvidence`,
`captureVerifiedEvidence`, `verifyManualOutput`, `promptAssertFailureAction`,
`askConfirm`, `confirmDoneWithUnrunPaste`, `recordApprovalDecision`,
`pressArmedEnter`; the controller's `verifyOutput`/`runVerify`/
`sendCommand`/`completeStep` take `rollbackTagOf(site)`. A new emit in the
loop MUST spread `site.tag`, or a rollback entry's event folds into the
forward step.

In a rollback walk (`inRollback`): heading `[↩ Rollback 1.2 · 3/5]`
(`describeStepPosition(..., noun)`, `stepRef(..., noun)`); no `r`/`g`
(`rollbackRefused`, `stepActionHints({inRollback})`, `unavailableKeyMessage`);
`q`/`a`/`abort` = `abortWalk` (rollback only, `rollback_step` outcome
`aborted`); resume recap / scrollback verify / `setCurrentStepLabel` are
forward only. `step_start` of an entry carries `command`/`instruction`/
`session`/`section`. `emitStepComplete(site)` and `logSkip` also emit the
envelope's `rollback_step {index, outcome, verified?}` (not for sections);
`runRollback` emits `rollback_start` / `rollback_complete {status,
executed, skipped, total, aborted?, rejected?}` (sections not counted).
`foldEvents` routes every `ROLLBACK_ENTRY_EVENTS` event with `context` to
`foldRollbackEntry`: `step_start` opens the entry (a re-run by index
replaces it), the rest find it by `index` (old logs: the latest entry, and
`command_displayed`/`command_sent` without `index` push one, as before).
`renderRollbackEntry` renders an entry with a `label` (approval, verify,
confirm, notes, evidence, sent output); old records render as before.
`interruptedStepRecap` ignores `context` events (an entry's `step` is the
owner's). NEVER emit `command_sent` or `success` for something only
displayed. Nothing is sent without a key: a `type: automatic` entry in a
non-sidecar spawned-tmux run gets the `↵ send` bar, like a step.

## Approval steps fail closed

The approval bar (`APPROVAL_ACTION_KEYS` = `e n s q`: `r`/`g` need Enter so
`reject` can be typed on a TTY) accepts `approve` (evidence gate first),
`reject` → `stopForRejection(site, ref)`: `run_stopped {reason:
'approval_rejected', ...site.tag}` (+ `rollback_step` outcome `rejected` in
a rollback), the RUN's executor `cancel()` + `persistProgress()` (so the
session is paused and `resume` re-asks; the step stays `pending`), walk ends
`'rejected'`; every walk checks `stoppedByRejection` at the loop top and the
manual bar on `cancelled`. `s` only with `approval.allow_skip: true` (else
refused); `r`/`g` roll back and STAY on the bar (the old `continue stepLoop`
moved past the gate); anything else (↵, typo) asks again. The report: the
`run_stopped` event → `Stopped at Step N: … — approval rejected[ in its
rollback]`, outcome `⛔ rejected — run stopped`. Tests:
`tests/cli/approval-gate.test.ts`.

## `readActionKey` — burst discard + double-Enter debounce (#116)

Keys typed in one burst arrive as ONE stdin chunk (`"v\r"`) and
`emitKeypressEvents` emits them synchronously. The old handler restored
readline's keypress listener inside the `v` keypress, so the trailing `\r`
went to readline (no pending question → lost) when fast, but meant "done"
when slow. `finish()` now sets `settled` (the handler ignores the rest of the
chunk), `queueMicrotask(cleanup)` BEFORE `resolve()` (cleanup runs before the
caller's continuation, so a following `question()` sees cooked mode). A bare
Enter within `ENTER_DEBOUNCE_MS` (400) of the last acted-on bare Enter
(`lastBareEnterAt`, reset to 0 by any key that acts on press: only CONSECUTIVE
Enters are a double press, e.g. `↵ r 1⏎ s ↵` in 300 ms is not; STAMPED by the
Enter that submits typed text: bar notes, `readMultiline`, TTY `question()`.
Resetting it there let one extra Enter after a typed `confirm:` result complete
the next step undebounced) is ignored with a visible `Enter ignored: pressed twice`
line, never silently. Debounced from the previous ENTER, not from step render:
scripted drivers (and e2e tests) press ↵ as soon as a new step's box shows.
TTY path only; piped stdin (`question()`) is unchanged. e2e: "Enter after [v]".
An e2e test that presses ↵ on one screen and again on the next (rollback
entry → All steps done) must `await sleep(ENTER_DEBOUNCE_MS + 100)` between
them, and must wait for the SECOND occurrence of a repeated prompt before
answering it (a `y` reaching the bar early is `[y]` run it).

## `[p]` send to pane — bracketed paste, never Enter

Pastes the `${VAR}`-resolved command via a tmux paste **buffer** with
**bracketed paste** (`load-buffer -b <PASTE_BUFFER> -`, the command on STDIN, +
`paste-buffer -d -p -b <PASTE_BUFFER> -t <pane>`, argv from `buildPasteBufferArgs()`,
via `pasteBufferTo()` / `CaptureBackend.pasteCommand()`) and **never** appends
Enter — the operator reviews and runs it (or presses `[y]`, below). The `-p` (bracketed paste) is
load-bearing: without it tmux injects embedded newlines as literal Enter, so a
multi-line command executes line-by-line instead of landing atomically. This and
`sendEnter?` (`[y]`) are the ONLY write paths in the otherwise read-only
`CaptureBackend` (both optional; `TmuxSession` and `TmuxPaneCapture` implement
them). Emits a `user_input`/`action:'send_to_pane'` breadcrumb — deliberately NOT
`command_sent` (which `foldEvents` would fold into a misleading duplicate
"Command sent" row; sidecar never executes). Smoke-test in real tmux: the
command lands WITHOUT a trailing newline.

NEVER pass a command to tmux as an argument (`set-buffer -- <cmd>`): tmux
takes an argument's final `;` as its separator (`{} \;` arrived as `{} ;`)
and refuses one over ~16 KB. Typing (`send-keys`) goes through
`buildSendTextArgs`. `PASTE_BUFFER` is per process (buffers are server-wide).
`pasteCommand` returns false when nothing landed: say so, emit nothing.

`buildPasteBufferArgs` stores `normalizePasteText(cmd)`: CRLF/CR → LF (tmux
rewrites LF→CR, so `\r\n` became `\r\r` — a blank line after each `\`
continuation and a broken command), trailing newlines stripped (a YAML `|`
block's final `\n` is an Enter in a non-bracketed shell). **Multi-line
commands paste with NO confirm prompt** (opinionated, no config): bracketed
paste is the default in bash ≥ 4.4 / zsh ≥ 5.1. Only sh/dash (or bracketed
paste turned off) would run each line on arrival — tmux 3.4 can't detect that,
and an every-paste `Paste it?` prompt was removed as too noisy. Do not
reintroduce a prompt or a preferences file for it. e2e regression in
`tests/e2e/sidecar-tmux.e2e.ts` (CRLF continuation block; "[p] multi-line
paste" with fixture `e2e-multiline-paste.yaml`).

## `[y]` run it — guarded Enter for the last `[p]` paste

`src/lib/pane-enter-guard.ts` (pure, unit-tested) + `readPaneState()` /
`sendEnterTo()` in `tmux-session.ts` (`CaptureBackend.paneState?` /
`sendEnter?`). After `[p]`, `armAfterPaste` waits for the pipe offset to be
quiet (200ms, max 2s), snapshots the pane and `armEnter` requires the command's
last line at the cursor row (else `[y]` is not offered). `[y]` →
`pressArmedEnter(where)`: refuses unless same backend, no capture repair,
and `checkEnterSafe` passes — same `#{pane_id}`, not dead, not
`pane_in_mode`, not `pane_synchronized` (Enter would hit every pane), not
`pane_input_off`, same `pane_current_command`, pipe offset AND cursor x/y,
`history_size`, cursor row all unchanged. Then `send-keys -t <%id> Enter`,
disarm, `user_input`/`action:'enter_sent'` (+`context` for rollback) and
returns a `RunWatch` (`promptRow` = cursor row read BEFORE `pasteCommand`,
`shell` = `pane_current_command` at arm, `offsetAtEnter`). `waitForCommand`
then polls `commandFinished` every 150ms (pure, unit-tested: `running` until
output after Enter + 300ms quiet + same foreground program; `prompt` when the
cursor row equals `promptRow` digit-normalized; `quiet` fallback after 3s;
`gone`), cancellable by ANY key (own raw-mode listener with the same
suspend/restore of readline's keypress listeners as `readActionKey`; Ctrl+C
re-raises SIGINT). On `prompt`/`quiet` the forward loop calls
`verifyManualOutput` and the rollback loop falls through to its `v` branch
(`choice = 'v'`). Without this, `[v]` right after `[y]` FAILED on half the
output (seen in the real-tmux walk). Also →
`foldEvents` sets `enterSent` on the step's last command / rollback entry →
report `⏎ Enter sent from samaritan [y]`. A refusal sends nothing and stays
armed. `armedEnter` is cleared at each step-loop iteration and each rollback
entry; `where` (`step:<i>` / `rollback:…`) pins it to where it was pasted.
tmux `display-message` renders TAB as `_` — the state format is `|`-separated
with `pane_current_command` LAST (caught only by the real-tmux unit test).
NOT non-interactive execution: one operator key per command. When armed,
`y run it` is the FIRST key in the bar. e2e: "[p] then [y]", "rollback [p]
then [y]", "[y] on a slow command" (`e2e-slow-run.yaml`), "[y] refuses unless…".

### `[!]` paste + run, and `run.advance_on_pass`

`[!]` (forward bar only, `IMMEDIATE_ACTION_CHARS`) = `pasteStepCommand('run')`
→ must arm → `runArmedStepPaste()` → verify: the SAME closures as `[p]`/`[y]`
and the failed-verify re-run, nothing new written to the pane. Shown first in
the bar when `canRun` (`paneCanRun`: sidecar + paste + paneState + sendEnter)
and not armed; once armed, `y run it` leads as before. NEVER make `y` do this:
`y` answers every y/n prompt (`confirmKey`), and one that lands on the bar
would start a command (e2e "a y meant for a prompt"). `run.advance_on_pass`
(operation YAML, default false; deliberately NOT a CLI flag): after a forward
verify PASS (`verifyThenMaybeAdvance`, `verifyPassedStep`) the bar loop sets
`advance` and the next pass acts as `↵` WITHOUT reading a key, so every
completion gate (evidence, un-run paste, `confirm:`) still runs. e2e: "[!]
pastes and runs in one key" (`e2e-advance.yaml`).

**Operator `s` skip is logged.** The `⏭  Skipped.` sites call
`logSkip(i)`; without the `step_skip` event the report showed an operator
skip as an unfinished step and no `Steps skipped` line.

### Un-run paste guard (#115)

`[p]` never presses Enter, so an un-run paste stays on the pane's input line
across step changes. The NEXT `[p]` used to append to it (`echo hello-becho
hello-c`) and `↵` marked a never-run step done. `lastPaste` (loop-level, set by
forward AND rollback `[p]`) + `unrunPaste()` (`src/lib/paste-guard.ts`): the
paste is un-run while the pane is still as the paste left it
(`pasteUnchangedSinceLanding`): `armAfterPaste` snapshots `PaneState` once the
paste settles (`PendingPaste.landed`); the paste must have landed on the input
line (`pasteStillOnInputLine` on THAT snapshot: ends with the command's last
line, or a ≥16-char wrapped tail), then same pane, same program, same absolute
row (`historySize + cursorY`) and same row text. Comparing the LIVE cursor line
by `endsWith` false-locked: a run command's `\r` progress row (`… done`) or a
`top` row ended with the last line, and every later `[p]` was refused. No
snapshot (backend without `paneState`) falls back to the cursor line;
an unreadable pane never blocks. Then:
`blockedByUnrunPaste()` refuses `[p]` (`Nothing pasted.`), never sends keys to
clear it (paste stays the ONLY write); `confirmDoneWithUnrunPaste(step,
context)` asks `Mark done anyway?` on `↵` for THAT step's/rollback entry's own
paste (`y` → `user_input`/`paste_not_run`, folded to a ⚠️ step note); step
start warns about an earlier step's un-run paste. Deliberately NOT cleared on
step change: the pane text is still there. e2e: "un-run [p] paste"
(`e2e-paste-guard.yaml`); unit: `tests/lib/paste-guard.test.ts`.

### Unavailable keys + stray-Enter guard

A known action key whose action does not apply (`[v]` without `expect`, `[p]`
without a command or outside sidecar, `[x]` without evidence, `[b]` first
step, `[j]` last step, `[g]` without `operation.rollback`, …) used to fall
through to "done" — `[v]` on a no-expect step marked it complete.
`unavailableKeyMessage(key, barContext)` (`src/lib/step-actions.ts`, pure)
prints why and the bar `continue`s. Only `↵`/free-text notes complete.
`confirmDoneWithNothingRun()` (sidecar, runnable command, pane attached, NO
`captureRef.pasteAnchor` this step, no passed `[v]` for the site, and
`commandEchoedIn(captureSinceStepStart(), runnableCommand)` false) makes a
bare `↵` ask `Mark done anyway? [y / n=go back]`; `y` →
`user_input`/`done_without_run` → ⚠️ step note in `foldEvents`. A command
typed by hand is echoed, so it never asks. ANY output used to count as "ran":
an earlier step's command still printing let a stray `↵` complete a step or a
rollback entry (`rollback_step outcome: executed`) with nothing sent. e2e:
"busy pane: ↵ on a rollback entry". e2e (2nd half of "failed
verify: y=re-run").

### `[b]`/`[j]` picker input

ONE step number in the run: the manual's label (`flatSteps[k].label`). The
flat position appears only as progress in the heading (`· 34/46`). A real run
showed three numbers for one step (picker row `11) [1.2.1.1.1]`, `Going back
to step 3`, report `## Step 14`), and `2` picked the 2nd ROW (Step 1.1), not
Step 2. Now, all in `src/lib/step-position.ts` (pure, unit-tested):
`renderStepPickerRows` prints `<label>  <name>  (<status>)`, no row number;
`stepRef(steps, k)` = `Step 1.2: name` is what every message, `user_input`
note and prompt uses (in run.ts: `ref(k)` / `labelOf(k)`; never print
`k + 1`); `resolveStepPick(answer, pickableSteps, allowed)` strips a leading
`Step ` / trailing `:` and matches, in order: the label (`2`, `2.7`), the
multi-env manual's number for the same step (`multiEnvStepLabel`: `2.7` →
`2g`, `1.2.1` → `1b1`), the step `id` (case-insensitive; `toPositioned`
copies `f.step.id` into `PositionedStep.id`), an exact name, a unique
case-insensitive fragment of the name OR id (ambiguous → error AND
`matches`). Rows get an aligned `id` column only when a listed step has an
id. The interactive pickers go through `pickStep(title, allowed, statusOf)`
in run.ts: `matches` narrows `offered` and re-asks (`🔎 N steps match`), any
other error re-asks, Enter cancels; re-asking only on a TTY and while
`!rlClosed` (piped stdin: one answer, the batch-stdin gotcha). e2e "[b]
picker: shows step ids" (`e2e-step-ids.yaml`). Digits and dots only is ALWAYS
a number, never a name fragment; a number that exists but is not on offer is
named and refused. The completion-screen rollback picker and `--from-step`
(`resolveFromStep`, `run` and `resume`) go through the same resolver.
`step_start` / `step_skip` carry `label` → `StepRecord.label` → `report.md`
headings via `stepNumber()` (old logs fall back to `index + 1`);
`session.current_step_label` (set at each step start and in
`persistProgress`) is what `sessions` prints. Tests: `tests/cli/run.test.ts`
"one step number everywhere".

## A section heading is `isSectionHeading(step)`, never `sub_steps?.length`

`isSectionHeading` (`src/lib/step-walk.ts`) is true for a parent with nothing
of its own to do: no command, script, expect, confirm, approval or required
evidence. Only that one auto-completes. Every place that treats a parent
specially (the loop, `--pic`, rollback counts and `rollback_step` events,
the dry-run plan, lint's `groupsOnly`) asks it. The loop used to test
`sub_steps?.length`: a parent's command was never shown, and its approval,
evidence and confirm gates passed by themselves. Tests:
`tests/cli/parent-with-work.test.ts`, `tests/lib/step-walk.test.ts`.

The loop emits `command_displayed` once per forward step with a command in
sidecar mode, whatever its `type` (a manual step's `[p]`/`[y]` used to leave
no trace in the report); a rollback entry's `step_start` carries it.

## `variants.<env>` resolved once, in `flattenForEnv`

`flattenForEnv` (`src/lib/flat-steps.ts`) is the one flattener: the run and
`condition-check.ts` (`validate`) share it, so both leave out the same steps.

Every flat step is `mergeStepVariant(step, targetEnv)` before anything else
reads it, so display, `[c]`/`[p]`, `[v]`, evidence and rollback all see the
same overrides `generate manual --env` renders. Never read the authored
`operation.steps` in the loop — use `executor.getState().steps` / `flatSteps`.
Regression: `run-variants.yaml` + `run command: step variants.<env>`.

## Sessions are inherited once, in `parseOperationFile`

`parseOperationFile` (run, resume, `--mock`) returns
`withInheritedSessions(op)` (`src/lib/session-inheritance.ts`): a sub-step
without `session:` gets its nearest ancestor's, a step's `rollback` entries
(and `variants.<env>.rollback`) the step's, rollback sub-steps their rollback
parent's, and `rollback.steps` sub-steps theirs (its own always wins). So
every `step.session ?? 'default'` / `rb.session ?? 'default'` in run.ts and
tui.ts sees it — `Session :` line, `[p]`/`[y]`/`[v]` pane, `[r]`/`[g]` entry
pane, `command_displayed`/`send_to_pane` events, report.
The manual generators call `withInheritedSessions` at each entry and lint
reads `sessionOf(info)` (`StepInfo.inheritedSession`): keep all three on the
one helper. Before, a sub-step under `session: app` resolved to `default`:
in a spawned sidecar run no pane is registered under that name, so `[p]`/`[v]`
were not offered (`t attach pane` was); the non-sidecar tmux send falls back
to the spawned session's active pane. Rollback entries had the same gap in
sidecar `[r]`/`[g]` (no `p` offered), while `tui.ts` fell back to the owner.
e2e: "a sub-step runs in the session its parent declares"
(`e2e-substep-session.yaml`), "[r] pastes a rollback entry into its step's
session" (`e2e-rollback-session.yaml`). A rollback entry's
`step_start.session` is the pane description (`tmux pane …:app.0`).

## `--dry-run` prints the plan and the validate findings

Non-interactive branch: `buildDryRunPlan(flatSteps, resolvedVars)` +
`dryRunCoverageLines` (`src/lib/dry-run-plan.ts`, pure) print each step's
resolved command / session / unresolved vars, then `reportDryRunChecks` runs
`OperationValidator.validateFile(file, {env, group, quiet})` and prints its
errors and warnings. `process.exitCode = 1` on a validate error (never
`process.exit`). The `🎉 Operation completed successfully!` handler is not
registered for a dry run, and the saved session file is deleted in a
`finally` (`deletePersistedSession`): `sessions --all` listed a dry run as
completed 100%. Tests: `tests/cli/run.test.ts` "dry-run semantics".

## Step names are resolved once, in `prepareFlatOperation`

A run has one environment (and one group), so `prepareFlatOperation(operation,
env, vars)` runs every flat step's `name` through `substituteVariables` (run
vars + `step.variables`). The heading, `Next :`/`Section :`, the `[b]`/`[j]`
picker, `step_start` and therefore `report.md` show `Deploy web-server`; before,
they showed the raw `Deploy ${APP}` and two groups' reports read the same.
`FlatStep.authoredName` keeps the YAML name and the `needs` dep graph is built
from it (`needs: ['Deploy ${APP}']` must keep matching). `resolveRollbackTree`
resolves rollback `name` too. Tests: `tests/cli/groups.test.ts` "run / resume".

## Step heading — single-env manual numbering

`flattenForEnv` labels steps with `childStepLabel` (`src/lib/step-position.ts`):
dotted `10.2`, `10.2.1` — the numbering of `generate manual --env`, since a run
always targets one env (NOT the multi-env `10b`/`10b1` letters).
`describeStepPosition` renders `[Step 10.2 · 34/46]` (`34/46` is progress
over the steps this run VISITS — env-filtered steps excluded from both
numbers; nothing takes the flat position as input) plus `Section :` (parent)
and `Next : … (N remaining)` (env-filtered steps excluded). The executor
excludes them from its counts too (`excludeSteps`; `skipStep`/`jumpToStep`/
`goToStep`/`revisitStep`/`resumeFromIndex` never count an excluded step), see
`feature-surface.md`. The forward `needs` dep graph keeps every step's
`needs`, sub-steps included, and resolves a ref with a `nested` `DepScope`
(siblings first, then each enclosing level up to the top; never a step that
contains it), exactly as `operationNeedsIssues` validates it. A rollback walk
uses `depGraphOf(flat, 'rollback')` (`siblings` scope): every entry keeps
its needs and a ref resolves among its siblings (same parent label), as validate scopes it.

## `needs` — walk the prerequisite first, then come back

At the top of each step (after the env-filter and `--pic` skips, before
`step_start`): `unmetNeeds(depGraph, i, needIsMet)` (skipped ≠
completed). `depGraphOf` ends in `withNeededSubSteps`: a need on a section is
a need on every sub-step of it this environment runs (`resolvedRefs` keeps
the refs as written, which is what validate checks). A sub-step its own
condition skipped counts as met there (`conditionSkipped`, seeded from the
log on `resume`), unless `needs` names it itself. Unmet → `prerequisitesToRun(graph, i, done)` (`step-deps.ts`,
pure: listed order via `graph.needsListed`, each one's unmet needs first,
DFS; a satisfied one is not re-run nor looked behind — run-once by run
state, never re-run on satisfaction) minus env-filtered ones. First time:
`⛓ This step needs: …` + `Start anyway? [y=start without it / Enter=run
<ref> first, then come back]`. Enter → `goToPrerequisite(t)`:
`prerequisitesRun[i] += t`, `prerequisiteOf[t] = i`, push `{to: i,
revisiting: t, needs: true}`, `revisitStep(t)`, `needs_goto {target,
return_stack}`. Back on `i` with another still to run → no question (`⛓
Still needs`). Every one already offered and still unmet (skipped again) →
asked again; a need `when:` leaves out → only `y` / `q`; closed stdin →
run what can run once, then `y`. After `step_start` ONE note event, folded
into the step's (or rollback entry's) notes: `needs_prerequisite` (`⛓ Run
first: Step 3 … needs it`), `needs_satisfied` (`⛓ Its needs ran first: …`),
`needs_override` (`⚠️ Started without its needs: …`). Resume seeds
`prerequisitesRun` for each `needs` frame with `prerequisitesGoneTo` (every
`needs_goto` since that step last started, so the note names them all). Tests:
`tests/cli/needs-prerequisite.test.ts` (fixtures `needs-prerequisite*.yaml`,
rollback via `examples/needs-prerequisite.yaml`), `tests/cli/run.test.ts`
"needs forward-gating".

## `[b]` back / `[j]` jump / `--from-step`

**Re-run only (#117):** `[b]` with steps in between asks `Re-run only …? [y /
n=rewind]` (`confirmKey`). `y` → `navRerunOnly` → `executor.revisitStep(t)`
(resets ONLY `t`) and pushes `{to: i, revisiting: t}` on the walk's return
stack `returns: ReturnFrame[]` (innermost last; shared with the `needs`
detour above). At the loop top, while the top frame's `revisiting < i`: pop
it; `i < to` → `executor.returnToStep(to)` (index only, no status change) +
`rerun_return` event + `i = to - 1; continue stepLoop`; `i === to` (the step
run out of order sat right before) → `↪ Back at` + `rerun_return`, no nav;
`i > to` ([j] past it) → dropped. Header `Next :` says `back to step N`. A
plain rewind empties the stack. **Persisted through events:** `needs_goto`,
`rerun`, `rerun_return`, `back`, `jump` carry `return_stack`;
`pendingReturns(events, startIndex)` (`resume-state.ts`) takes the last one
(frames with `revisiting >= startIndex` only) and `resume` passes it to
`resumeFromIndex(start, recorded, {recordedUpTo, pending})` (steps up to the
return target keep their recorded status, the revisited ones start over) and
to the walk (`StepTrack.returns`). Why not `[b]` + `[j]`: `jumpToStep` marks
the rewound (`pending`) steps `skipped` even though they ran. Tests: `run command: [b]
re-run one earlier step` (`rerun-step.yaml`), executor `revisitStep`.

`executor.goToStep(index)` (rewind) resets the target + every later step to
`pending`, rewinds counters, sets `currentStepIndex`. `executor.jumpToStep(target)`
marks every still-`pending` step from `currentStepIndex` up to `target` as
`skipped` (emitting `step_skipped`). Both reuse the SAME `navTarget` +
`i = target - 1; continue` mechanism; the loop branches on `navIsJump` to pick
the method and log `action:'jump'` vs `'back'`. `run --from-step <step>` calls
`jumpToStep(resolveFromStep(...))` after `startInteractive()` — distinct from `resume --from-step`
(uses `resumeFromIndex`: recorded steps keep their status, jumped-over steps with no record are `completed`, not `skipped`).
Append-only `events.jsonl` is never rewritten. A `step_skip` event (folded to
`status:'skipped'`) is emitted so jumped-over steps render honestly. Both
`goToStep`/`jumpToStep` reuse the closed `operation_started` `ExecutionEventType`
so the event union stays closed.

## Evidence-required gate — inlined into the action bar (no sub-menu)

`needsEvidenceGate(i, step)` gates completing a step whose `evidence.required` is
true with zero captured items. The check lives INSIDE the action bar (two sites:
the manual/sidecar inner loop before the completion fall-through, and the
`approval` branch's `while(true)` bar with an added `[e]` key) — it prints a
one-line inline warning and `continue`s the same bar, re-rendering only the
key-hints. `[e]` capture (typed text counts) = done; `[s]` skip = not done
(records `skipped`). The old `[o]` override + `confirmEvidenceGate` were REMOVED.
The approval `for` is labelled `stepLoop:` so the `while` can
`continue`/`break stepLoop`. Enforcement is `requireEvidence`
(`options.requireEvidence !== false`, ON by default; `--no-require-evidence`
disables). Does NOT gate plain `type: automatic` steps. Fixture
`evidence-required.yaml`.

## `confirm:` gate — out-of-band check asserted by the operator

`askConfirm(step, ResolvedConfirm, context?)` (run.ts; config from
`normalizeConfirm` in `src/lib/confirm.ts`, prompt `${VAR}`-resolved) is the
LAST check before `↵` completes: the forward bar (after the evidence gate,
`confirmDoneWithUnrunPaste`, `confirmDoneWithNothingRun`) and the operator
rollback entry. `y` → result via `readMultiline` (a paste is plausible),
`result: required` re-asks once then refuses → `user_input`/
`confirmed_out_of_band` `{prompt, result?, context?}`; `n` →
`confirm_declined`. `foldEvents` → `StepRecord.confirmation` /
`RollbackCommandRecord.confirmation` (`foldConfirmation`: latest `y` wins,
`declined` counts). Report: `renderConfirmation`, the `Confirmed out of band`
summary line, the "Steps at a glance" `Checked` column. Not asked on
`approval` steps, the non-sidecar tmux `automatic` branch or `--auto-approve`.
Tests: `tests/cli/confirm.test.ts` (sequenced run → events + report), e2e
"confirm gate".

## Step conditions (`if:` / `ask_if:`) — decided before exposure

Grammar + evaluator: `src/lib/condition.ts` (pure, fail closed). Static
checks shared by `validate` and run start: `src/lib/condition-check.ts`
(`conditionSitesForRun` + `checkConditionSites`; `assertConditions` in run.ts
runs before `createSession` in `run`, after parse in `resume`, and in
`runMock`). In the loop (closures next to `tryResolve`): `evaluateIf` runs
right after the focus-PIC skip and BEFORE the needs gate; `ask_if` is asked
after the heading/recap, before the section-heading branch and any command
display, via `askIfHolds` (`confirmKey`, Enter = no). `skipForCondition`
skips the step AND every flat step whose label starts with `<label>.`
(sub-steps). `previousForwardStatus` skips env-filtered steps. Rollback:
`runOperatorRollback` gates each flattened entry before its header/command
(`entryStatus[]` feeds `success()`); a skipped entry emits `rollback_step
{reason, name, command}`, which `foldEvents` turns into its OWN record
(never `commands.at(-1)`); a rollback `condition_answered` (with `context`)
is held in `pendingEntryCondition` until that entry's record exists. Any
conditional entry routes the whole rollback through `runOperatorRollback`
(the auto-send path cannot gate per entry). The executor's `shouldSkipStep`
evaluates `if:` the same way and skips `ask_if:` (no operator). Tests:
`tests/lib/condition.test.ts`, `tests/cli/conditions.test.ts`.

**Report overview + rolled back.** `renderStepOverview` prints one row per
step (`stepOutcome`, `stepCheckSummary`). A step undone with `[r]` stays
`pending` in the log; `rolledBack` (rollback records with context `rollback`
and a run status) marks it `↩ rolled back` in the table and the heading. The
report title is the redacted operation path (`reportTitlePath`), never the
absolute one. `currentOperator()` (`src/lib/operator.ts`) replaces
`$USER || 'unknown'`.

## `[e]` evidence — one prompt, kind from the input

`captureEvidence` prints `evidencePromptLines()` and reads ONE answer with
`readMultiline('    Evidence > ')`; `classifyEvidenceInput` (pure,
`src/lib/evidence-input.ts`) decides: empty → pane capture (since step start,
or the SCREEN when nothing was printed; no pane → nothing recorded, never an
empty item) · existing file path (`resolveDroppedPath`: quotes, `\ `, `~`) →
copied to `getRunEvidenceDir()` = `<run-dir>/evidence/` under
`storedEvidenceName` (no spaces/brackets) · lone `http(s)` URL → `link` ·
path-looking but missing → `File not found`, nothing recorded · else `text`.
Legacy answers `f`/`t`/`l` still open the path/text/URL sub-prompt (tests and
muscle memory). `evidence.types` is a HINT: header line `evidenceHeaderLine`,
the prompt, the gate message and `evidenceTypeMismatch` (a note after
recording another kind); the gate counts ANY item.

**Clipboard image (`Ctrl+V` / answer `v`).** A terminal paste is text only,
so the image is fetched by a helper: `readClipboardImage(dest)`
(`src/lib/clipboard-image.ts`; `clipboardImageTools`: darwin `pngpaste`, then
`osascript (AppKit)` = `osascript -l JavaScript` over `NSPasteboard`
(`public.png`, else `public.tiff` → PNG via `NSBitmapImageRep`; ASCII-only
so the locale cannot break it), then `osascript` AppleScript writing
`«class PNGf»`; the path is passed as ARGV, never spliced into a script;
linux `wl-paste --type image/png` under Wayland, `xclip -t image/png -o`
under X11). The result must start with the PNG magic, else nothing is left
on disk and `No image taken: <reason>` is printed
(`clipboardUnavailableReason`: SSH, no helper, no desktop session). A helper
that exits non-zero with a stderr line that is NOT a "no image" error
(`NO_IMAGE_ERROR`), or times out (5 s), is QUOTED: `could not read the
clipboard (osascript: …)`. Before, every failure read "the clipboard holds no
image", which hid a broken helper. On darwin the no-image reason adds the
`Cmd+Ctrl+Shift+4` hint and `evidencePromptLines` says `Ctrl, not Cmd` (⌘V is
the terminal's text paste and sends nothing for an image).

**Copied, not pasted (`probeClipboard`).** ⌘V sends NO bytes for an
image/file clipboard, so no key handler can see it. run.ts keeps
`clipboardAtStepStart` (set next to `step_start`, a background promise,
`lookAtClipboard()`: TTY only, 3 s cap, never throws) and in
`captureEvidence` compares it with a probe at `[e]` open (prompt line
`📋 On your clipboard: the … you just copied`, `↵ alone` → it, pane capture →
`capture`) and a fresh probe at a bare `↵` (catches a copy made after `[e]`
opened): `copiedSince(before, now)` = image/file whose `fingerprint` changed
(darwin `mac:<changeCount>` from a JXA `NSPasteboard` script; Linux
`TARGETS` + sha1 of the PNG / the `text/uri-list` path). A copied FILE wins
over an image (Finder also puts the icon as TIFF): `↵`/`Ctrl+V` attach the
file via the normal `file` path. After taking a copy, `clipboardAtStepStart`
is reset to it (offered once). Piped stdin never probes. e2e "[e] offers a
screenshot or file copied during the step" (stand-in xclip answering
`TARGETS` / `text/uri-list`); the darwin probe script runs on no CI machine:
check on a real Mac before changing it. **JXA trap (seen on a real Mac):**
`JSON.stringify` of a bridged NSInteger property (`pb.changeCount`) prints a
STRING (`"changeCount":"42"`); a number-only guard in `parseMacProbe`
dropped every real probe and the offer silently never appeared. The script
wraps it in `Number(…)` and the parser accepts a numeric string too. Unit
fixtures must use the shape real `osascript` prints, not an idealised one.
`MultilineBuffer` reports `clipboard` only for Ctrl+V on an EMPTY prompt.
The e2e ("[e] Ctrl+V") puts a stand-in `xclip` on PATH: it proves key →
file → report, NOT the real helpers. The `osascript` (JXA and AppleScript)
and `wl-paste` command lines have never been run against a real clipboard
from this repo's tests; check on a real Mac / desktop before changing them.

**Never read free text with `question()`** where a paste is plausible:
readline ends at the first newline, so a pasted block gave line 1 to the
evidence, line 2 to the description and the rest to the step bar, where a
one-letter line fired that action key (seen in real tmux). `readMultiline`
(raw mode + `MultilineBuffer`, `src/lib/multiline-input.ts`) switches
bracketed paste on (`ESC[?2004h`) so newlines between `paste-start`/
`paste-end` are content; without bracketed paste an Enter submits only after
`PASTE_BURST_MS` with no further key. Esc → `undefined`. Piped stdin falls
back to `question()`. `question()` itself sets raw mode for the read:
readline echoes the line itself, and in cooked mode every answer showed twice.

**Report links.** `report.md` links an attached file relative to where the
report is written (`ReportOptions.linkFrom`; default the run dir →
`evidence/<file>`), wrapped in `<…>` when the path has spaces/brackets. The
old location (`~/.samaritan/sessions/<id>/evidence/`) produced a link that
never opened. `link` evidence renders `<url>`, text in a fence longer than
any backtick run in it. **HTML** (`ReportOptions.format: 'html'`; `report`/
`report merge --format html`, `run --report-format html` for the `--report`
copy only): `renderReport` builds the SAME Markdown with screenshot/photo
paths swapped for `data:` URIs (`imageDataUri`, magic-byte sniffed; a
relative path resolves against the run dir) and converts it with
`reportMarkdownToHtml` (`src/lib/report-html.ts`, escapes ALL text, only
`data:image/(png|jpeg|gif|webp)` becomes an `<img>`, `javascript:`-style
hrefs refused). Free text inside `[…]`/`![…]` goes through `linkText()`
(escapes `[`, `]` and backslash): a `]` in a description turned the image into prose
with its base64 visible. **Never build a `RegExp` from report text** (not
even its length): CodeQL js/regex-injection (high) blocked the PR on the
fence-close pattern built with `new RegExp` from the opening fence;
`closesFence` is a string check. Keep the converter LINEAR too (hostile input made three regexes
quadratic): code spans are pulled out first by a one-pass run pairing
(`extractCodeSpans`, slots in private-use chars), labels exclude an
unescaped `[`, `linkText` splits instead of `/\s*\n\s*/`; the "linear time
on hostile input" tests guard it. A new report construct must render in that converter too
(`tests/lib/report-html.test.ts`). `report merge` reads `optsWithGlobals()`:
the parent `report` declares the same `-o`/`-f` and Commander gave them to the
PARENT, so `merge -o` wrote nothing (keep those options default-less).
e2e: "[e] multi-line paste"; CLI: `tests/cli/evidence.test.ts`,
`tests/cli/report-html.test.ts`.

## `q`/`Ctrl+C` abort — both SAVE (paused/resumable)

**A single-letter abort asks first.** `q` (and `a` in a rollback walk) at
every bar that aborts (forward/rollback step bar, both non-sidecar
`automatic` bars via `promptBarAction`, the approval bar, the `needs`
`Start anyway?` prompt, the failed-verify `quitKey` prompt) goes through
`abortGoesAhead(choice, walkKind)` → `confirmAbort`: `Abort this
run|rollback? [y/N]` read with `readActionKey(ABORT_KEY_ANSWERS)` (every
printable key answers on press). Only `y`/`yes` aborts (`abortConfirmed`,
`src/lib/abort-confirm.ts`, pure); `n`/Enter/any other key prints `↩  Not
aborted …` and the bar asks again, nothing emitted. Typed words `quit` /
`abort` (Enter on a TTY) act at once (`abortNeedsConfirm`). Closed stdin
(`rlClosed`, or `close` while asking) aborts: nothing can answer and the
bar would spin on EOF, so piped `'q\n'` tests still abort. Why: `[y]`'s wait
ends on ANY key and the NEXT key lands on the bar; a `q` meant as "stop
waiting" ended the run (operator feedback on a sidecar run). e2e drivers
use `TmuxDriver.quit()` (q, wait for THIS question, y), never a bare
`d.key('q')`. Tests: `tests/cli/stray-key.test.ts`,
`tests/lib/abort-confirm.test.ts`, e2e "q after \"stop waiting\" only asks".

**Same class: a stray key after the wait.** `askDefaultNo(prompt)` (every
printable key answers; `undefined` = stdin closed) backs all of these.
`lastRun` (loop-level `{backend, sessionName, watch, where}`, set by
`pressArmedEnter`) + `stillRunning(backend, session, where?)`
(`paneLooksBusy(watch, paneState)`, forgets `lastRun` once not busy). "Back at
the prompt" is `promptRowMatches(promptRow, now)`: equal after digit/space
normalizing, OR the prompt's SHAPE (same ending from its first closing bracket
or prompt char, `]$`/`$`/`%`/`❯`; a common first char; ≤ 2×max(len, 40);
cursorX at the row's end). A literal compare never matched again after a `cd`
with a directory-bearing prompt: every `[p]` asked and every wait ended in the
3s quiet fallback. The ask prints `busyRowsLine` (cursor row + reference row).
e2e "a prompt that shows the directory". Then:
`pasteStepCommand` asks `Paste anyway?` (closed stdin = no paste): a stray
`!` pasted the next command INTO a waiting `read` and pressed Enter (seen in
real tmux: `got=<command text>`). The step bar asks `Mark done anyway?` /
`Skip anyway?` before ↵ / notes / `s` while THIS step's run is busy, unless
`verifyResults` has a pass (closed stdin = go ahead). `doRollback(step, i,
ask = true)` previews and asks `Run this step's rollback?` and returns
whether a walk RAN; every caller stays on its bar when it did not:
`promptBarAction(hints, copy, step, i)` runs `r`/`g` itself (the automatic
bars used to `continue` the STEP loop: a declined `g`, a declined nearest,
or `r` with no rollback moved on with the step unrun and unlogged), the step
bar runs `r` inside its loop (`rolledBack`), the automatic failed-assert
prompt re-asks. The completion picker passes `ask = false` (a picked
number is deliberate). Failed-verify `o` needs a reason (empty → `No reason
given`, ask again). Tests: `tests/cli/stray-key.test.ts`, e2e "a stray key
while the command still runs" (`e2e-busy-pane.yaml`), "o then a bare
Enter" (`e2e-override.yaml`).

`q`/`quit` aborts (was: recorded a note + completed). `runInteractiveStepLoop`
installs one `onAbortSignal` handler on `process.on('SIGINT')` + `rl.on('SIGINT')`;
the raw-mode `readActionKey` Ctrl+C branch re-raises via
`process.kill(process.pid, 'SIGINT')` (raw mode swallows terminal SIGINT). The
handler cancels the executor, runs shared `finalizeRun()` (closes readline+logger,
writes `step_log` + `report.md`), calls `sessionManager.pauseSession`, prints the
resume hint, exits 130. Guarded by an `aborting` flag, removed in `finally`. JSONL
`session_end` still records `status: cancelled`.

## `--pic` multi-operator focus mode

The ONLY place `step.pic` drives control flow (elsewhere it's display/report
metadata). `resolveFocusPic(options.pic)` + `stepBelongsToFocus(step, focusPic)`
(exported from `run.ts`) gate the loop: with `focusPic` set and `skipOthers`
(not `--no-skip-others`), a step whose `pic` differs is auto-skipped via
`executor.skipStep(i)` + `logSkip(i)` BEFORE its `step_start`. No `pic` = shared
(shown to everyone); matching `pic` = own. Section headings never filtered.
Bare `--pic` → `$USER`; absent → focus off. Focused PIC becomes the session
operator. Not persisted (re-read on `resume`). `focusPic`/`skipOthers` are the
10th/11th params of `runInteractiveStepLoop`. `report merge <session...>`
(`src/lib/report-merge.ts` `mergeSessions`) consolidates operators' partial runs
of the same operation (keyed by `operation_file`); `mergeStepRecords` picks the
most-complete record per index (completed > failed > skipped > pending).
`assertSameRunbook` refuses sessions whose `group` or `environment` differ:
the merge is by step INDEX and the step list depends on the group, so two
groups merged paired unrelated steps into one "5/5 completed" report (seen in
a real tmux run). Anything new that changes the step list goes in that guard.

## Verify output cleaning & sidecar UX

`StepController.verifyOutput` passes pane captures through `cleanTerminalOutput()`
(`src/lib/assertions.ts`, strips ANSI/OSC, resolves `\r` overwrites) then
`stripCommandEcho(cleaned, command)` (the `${VAR}`-resolved command) then
`stripTrailingPrompt(text, promptLine)` — the pane slice ENDS with the next
shell prompt (unterminated last line), which would otherwise count as a line
for `line_count`/`all_lines_match` and break `equals`. `promptLine` is the
pane's cursor line (`CaptureBackend.promptLine?()` → `capturePaneCursorLine`,
`#{cursor_y}` + `capture-pane -S y -E y`), removed as a suffix; without it an
unterminated line ending in a prompt sigil is dropped. A failing `[v]` whose
check still holds a bare `$NAME` prints a "compared literally" hint
(`findShellVarRefs`, `src/lib/expect-lint.ts`; validate warns `expect-lint:`).
About `stripCommandEcho`: the pane
slice since step start begins with the echoed command, so without this both the
assertion and the highlighted tail would match the command text instead of its
OUTPUT. `stripCommandEcho` anchors on the **FIRST** consecutive run of the
command block (each output line matched by `endsWith` — the first echoed line
carries the prompt, continuation lines a PS2 `> ` prefix) since the echo always
precedes its output, then consumes any immediately-repeated copies whose leading
line is byte-identical to the anchor's (a genuine readline/SSH redraw), keeping
only what follows. Anchoring on first-plus-identical-repeats (NOT the last match)
is what stops a real RESULT line that merely *ends with* a short command — e.g.
`file.ls` after `ls` — from being dropped as if it were the echo. No-op fallback
when no command is passed or no echo is found (never makes a working capture
worse). `lines_match` checks (`src/lib/line-templates.ts`) carry `AssertResult.pattern`
(the compiled anchored pattern): `renderVerifyOutcome` prints `no line
matches: <template>` + `pattern:` on FAIL and highlights the matched line on
PASS; the `assert_result` event's `checks[].pattern` → `VerificationCheck.pattern`
→ report `pattern:` line (failures only). `${VAR}` in a template goes through
`substituteTemplateLiterals` (values stay literal) in `interpolateExpect`
and `substituteExpectVars`. `verifyOutput` also returns `detailed` (`assertOutputDetailed()` —
evaluates ALL checks, no short-circuit; `assertOutput` still short-circuits).
`verifyManualOutput` loops on `[v]` via `renderVerifyOutcome(detailed, expect,
{expand})` (PASS/FAIL header, per-check checklist, highlighted output tail
`VERIFY_OUTPUT_TAIL_LINES=12`). On FAIL, `promptAssertFailureAction` (single
key via `readActionKey`) offers `y` re-run / `o` / `r` / `c` (copy resolved
command) / `m` (full output) / `v` (re-capture) / Enter = back to the step bar
(`↩ Back to the step — not marked done.`; the non-sidecar automatic call
site passes `quitKey`, so only `q` stops the run there and Enter re-prompts,
unless stdin is closed). `stillRunning` (`paneLooksBusy(captureRef.pasteAnchor,
paneState)`, pure in `pane-enter-guard.ts`; the anchor stores the pre-paste
`promptRow` + `shell`) retitles it `⏳ Command may still be running — output
not final yet.`, puts `v` first and withholds `y=re-run`. `waitForCommand`'s
`quiet` result prints `⏸ … may still be running` instead of `✔ Finished.`
when `paneLooksBusy(watch, …)` (seen with a polling loop's `sleep` behind
ssh/`script`: the foreground program never changes). Still verifies. `y=re-run` is
offered only when `canRerun()` (sidecar, runnable command, pane with
`pasteCommand` + `paneState` + `sendEnter`): `rerunStepCommand` =
`pasteStepCommand(true)` → must arm → `runArmedStepPaste()` (the SAME
`pressArmedEnter` guard + `waitForCommand`) → verify again only on
`prompt`/`quiet`, else back to the bar. `[p]`/`[y]`/`[v]` and the re-run
share these step-scoped closures (`pasteStepCommand`, `runArmedStepPaste`,
`verifyStep`) — never duplicate the paste/Enter path. e2e: "failed verify:
y=re-run" (`e2e-rerun.yaml`).

## Pane naming + pinning (`[t]`, `--attach`)

`listTmuxPanes()` parses `list-panes -a -F` with `PANE_FIELD_SEP` (`|~|`),
NOT TAB: tmux 3.4 renders control characters in ANY format output as `_`,
so the old TAB split never parsed a row (the picker always fell back to the
raw-target prompt). `TmuxPaneCapture` addresses every tmux call via `pane()`
= the resolved `#{pane_id}`, never the positional target after attach:
closing an earlier pane renumbers the window, and `work:0.1` then pointed at
samaritan's own pane (real-tmux repro: `[p]` pasted into samaritan, whose
letters fired action keys). `describeTarget` reads the live name
(`paneNameOf`). Unit regression in `tests/lib/tmux-session.test.ts`.
**Unknown targets:** while ANY tmux server runs, `display-message -t
<unknown>` exits 0 with every field EMPTY, and `-t ''` means tmux's current
pane. `paneFormat` therefore asks for `#{pane_id}|~|<format>` and returns
`undefined` when the id is empty (and refuses a blank target); before, a
missing pane resolved to another session's pane and `ensureCapture`
re-attached our pipe to it (a CI flake whenever another test file held a
tmux session). Use `list-panes -t` (`validateTmuxTarget`) or `paneFormat`,
never a bare `display-message` result, to decide that a pane exists.

## Spawned `sessions:` (`bootstrapSessions`) — pane ids, never `:0.0`

Seen in a real tmux run, all fixed together: (1) panes were addressed as
`<tmuxName>:<i>.0`; with `base-index` / `pane-base-index` 1 (a common
tmux.conf) those do not exist, so no pipe opened and `[p]` printed "Pasted
into …:0.0" while nothing arrived. `createPane` now reads the pane id from
`new-session`/`new-window -P -F '#{pane_id}'` and `registerPane(name, '%N')`;
`TmuxSession.paneFor` falls back to `<tmuxName>:` (the active pane), never a
position. (2) Panes were registered under the SANITIZED name but looked up by
the YAML name, so `session: db.primary` said "No tmux pane attached"; the map
key is the YAML name, only the window name (`-n`) and pipe file are
sanitized. (3) The prompt wait only knew `$`: a root `#`, zsh `%` or `❯`
prompt waited the full 10 s PER session (`BOOTSTRAP_PROMPT_PATTERN`, for the
bootstrap wait only; `waitForPrompt`'s default is unchanged because `>` at a
line end is common in command output). (5) `env` was never applied:
`bootstrapSessions` now validates every name (`SHELL_VAR_NAME`) before any
pane opens, and after the connect + prompt wait types one `envExportLine`
per entry (leading space, single-quoted literal, `send-keys -l` then
Enter), then waits for the prompt again; `attachSidecarPane` names the env
it did NOT set. Real-tmux unit test + e2e `greeting=hi`. (4) The hint `tmux attach -t …` is
refused inside tmux; `attachHintLines(name, insideTmux)` prints the nested
split / `switch-client` forms there (`run` and `resume`). The real-tmux unit
test runs on a private server (`TMUX_TMPDIR`) so it can set `base-index`.

## One `pipe-pane` per pane — ownership + repair

tmux allows ONE `pipe-pane` per pane; a second `--attach`/`[t]` to the same
pane silently replaced ours (A's pipe file stopped growing → every `[v]`
reported `missing:`). `TmuxPaneCapture.attach()` writes a per-pane owner marker
(`paneOwnerFile(<#{socket_path}#{pane_id}>)` → `{captureId, pid, since}`,
mode 0600) in the PRIVATE `~/.samaritan/panes/` (0700) — never `tmpdir()`
(CodeQL js/insecure-temporary-file: predictable names in a world-writable dir
invite planted symlinks; and pane ids restart at `%0` per tmux server, hence
the socket in the key) — and returns the live
`previousOwner` it took over (printed via `paneTakeoverWarning`). The
`pipe-pane` capture files themselves (`TmuxSession.getPipeFilePath`,
`TmuxPaneCapture.getPipeFilePath`, both via `capturePipeFile()`) live in the
equally private `~/.samaritan/pipes/` (0700): `cat >>` creates them with the
default umask, and pane output can hold secrets. The path is single-quoted
for tmux's `sh -c` by `shellQuotePath` (a home dir may contain `'`).
`ensureCapture()` (optional on `CaptureBackend`) checks `#{pane_pipe}` + the
marker and re-attaches when closed or taken (`{status:'reattached', takenBy}`).
The loop's `repairCapture(sessionName)` runs at step start (before the offset
baseline) and inside `captureSinceStepStart`; a repair mid-step sets
`captureRef.interrupted`, and reads then come from `captureHistory()`
(`capture-pane -S -2000`, returns `{text, baseLine}` — `baseLine` = absolute
line of the first row) sliced by `sliceFromPaneLine` from the `[p]` paste
anchor, else `sliceFromLastCommandEcho` (both trimEnd'd so the prompt is last
again). **Paste anchor:** forward `[p]` records `captureRef.pasteAnchor`
`{pipeOffset, startLine = history_size + cursor_y}` BEFORE pasting (cleared at
step start and `[t]`); the pipe read starts at `max(stepOffset, pipeOffset)`
so an earlier attempt's output is never judged. Once scrollback is full
(`history-limit`, tmux default 2000 = `PANE_HISTORY_LINES`) `history_size`
stops growing and `startLine` points K rows too low, so `sliceFromPaneLine`
takes the command and walks back to the nearest echo at/before the anchor
(caught only in real tmux: the slice began at the output's last lines).
`teardown()` only closes the pipe + deletes the marker while it still owns
the pane. e2e: "two runs on one pane".

## Resume re-attaches the sidecar pane (`attach_target`)

`attachSidecarPane(sessionId, target, verb)` (run.ts) is the ONE attach path
for `run --attach` and `resume`: validate → `resolvePaneId()` → refuse when it
is samaritan's own pane (`isOwnPane`, `$TMUX_PANE`) → `attach()` →
`sessionManager.setAttachTarget(id, paneId)`. `[t]` saves the same way. ALWAYS
persist the STABLE `#{pane_id}` (`%3`), never the positional target: closing a
pane renumbers the window, and the old `work:0.0` then resolved to samaritan's
OWN pane (caught by the e2e). `resume` uses `--attach` ?? `session.attach_target`
(sidecar) and, like `run`, then SKIPS `bootstrapSessions` — an attached run
must not come back on spawned `sessions:` windows. With `sessions:` declared,
`attachSidecarPane` prints that they are not spawned and every step uses the
one pane (per-step `session:` ignored). Warns `Saved tmux pane … no longer exists` when
gone, passes the backend to the loop and tears it down after. e2e: "abort →
resume re-attaches the --attach pane".

## Resume never resumes blind (`src/lib/resume-state.ts`)

Pure helpers over the run's `events.jsonl` (`readRunEvents` in run.ts reads
either location). `resumeSession` order matters: parse → `prepareFlatOperation`
→ `runbookMismatches` BEFORE any executor, tmux spawn or pane attach.
- **Statuses:** `executor.resumeFromIndex(i, recordedStatus)` gives each
  earlier step its folded status (`recordedStatusOf` = `foldEvents`);
  env-filtered → `skipped`; no record → `completed` (resume `--from-step`,
  older logs). It used to mark EVERY earlier step completed: a skipped step
  then satisfied `needs` (seen in a real repro).
  A pending return stack (`pendingReturns`: stopped while a `needs`
  prerequisite or a `[b]` re-run-only step was up) restores the statuses up
  to its target and comes back there; see "`[b]` back" above.
- **Step list:** `session_start.steps` = `recordedStepsOf(flatSteps)`
  (`{label, name}`, names resolved). `runbookMismatches(events, now, i)`
  compares, by resolved name, every index with a fold record plus the resume
  index (from the recorded list when it never started). Any mismatch →
  a reconcile, never a silent shift (the original bug resumed on a
  different step and silently skipped one): `reconcileRunbook` matches by
  resolved name + occurrence (no fuzzy match), `reconcileTable` prints
  `Step | Recorded → Now | Disposition`, one `askOnce` `[y/N]`. Not `y`, or
  no recorded step list → `runbookChangedMessage` thrown (exit 1) as before.
  `y` → append `runbook_reconciled {map, steps, counts, resume_at,
  inserted?, changed?, return_stack?}` (never rewrite the log),
  `rekeySessionSteps` (numeric evidence/approval `step_id`s +
  `current_step_index`), re-read events. `readEvents` →
  `applyRunbookReconciles` rewrites `step`, `needs_goto.target`,
  `return_stack` (and a forward event's `label`) of every earlier event
  through each later map; removed recorded steps get NEGATIVE ids and
  `foldEvents` returns them as `removed` (report: `## Runbook changed during
  the run`, `### Recorded step …`), never in `steps` / counts. New steps
  before the resume point run first via `insertedDetour` frames
  (`inserted: true`, header `Next : back to … (new in the runbook …)`);
  the marker's `return_stack` is read by `pendingReturns`, so an abort on
  one resumes there. `command_hash` (sha256/12 of command + script) on
  `session_start.steps` drives `kept …, ⚠ command changed`. Steps after the
  resume point and never reached may change freely. `report merge`
  (`assertSameRunbook`) still refuses two step lists. Tests:
  `tests/lib/runbook-reconcile.test.ts`, `tests/cli/resume-safety.test.ts`.
- **Recap:** `interruptedStepRecap(events, i)` = everything recorded for the
  step since it last ended (`step_complete`/`step_skip`/`step_failed`), not
  only the latest attempt (an Enter from an earlier aborted attempt still
  counts), rollback `context` events excluded. The loop param `resumed`
  prints `recapLines` once after the heading (`resumedRecapShown`) and emits
  `user_input`/`resumed_after_abort` `{notes, pasted, enter_sent,
  verified?}` → `foldEvents` pushes `notes` onto the step.
- **Report keeps the interrupted attempt:** `foldEvents` counts run segments
  (one per `session_start`). A `step_start` whose index already has a
  `pending` record from an EARLIER segment carries over its `commands`,
  `notes`, `evidence`, `verification`, `confirmation`; a re-start in the same
  segment (`[b]`, needs-gate go-back) or of a finished step still replaces it.
  Before, the resumed step's notes and evidence vanished from `report.md`
  (seen in a real tmux repro). e2e "resume keeps the note and evidence".
- **Scrollback verify:** once (`resumedVerifyDone`), when the recap has a
  paste or Enter and the step has `expect`: `sliceFromLastCommandEcho(
  captureHistory())` must be ≥ 2 lines (a lone line is the un-run paste on
  the input line), then the SAME `verifyManualOutput` as `[v]` with that
  slice as the capture. PASS → `verifiedBeforeStop` (skips
  `confirmDoneWithNothingRun`) and `advance = advanceOnPass`. Nothing is
  written to the pane. e2e: "resume after [y] sent the command" (PASS,
  FAIL) and "resume after a [p] paste that was never run"
  (`e2e-resume-sent.yaml`). CLI: `tests/cli/resume-safety.test.ts`.

## Replaying a run (`--mock --from-run`, `run.capture_output`)

`loadReplay` (`src/lib/load-replay.ts`: run log, environment/group, variables)
→ `replayRun` (`src/lib/run-replay.ts`, pure). Shared by `runReplay` in run.ts
and `report evidence` (`src/lib/evidence-export.ts`). Read-only: it must never
create a session or emit an event.
- **Output source:** `assert_result.output`, or `pane_captured` with
  `source: 'completion'`. NEVER `evidence_captured`: on a passing verify it is
  the whole pane screen, and in a real run a wrong `expect` passed on an
  earlier step's output. The other `pane_captured` (automatic mode) is raw.
- **Steps** match through `reconcileRunbook` (names), never by index.
- **Variables:** `session_start.var_overrides` = only what `--var` / the start
  prompt set over the file (kept on the session, so `resume` emits it again);
  the rest is read from the file as it is now. An older log falls back to
  `session.variables`, with a warning.
- **Changed command:** compare the RESOLVED command with `command_displayed`;
  `command_hash` is over the authored text and misses another `--var`.
- **`recordOutputAtCompletion`** (step bar, just before a step completes) runs
  only with `run.capture_output`, and only when `outputRecorded` is false: a
  verify sets it, a paste and a new step clear it. No un-run paste, and the
  command must have been pasted or echoed, else an earlier step's output is
  recorded as this one's. `commandOutputOf` (assertions.ts) is the ONE
  cleaning shared with `verifyOutput`.
Tests: `tests/lib/run-replay.test.ts`, `tests/cli/replay-run.test.ts`, e2e
"run.capture_output" (`e2e-capture-output.yaml`).

## Retryable verification (`expect.retry`)

`StepController.runVerify` polls on a failed assertion: waits `interval`
(`parseInterval`: `5s`/`500ms`/`2m`/bare ms), re-captures, re-asserts up to `max`
times (`src/lib/retry-assert.ts`). Optional `expect.retry.while` (substring or
regex) only retries transient-matching failures (`isRetryableOutput`/`shouldRetry`).
Sleep is injectable via `StepControllerOptions.sleep` for tests. (`step.retry`
step-level command re-execution remains a ROADMAP item — unimplemented.)

## Auto-capture on verify

The first passing `[v]` verify per step auto-records the verified pane output as
a `command_output` EvidenceItem (`src/lib/verified-evidence.ts`
`buildVerifiedEvidenceItem`; `automatic`/`validated`, `metadata.source:'verify'`,
deduped per step). Content comes from the pane's **rendered screen**
(`capturePaneScreen()` → `tmux capture-pane -p -J`, optional
`CaptureBackend.captureScreen()`), NOT the raw `pipe-pane` slice used for the
assertion. `captureVerifiedEvidence` (in `run.ts`) takes a `captureScreen`
closure; falls back to `cleanTerminalOutput(rawSlice)`.

## tmux session name / reuse (`run.tmux_session`, `run.default_session`)

`OperationRunner.setupCapture()` is the ONE capture setup shared by `run` and
`resume`: sidecar `--attach` ?? `savedAttach` (`session.attach_target`) →
`attachSidecarPane` and NO `sessions:` spawn; else `sessions:` → `bootstrapSessions`.
The name comes from `resolveTmuxSessionName(run.tmux_session, vars, {sessionId,
env, operationId})` (default `samaritan-${SESSION_ID}`, sanitized). Before a
session record exists, `assertTmuxSessionResolvable` throws on an unresolved
`${VAR}`. `bootstrapSessions` returns `{ tmux, reused, adopted, created, waitingForLogin }`.
It opens every window first, then waits for all of them together
(`waitForFreshPane` → `freshPaneStatus`, pure: cursor row left of the cursor,
a known prompt still for 150 ms, any other row still for 400 ms / 1.5 s over
ssh, a login question = `question`: `env` is not typed). Never wait per
session in the loop, or on a list of prompt characters alone: a custom prompt
cost 10 s per wait.
Windows are named after the session key and registered by **pane id** (`%N`,
from `-P -F '#{pane_id}'`), never `<name>:<i>.0`, which breaks under
`base-index 1`. An existing session is reused: same-named windows are adopted
(no `ssh`, no prompt wait), and pipes are replaced without `-o`. `TmuxSession.owned`
(the creator tags `@samaritan_owner` = run id, so a resume after Ctrl+C owns it
again) decides teardown: owned → `kill-session`; adopted → only `pipe-pane`
close. `paneFor()` falls back to the FIRST registered pane, never `:0.0`.
`applyDefaultSession` (`src/lib/default-session.ts`) fills a missing
`session` inside `prepareFlatOperation` — AFTER the `variants.<env>` merge, so a
variant's rollback gets it too (the run's parsed copy only; `generate` never).
`sidecarAttachTarget()` is the one "attached pane replaces `sessions:`" rule
shared by `setupCapture` and the fail-fast check. `validate`'s rules live in
`lintRunConfig` (`src/lib/run-config-lint.ts`).
tmux 3.4 rewrites TAB in `-F` output to `_`, so use `TMUX_FIELD_SEP` (`<|>`).
e2e: `tests/e2e/sidecar-tmux.e2e.ts` (fixture `e2e-tmux-session-name.yaml`).

## Step-index persistence gotcha

The executor emits `step_completed` BEFORE advancing `currentStepIndex`, so the
event-driven save records a stale index. The interactive loop calls
`persistProgress()` (`updateSessionFromExecutor`) after every
`executeStepManually` to persist the post-advance index — without it, `resume`
repeats the just-completed step.

## Run artifacts

Every `run`/`resume` writes an append-only `events.jsonl` AND an always-on
`report.md` beside the operation at `<op-dir>/.samaritan-runs/<id>/` (helpers
`getRunDir`/`getRunLogPath`/`getRunReportPath` in `src/lib/session-persistence.ts`,
writable fallback to `~/.samaritan/sessions/<id>/`). `.samaritan-runs/` is
gitignored (force-add to commit). `session_start` carries the run identity
(`op`, `operation` = the name incl. ` (<group>)`, `environment`, `group` when
selected); `renderReport` prints them as `- Operation:` / `- Environment:` /
`- Group:` summary lines (`RUN_IDENTITY_FIELDS`), omitted for older logs. The
report sees ONLY events, never the `Operation`: a new axis or selection must
be emitted here or the report cannot show it. Events are folded into records by
`src/lib/session-log.ts` (`foldEvents`/`buildStepRecords`/`readEvents` — single
source of truth; the run loop reads through `createEventLogReader`, which
parses only the appended lines for the persisted `step_log` and the report). When adding a
`StepRecord` field, update the `foldEvents` case that populates it AND the
`renderStep` block that displays it. **Report sanitization:** every
command/output/evidence body goes through `cleanTerminalOutput()` then
`redactLocalPaths()` (`src/lib/path-redact.ts` — home `→ ~`, run dir + operation
dir stripped to relative tail; only absolute bases of length > 1). Keep any new
rendered path/command/output field routed through the same clean/redact pair.
`cleanTerminalOutput` also drops DCS strings, every ESC form (`ESC ( B`, `ESC =`),
applies backspaces and strips remaining control bytes; `renderReport` ends with
`stripControlChars` over the whole document so report.md is always plain UTF-8.

**Verification = final state.** `verifyOutput` emits ONE `assert_result` per
attempt carrying `checks` (full detailed checklist) + `output`; `foldEvents`
keeps the LATEST attempt (`pass`, `checks`, `output`) and counts
`attempts`/`failedAttempts`. Legacy events without `checks` still AND-fold one
check per event. A `user_input`/`override` event sets `verification.override`
`{by, at, reason}` → rendered `⚠️ OVERRIDDEN` + reason line, a heading suffix
and a summary line — never a bare `❌ FAIL`.
