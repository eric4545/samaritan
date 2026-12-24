import type { Operation, RollbackStep, Step } from '../models/operation';
import { childStepLabel } from './step-position';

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

/**
 * A parent that only groups its sub-steps: a heading, with nothing of its own
 * for the operator to do or answer. A parent WITH a command, a script, an
 * approval, a check or a gate is a step like any other, and its sub-steps
 * follow it. The one answer to "is this a section?" for every consumer.
 */
export function isSectionHeading(step: AnyStep): boolean {
  return (
    !!step.sub_steps?.length &&
    !step.command &&
    !step.script &&
    step.type !== 'approval' &&
    step.expect === undefined &&
    step.confirm === undefined &&
    !step.evidence?.required
  );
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

/**
 * Flatten `steps` and their `sub_steps` (pre-order), labelled like the
 * manual (`childStepLabel`: `1`, `1.2`, `1.2.1`). Covers `sub_steps` only,
 * not `variants` or rollback entries (`walkOperationSteps` does).
 */
export function flattenStepTree(steps: Step[]): FlatStepTree {
  const flat: FlatStepTree = { steps: [], labels: [] };
  const walk = (list: Step[], parent: string): void => {
    list.forEach((step, i) => {
      const label = childStepLabel(parent, i);
      flat.steps.push(step);
      flat.labels.push(label);
      if (step.sub_steps) walk(step.sub_steps, label);
    });
  };
  walk(steps, '');
  return flat;
}

/** `Step 1.2 (name)`: how `validate` names a step of a flattened tree. */
export function describeFlatStep(flat: FlatStepTree, k: number): string {
  return `Step ${flat.labels[k]} (${flat.steps[k].name})`;
}

/** A rollback entry with where it sits and what it can see. */
export interface PlacedRollbackEntry {
  entry: RollbackStep;
  /** `Step 1 (Deploy), rollback 2.1 (Restore)`, or `Rollback 2.1 (Restore)`. */
  where: string;
  /** Variables of the step (as in `env`, for a variant's list) it undoes. */
  ownerVariables: Record<string, any>;
  /** Set when the entry is in `variants.<env>.rollback`: it runs only there. */
  env?: string;
}

/**
 * Every rollback entry of the operation, at every depth of every list: each
 * step's (and sub-step's) `rollback`, its `variants.<env>.rollback` and
 * `rollback.steps`. `flattenStepTree` leaves them out, so a per-step check
 * that must hold for a rollback too walks both.
 */
export function rollbackEntries(
  operation: Pick<Operation, 'steps' | 'rollback'>,
): PlacedRollbackEntry[] {
  const list = (
    entries: RollbackStep[] | undefined,
    owner: string,
    ownerVariables: Record<string, any> = {},
    env?: string,
  ): PlacedRollbackEntry[] => {
    // A rollback entry has a step's `sub_steps`, so it is labelled like one.
    const flat = flattenStepTree((entries ?? []) as Step[]);
    return flat.steps.map((entry, k) => ({
      entry: entry as RollbackStep,
      where: `${owner} ${flat.labels[k]}${entry.name ? ` (${entry.name})` : ''}`,
      ownerVariables,
      env,
    }));
  };
  const flat = flattenStepTree(operation.steps);
  return [
    ...flat.steps.flatMap((step, k) => {
      const owner = `${describeFlatStep(flat, k)}, rollback`;
      return [
        ...list(step.rollback, owner, step.variables),
        ...Object.entries(step.variants ?? {}).flatMap(([env, variant]) =>
          list(
            variant?.rollback,
            `${owner} in ${env}`,
            { ...step.variables, ...variant?.variables },
            env,
          ),
        ),
      ];
    }),
    ...list(operation.rollback?.steps, 'Rollback'),
  ];
}

/**
 * The steps with a `timeline`, sub-steps included, each in the phase of its
 * TOP-LEVEL step: only top-level steps have a phase (a sub-step's own
 * `phase` is a validate warning), so the Gantt groups a sub-step with the
 * step it belongs to.
 */
export function timelineSteps<T extends Step>(steps: T[]): T[] {
  return steps.flatMap((top) =>
    flattenStepTree([top])
      .steps.filter((s) => s.timeline)
      .map((s) => (s === top ? top : ({ ...s, phase: top.phase } as T))),
  );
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
