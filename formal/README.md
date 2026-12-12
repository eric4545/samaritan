# formal/: Lean 4 proofs of SAMARITAN's core algorithms

Core Lean only (no Mathlib). The toolchain version is in `lean-toolchain`.

| File | TypeScript it models |
|---|---|
| `Samaritan/Needs.lean` | `prerequisitesToRun` (`src/lib/step-deps.ts`) |
| `Samaritan/TopoSort.lean` | `sortStepsByDependencies`, cycle check in `validateStepDeps` |
| `Samaritan/Rollback.lean` | `buildGlobalRollback`, `buildEffectiveRollback` (`src/lib/global-rollback.ts`) |
| `Samaritan/Resume.lean` | `pendingReturns` (`src/lib/resume-state.ts`), the run loop's return stack |
| `Samaritan/Merge.lean` | `mergeStepRecords` (`src/lib/report-merge.ts`) |
| `Samaritan/Executor.lean` | `OperationExecutor` counters (`src/lib/executor.ts`) |
| `Samaritan/EnterGuard.lean` | `checkEnterSafe`, `commandFinished` (`src/lib/pane-enter-guard.ts`) |
| `Samaritan/Paste.lean` | `normalizePasteText` (`src/lib/tmux-session.ts`) |
| `Samaritan/Manual.lean` | `childStepLabel`, `multiEnvStepLabel` (`src/lib/step-position.ts`), `indexToLetters`, `rollbackAnchors` (`src/lib/anchor.ts`) |
| `Vectors.lean` | writes `vectors/*.json`, checked by `tests/formal/vectors.test.ts` |

```bash
lake build         # check every proof
lake exe vectors   # regenerate vectors/ (commit them with the code)
```

What each file proves, and how to change a modelled function:
`docs/formal-verification.md`.
