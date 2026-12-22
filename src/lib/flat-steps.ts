import type { Step } from '../models/operation';
import { childStepLabel } from './step-position';
import {
  mergeStepVariant,
  shouldRenderStepForEnvironment,
} from './step-resolution';
import { isSectionHeading } from './step-walk';

/** One step of the flat list a run walks. */
export interface FlatStep {
  step: Step;
  /** The name as written in the YAML; `needs` references match this one. */
  authoredName?: string;
  label: string;
  filteredByEnv?: boolean;
}

/** True when a step still says something with every sub-step left out. */
const hasOwnContent = (step: Step): boolean =>
  !!step.instruction || !!step.evidence || !isSectionHeading(step);

/**
 * Flatten `steps` and their sub-steps (pre-order) for one environment. Every
 * step stays in the list, so the authored numbers hold and `--from-step N`
 * means the authored step N; the ones the environment leaves out are marked
 * `filteredByEnv`:
 *  - a step whose `when:` does not name the environment, and all under it;
 *  - a parent with no content of its own whose sub-steps are all left out.
 *
 * Each step is resolved with `mergeStepVariant(step, targetEnv)` here, once,
 * so everything downstream — display, `[p]`, `[v]`, evidence, rollback —
 * sees the same `variants.<env>` overrides `generate manual --env` renders.
 */
export function flattenForEnv(
  steps: Step[],
  targetEnv: string,
  prefix = '',
  inheritFiltered = false,
): FlatStep[] {
  return steps.flatMap((authored, i) => {
    const step = mergeStepVariant(authored, targetEnv);
    const label = childStepLabel(prefix, i);
    const leftOut =
      inheritFiltered || !shouldRenderStepForEnvironment(step, targetEnv);
    const children = flattenForEnv(
      step.sub_steps ?? [],
      targetEnv,
      label,
      leftOut,
    );
    const emptied =
      children.length > 0 &&
      children.every((c) => c.filteredByEnv) &&
      !hasOwnContent(step);
    return [
      { step, label, filteredByEnv: leftOut || emptied || undefined },
      ...children,
    ];
  });
}
