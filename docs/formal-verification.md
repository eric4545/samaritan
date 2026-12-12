# Formal verification

SAMARITAN's core algorithms are proved correct in [Lean 4](https://lean-lang.org).
The proofs live in [`formal/`](https://github.com/eric4545/samaritan/tree/main/formal)
and use core Lean only (no Mathlib), so they check in seconds.

A proof is about a **model** of the code, not the TypeScript itself. Two
checks tie the model to the code:

| Check | Where | What it proves |
|---|---|---|
| The proofs | `formal/Samaritan/*.lean`, `lake build` | The model has the properties below, for every input. |
| Golden vectors | `formal/vectors/*.json`, `tests/formal/vectors.test.ts` | The real TypeScript returns what the model returns on ~3,300 generated inputs. |
| Vectors are fresh | CI job `Formal proofs (Lean)` | The committed vectors are what the proved model computes now. |

## What is proved

### `needs` prerequisite walk (`prerequisitesToRun`)

| Property | Graph |
|---|---|
| No prerequisite runs twice. | any |
| A completed need is never run again. | any |
| A step is never its own prerequisite. | any |
| Every step that runs is reachable from the step through unsatisfied needs: nothing extra runs, nothing behind a satisfied need is looked at. | any |
| Every unsatisfied need of a prerequisite runs before it. | accepted by `validate` |
| Everything the step needs through unsatisfied steps runs. | accepted by `validate` |

"Accepted by `validate`" means every dependency points to an earlier step:
a forward reference, a self reference or a cycle is a `validate` error.

### Cycle check and stable sort (`validateStepDeps`, `sortStepsByDependencies`)

| Property |
|---|
| The sort returns every step exactly once. |
| Every dependency is placed before its dependent. |
| Every step of a cycle is reported (no false negative). |
| A runbook `validate` accepts reports no cycle (no false positive), and the sort keeps document order. |
| Every reported step needs another reported step. |

The last row means a step that only **depends on** a cycle is reported too,
with the message "part of a dependency cycle".

### Operation-level rollback (`buildGlobalRollback`, `buildEffectiveRollback`)

| Property |
|---|
| The explicit `rollback.steps` come first, as authored. Without `aggregate_step_rollbacks` they are the whole plan. |
| A later step is undone before an earlier one. Within one step, its sub-steps are undone before the step itself. |
| One (sub-)step's own entries keep their authored order (restore, then verify the restore). |
| No entry is dropped or invented. |
| If step B `needs` step A, every rollback entry of B runs before any entry of A. |

### Resume (`pendingReturns`, the run loop's return stack)

| Property |
|---|
| After the loop top, every pending return is still ahead of the loop. Settling never moves the loop backward. |
| Starting a `needs` detour or a `[b]` re-run keeps the stack consistent. |
| If the last navigation event recorded the stack, `resume` restores that exact stack. An aborted run and an uninterrupted one continue from the same state. |

The run loop's settle step is code inside `run.ts`, not an exported
function. Its model was written from the code and is not checked by vectors.
`pendingReturns` is.

### `report merge` (`mergeStepRecords`)

| Property |
|---|
| The merged status is at least as complete as every record of the step, and is one of them. |
| A step completed by anyone is completed in the merge. |
| The merged **status** does not depend on the order the sessions are given. |
| Who is **credited** (`executed_by`) on a tie does depend on that order: the first session listed wins. |

### Executor counters

| Property |
|---|
| `completedSteps`, `failedSteps`, `skippedSteps` and `waitingSteps` always equal the number of steps (not left out by `when:`) with that status, after every navigation and after `resume`. |
| Their sum never exceeds `totalSteps`: progress never passes 100 %. |

Writing this proof surfaced a counter drift. `skipStep` and
`executeStepManually` raised the new counter without lowering the old one,
and `executeStepManually` also counted steps left out by `when:`. Two
completions of one step read `2/2 completed`. No CLI path is known to do
this today. Both methods now lower the old counter first, like
`revisitStep` and `goToStep`.

### `[y]` guarded Enter (`checkEnterSafe`, `commandFinished`)

| Property |
|---|
| Enter is sent **if and only if** the pane is the same live pane, accepts input, is not in copy mode, is not synchronized, runs the same program, printed nothing, and its cursor, scrollback and prompt line are unchanged since the paste. |
| A finished command (`prompt` or `quiet`) requires output after Enter, 300 ms of quiet, and the shell back in front. `quiet` needs 3 s. |

### `[p]` paste text (`normalizePasteText`)

| Property |
|---|
| The pasted text holds no carriage return. It never ends with a newline, so pasting alone never presses Enter. |
| A command with neither is pasted exactly as written. Normalizing twice changes nothing. |
| Every line break (LF, CR or CRLF) becomes exactly one LF. No line is joined or added. |

### Manual step numbers (`childStepLabel`, `multiEnvStepLabel`, `indexToLetters`)

| Property |
|---|
| No two steps get the same single-env number (`1.2.1`). |
| No two steps get the same multi-env number (`1b1`), and the letters (`a` … `z`, `aa`, …) never repeat. |
| A single-env number and a multi-env number name the same step only when they are the same step, so the `[b]`/`[j]` picker and `--from-step`, which accept both, can never pick the wrong one. |
| `childStepLabel` builds exactly the proved label. |

`tests/manuals/step-numbering.test.ts` checks that the manuals print these numbers.

### Rollback links (`rollbackAnchors`, under `aggregate_step_rollbacks`)

| Property |
|---|
| No two steps' rollback links share an anchor. |
| Every step with a rollback gets a link, and each anchor is the one its heading gets. |
| The search for a free heading number always ends. |
| When no two step names collide, every heading stays `Rollback for "<name>"`: the manual is unchanged. |

Writing this model surfaced a broken link. The anchor was built with an
ASCII-only slug, so `Deploy app` and `Deploy-App` shared one, as did every
name written in a non-Latin script (all became `rollback-for`). Both inline
links then jumped to the second step's undo, and the first step's undo
appeared without its heading. The anchor is now the slug GitHub gives the
heading (checked against github-slugger), and a later colliding name gets
`Rollback for "Deploy-App" (2)`. The proof takes one fact about that slug as
given, that appending ` (k)` to a heading appends `-k` to its anchor;
`tests/lib/anchor.test.ts` checks it.

## Working on the proofs

Install [elan](https://github.com/leanprover/elan). It reads the toolchain
version from `formal/lean-toolchain`.

```bash
npm run formal:build     # check every proof (lake build)
npm run formal:vectors   # regenerate formal/vectors/*.json
npm test tests/formal/   # the TypeScript against the vectors
```

When you change one of the functions above:

1. Change the matching model in `formal/Samaritan/` so it does what the new
   code does, and repair the proofs.
2. Regenerate the vectors and commit them with the code.
3. `npm test tests/formal/` must pass. If it fails, the code and the model
   disagree. Find out which one is wrong: do not edit the JSON by hand.
