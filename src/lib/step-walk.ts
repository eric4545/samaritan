import type { Operation, RollbackStep, Step } from '../models/operation';

export type AnyStep = Step | RollbackStep;

/**
 * Every step under `steps`: each step, its `variants.<env>` (as a step named
 * `<name> [variants.<env>]` holding only what the variant sets), its
 * sub-steps and its own rollback.
 */
export function* walkSteps(steps: AnyStep[] | undefined): Generator<AnyStep> {
  for (const step of steps ?? []) {
    yield step;
    for (const [env, variant] of Object.entries(
      (step as Step).variants ?? {},
    )) {
      yield {
        ...variant,
        name: `${step.name || '(rollback)'} [variants.${env}]`,
        rollback: undefined,
      } as AnyStep;
      yield* walkSteps(variant?.rollback as AnyStep[] | undefined);
    }
    yield* walkSteps(step.sub_steps);
    yield* walkSteps((step as Step).rollback);
  }
}

/**
 * Every step a lint pass must see: steps, sub-steps, each step's `rollback`
 * and the operation-level `rollback.steps`. Lint passes share this walker so
 * none of them silently skips a rollback command or expect.
 */
export function* walkOperationSteps(
  operation: Pick<Operation, 'steps' | 'rollback'>,
): Generator<AnyStep> {
  yield* walkSteps(operation.steps);
  yield* walkSteps(operation.rollback?.steps);
}

/** Display name for a step; rollback steps may have none. */
export function stepDisplayName(step: AnyStep): string {
  return step.name || '(rollback)';
}

/**
 * Step IDs used by more than one step anywhere in the tree (sub-steps
 * included: `--from-step`, `if: steps.<id>…` and `needs` address a step by
 * its id at any depth), each with the labels of the steps that carry it.
 */
export function duplicateStepIds(
  steps: Step[],
): { id: string; positions: string[]; steps: Step[] }[] {
  const flat = flattenStepTree(steps);
  const byId = new Map<string, number[]>();
  flat.steps.forEach((step, k) => {
    if (step.id) byId.set(step.id, [...(byId.get(step.id) ?? []), k]);
  });
  return [...byId]
    .filter(([, at]) => at.length > 1)
    .map(([id, at]) => ({
      id,
      positions: at.map((k) => flat.labels[k]),
      steps: at.map((k) => flat.steps[k]),
    }));
}

export function formatDuplicateStepId(dup: {
  id: string;
  positions: string[];
}): string {
  return `Duplicate step ID: ${dup.id} (steps ${dup.positions.join(', ')})`;
}

/** A step tree flattened in document order, labelled like the manual. */
export interface FlatStepTree {
  steps: Step[];
  labels: string[];
}

/** Flatten `steps` and their `sub_steps` (pre-order) with dotted labels. */
export function flattenStepTree(steps: Step[], prefix = ''): FlatStepTree {
  const flat: FlatStepTree = { steps: [], labels: [] };
  steps.forEach((step, i) => {
    const label = prefix ? `${prefix}.${i + 1}` : `${i + 1}`;
    flat.steps.push(step);
    flat.labels.push(label);
    if (step.sub_steps?.length) {
      const sub = flattenStepTree(step.sub_steps, label);
      flat.steps.push(...sub.steps);
      flat.labels.push(...sub.labels);
    }
  });
  return flat;
}

/** Every name a `capture:` sets in these steps (defined at run time). */
export function capturedVariableNames(steps: Iterable<AnyStep>): Set<string> {
  const names = new Set<string>();
  for (const step of steps) {
    for (const name of Object.keys((step as Step).capture ?? {})) {
      names.add(name);
    }
  }
  return names;
}
