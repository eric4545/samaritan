---
paths:
  - "src/lib/step-deps.ts"
  - "src/lib/global-rollback.ts"
  - "src/lib/resume-state.ts"
  - "src/lib/report-merge.ts"
  - "src/lib/executor.ts"
  - "src/lib/pane-enter-guard.ts"
  - "src/lib/tmux-session.ts"
  - "src/lib/anchor.ts"
  - "src/lib/step-position.ts"
  - "src/lib/letter-sequence.ts"
  - "formal/**"
  - "tests/formal/**"
---

# Proved functions: change the Lean model with the code

These files hold functions with Lean 4 proofs in `formal/Samaritan/`
(table in `formal/README.md`, properties in `docs/formal-verification.md`):
`prerequisitesToRun`, `sortStepsByDependencies`, the cycle check,
`buildGlobalRollback` / `buildEffectiveRollback`, `pendingReturns`,
`mergeStepRecords`, the `OperationExecutor` counters, `checkEnterSafe`,
`commandFinished`, `normalizePasteText`, the step numbers
(`childStepLabel`, `multiEnvStepLabel`, `indexToLetters`) and the rollback
link table `rollbackAnchors` (`Manual.lean`). The run loop's return-stack
settle (run.ts) is modelled in `Resume.lean` too, without vectors.

`tests/formal/vectors.test.ts` runs the real functions on
`formal/vectors/*.json`, the answers of the PROVED model. When it fails, the
code and the model disagree: decide which one is wrong. Never edit the JSON
by hand, and never regenerate the vectors from a model you did not change to
make a red test green.

Changing one of these functions:

1. Change the model in `formal/Samaritan/<File>.lean` to the new behaviour
   and repair the proofs (`npm run formal:build`). If a proved property no
   longer holds, that is a behaviour change: say so in the PR.
2. `npm run formal:vectors` and commit `formal/vectors/` with the code.
   CI (`Formal proofs (Lean)`) fails when the committed vectors are stale.
3. `npm test tests/formal/`.

Executor counters: every status change lowers the OLD status's counter
first (`uncount`), and a step `excludeSteps` left out never counts.
`skipStep` and `executeStepManually` did not, and a step done twice read
`2/2 completed` (found by the proof, `Executor.lean`).

Rollback links: the anchor is `headingSlug` (GitHub's slug), never
`slugify`, and every renderer reads ONE `rollbackAnchors` table for both the
inline link and the Plan heading. `slugify` gave `Deploy app` / `Deploy-App`
(and `Scale up` / `Scale_up`) one anchor: the links jumped to the wrong undo
(found writing `Manual.lean`). The proof assumes `headingSlug(h + " (k)") =
headingSlug(h) + "-k"`; `tests/lib/anchor.test.ts` checks it.

Lean is not on CI's npm path: no Node test may need `lake`. Toolchain
without elan's download host: conda-forge `lean4` (micromamba).
