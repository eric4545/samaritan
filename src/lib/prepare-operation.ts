import { createHash } from 'node:crypto';
import type { Operation } from '../models/operation';
import { applyDefaultSession } from './default-session';
import { type FlatStep, flattenForEnv } from './flat-steps';
import type { RecordedStep } from './resume-state';
import { substituteVariables } from './step-resolution';

/** The flat step list as a run shows it, recorded on `session_start`. */
export function recordedStepsOf(flatSteps: FlatStep[]): RecordedStep[] {
  return flatSteps.map((f) => {
    const what = [f.step.command, f.step.script].filter(Boolean).join('\n');
    return {
      label: f.label,
      name: f.step.name,
      ...(what
        ? {
            command_hash: createHash('sha256')
              .update(what)
              .digest('hex')
              .slice(0, 12),
          }
        : {}),
    };
  });
}

/**
 * The run's working copy of an operation: every step flattened in authored
 * order (env-filtered ones flagged, so step numbers stay stable), step names
 * resolved, `variants.<env>` merged, and `run.default_session` applied.
 */
export function prepareFlatOperation(
  operation: Operation,
  targetEnv: string,
  vars: Record<string, any> = {},
): {
  flatSteps: FlatStep[];
  execOperation: Operation;
} {
  // All steps are included in flatSteps (with filteredByEnv flag) so that
  // authored step numbers are stable — `--from-step N` always means the Nth
  // step the author wrote, not the Nth step after env filtering.
  // A run always has one environment (and one group), so every `${VAR}` in
  // a step NAME can be resolved up front: the heading, `Next :`, the [b]/[j]
  // picker, `step_start` and so report.md all show `Deploy web-server`, not
  // `Deploy ${APP}`. The authored name is kept for `needs` matching.
  // `operation` comes from `parseOperationFile`, which already applied
  // `withInheritedSessions`: a sub-step's or rollback entry's `session` is
  // the one `[p]` uses, the manual shows and lint checks.
  const flatSteps = flattenForEnv(operation.steps, targetEnv).map((flat) => {
    const name = substituteVariables(flat.step.name, vars, flat.step.variables);
    return name === flat.step.name
      ? flat
      : {
          ...flat,
          authoredName: flat.step.name,
          step: { ...flat.step, name },
        };
  });
  const execOperation = { ...operation, steps: flatSteps.map((f) => f.step) };
  // After the variant merge, so a `variants.<env>.rollback` entry gets the
  // default too. Run-time only: `generate` never sees this copy.
  applyDefaultSession(execOperation);
  return { flatSteps, execOperation };
}
