import type { Operation, Step } from '../models/operation';
import { intersectWhen } from '../operations/import-scope';
import { copyStepSource } from '../operations/step-source';
import { NO_SHARED_ENVIRONMENT } from './step-scope';

/**
 * A sub-step runs only where every step around it runs. The run, `needs` and
 * the single-environment manuals reach a sub-step through its parent, so they
 * get this for free. A table with one column per environment (and `diff`)
 * checks each row on its own: give it the narrowed `when:`.
 */
function inheritWhen(steps: Step[], outer?: string[]): Step[] {
  let changed = false;
  const out = steps.map((step) => {
    const narrowed = intersectWhen(step.when, outer);
    // Never `[]`: an empty list means every environment.
    const when = narrowed?.length === 0 ? [NO_SHARED_ENVIRONMENT] : narrowed;
    const subSteps = step.sub_steps && inheritWhen(step.sub_steps, when);
    if (when === step.when && subSteps === step.sub_steps) return step;
    changed = true;
    const scoped: Step = { ...step, when, sub_steps: subSteps };
    copyStepSource(step, scoped);
    return scoped;
  });
  return changed ? out : steps;
}

export function withInheritedWhen<T extends Pick<Operation, 'steps'>>(
  operation: T,
): T {
  const steps = inheritWhen(operation.steps ?? []);
  return steps === operation.steps ? operation : { ...operation, steps };
}
