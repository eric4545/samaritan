import type { Operation, RollbackStep, Step } from '../models/operation';
import type { StepDepGraph } from './step-deps';
import {
  mergeStepVariant,
  shouldRenderStepForEnvironment,
} from './step-resolution';

/**
 * True when a rollback step has any renderable content — its own body
 * (work, a gate such as an approval, or a description) or nested sub_steps. Used to gate
 * rollback rendering uniformly across every manual format, replacing the
 * copy-pasted `rb && (rb.command || rb.instruction || ...)` guards. Acts as a
 * type guard so callers narrow `RollbackStep | undefined` to `RollbackStep`.
 */
export function hasRollbackContent(
  rb: RollbackStep | undefined,
): rb is RollbackStep {
  return (
    !!rb &&
    (hasOwnRollbackContent(rb) ||
      (rb.sub_steps != null && rb.sub_steps.length > 0))
  );
}

/**
 * Filter a rollback step list to the entries that apply to the target
 * environment, at EVERY level: a `when:` on a nested sub-step is honored like
 * one on a top-level entry. An entry with no `when` (or an empty list)
 * applies to all environments. A grouping entry whose sub-steps all belong to
 * other environments, with no content of its own, is dropped too. Entries
 * nothing was filtered from are returned as they are (not copied), so their
 * provenance survives; one with `variants.<targetEnv>` is resolved for it. Generic so `EffectiveRollbackStep[]` stays that type.
 */
export function filterRollbackByEnv<T extends RollbackStep>(
  rollback: T[],
  targetEnv: string,
): T[] {
  return rollback.flatMap((authored): T[] => {
    const rb = mergeStepVariant(authored, targetEnv);
    if (!rollbackAppliesToEnv(rb, targetEnv)) return [];
    if (!rb.sub_steps || rb.sub_steps.length === 0) return [rb];
    const subSteps = filterRollbackByEnv(rb.sub_steps, targetEnv);
    if (
      subSteps.length === rb.sub_steps.length &&
      subSteps.every((sub, i) => sub === rb.sub_steps?.[i])
    )
      return [rb];
    if (subSteps.length === 0 && !hasOwnRollbackContent(rb)) return [];
    return [{ ...rb, sub_steps: subSteps }];
  });
}

/**
 * Whether a rollback entry's OWN `when:` includes `targetEnv` (no `when`, or
 * an empty list, = every environment). Renderers check it per entry and skip
 * one that does not apply, so its siblings keep their authored numbers.
 */
export function rollbackAppliesToEnv(
  rb: RollbackStep,
  targetEnv: string,
): boolean {
  return !rb.when || rb.when.length === 0 || rb.when.includes(targetEnv);
}

/**
 * A rollback entry's own body, not counting its sub-steps. The run stops at
 * an approval, a `confirm:` or required evidence with no command too, so a
 * manual must not leave such an entry out.
 */
function hasOwnRollbackContent(rb: RollbackStep): boolean {
  return !!(
    rb.command ||
    rb.instruction ||
    rb.script ||
    rb.expect != null ||
    rb.type === 'approval' ||
    rb.confirm != null ||
    rb.evidence?.required ||
    rb.description?.trim()
  );
}

/**
 * Recursively filter a `RollbackStep[]` to only entries applicable to the
 * target environment, including nested `sub_steps`. A rollback step with no
 * `when` (or an empty `when` list) applies to all environments. Used to
 * filter explicit `rollback.steps` from a `RollbackPlan` before passing them
 * to `buildEffectiveRollback`, so when-gated entries do not appear in manuals
 * for non-matching environments.
 */
export function filterRollbackStepsForEnvironment(
  steps: RollbackStep[],
  targetEnv: string,
): RollbackStep[] {
  return steps
    .filter((rb) => rollbackAppliesToEnv(rb, targetEnv))
    .map((rb) => {
      if (!rb.sub_steps || rb.sub_steps.length === 0) return rb;
      return {
        ...rb,
        sub_steps: filterRollbackStepsForEnvironment(rb.sub_steps, targetEnv),
      };
    });
}

/**
 * Steps (and their sub-steps) with every `rollback` list narrowed to the
 * entries for `targetEnv` (`filterRollbackByEnv`) and the variables and
 * rollback its `variants.<targetEnv>` sets: what a single-environment manual
 * folds into its aggregated Rollback Plan.
 */
export function scopeStepRollbacksToEnv(
  steps: Step[],
  targetEnv: string,
): Step[] {
  return steps.map((step) => {
    const { rollback, variables } = mergeStepVariant(step, targetEnv);
    if (!rollback && !step.sub_steps) return step;
    return {
      ...step,
      variables,
      ...(rollback
        ? { rollback: filterRollbackByEnv(rollback, targetEnv) }
        : {}),
      ...(step.sub_steps
        ? { sub_steps: scopeStepRollbacksToEnv(step.sub_steps, targetEnv) }
        : {}),
    };
  });
}

/** A rollback entry with what it is in each environment of a manual. */
interface PerEnvEntry extends RollbackStep {
  byEnv?: Record<string, RollbackStep | undefined>;
}

/**
 * What a rollback entry is in `env`, for a manual with one column per
 * environment: `undefined` when it does not apply there. Every such cell
 * reads its entry through this; the entry comes from `withRollbackPerEnv`.
 */
export function rollbackEntryIn(
  rb: PerEnvEntry,
  env: string,
): RollbackStep | undefined {
  const entry = rb.byEnv ? rb.byEnv[env] : mergeStepVariant(rb, env);
  return entry && rollbackAppliesToEnv(entry, env) ? entry : undefined;
}

/** One environment's rollback list, its owner's variables under each entry. */
function resolveEntries(
  list: RollbackStep[],
  env: string,
  owner: Record<string, any> | undefined,
): RollbackStep[] {
  return list.map((authored) => {
    const rb = mergeStepVariant(authored, env);
    const variables = { ...owner, ...rb.variables };
    return {
      ...rb,
      variables,
      ...(rb.sub_steps && {
        sub_steps: resolveEntries(rb.sub_steps, env, variables),
      }),
    };
  });
}

/**
 * One row per entry position, with that position's entry in each environment.
 * The row itself is the base list's entry (its name labels the row), or the
 * first environment's when only a variant has one.
 */
function rowsOf(
  base: RollbackStep[],
  lists: { env: string; entries: RollbackStep[] }[],
): PerEnvEntry[] {
  const count = Math.max(base.length, ...lists.map((l) => l.entries.length));
  return Array.from({ length: count }, (_, k) => {
    const row = base[k] ?? lists.find((l) => l.entries[k])?.entries[k];
    return {
      ...row,
      byEnv: Object.fromEntries(lists.map((l) => [l.env, l.entries[k]])),
      ...(row.sub_steps && {
        sub_steps: rowsOf(
          row.sub_steps,
          lists.map((l) => ({
            env: l.env,
            entries: l.entries[k]?.sub_steps ?? [],
          })),
        ),
      }),
    };
  });
}

/**
 * The operation with every rollback list laid out for a manual with one
 * column per environment. Such a manual walks the base steps, so a cell used
 * to show the base entry with the base variables: `variants.production` was
 * lost, and the production column told the operator to undo the wrong target.
 * A step `when:` leaves out of an environment has nothing to undo there.
 */
export function withRollbackPerEnv(operation: Operation): Operation {
  const envs = (operation.environments ?? []).map((e) => e.name);
  const layOut = (
    base: RollbackStep[] | undefined,
    listIn: (env: string) => Pick<Step, 'rollback' | 'variables'> | undefined,
  ): RollbackStep[] =>
    rowsOf(
      (base ?? []).filter(hasRollbackContent),
      envs.map((env) => {
        const owner = listIn(env);
        const entries = (owner?.rollback ?? []).filter(hasRollbackContent);
        return { env, entries: resolveEntries(entries, env, owner?.variables) };
      }),
    );
  const visit = (steps: Step[], runsIn: (env: string) => boolean): Step[] =>
    steps.map((step) => {
      const runs = (env: string) =>
        runsIn(env) && shouldRenderStepForEnvironment(step, env);
      const rollback = layOut(step.rollback, (env) =>
        runs(env) ? mergeStepVariant(step, env) : undefined,
      );
      return {
        ...step,
        ...(rollback.length > 0 && { rollback }),
        ...(step.sub_steps && { sub_steps: visit(step.sub_steps, runs) }),
      };
    });
  const plan = operation.rollback;
  return {
    ...operation,
    steps: visit(operation.steps ?? [], () => true),
    ...(plan?.steps && {
      rollback: {
        ...plan,
        steps: layOut(plan.steps, () => ({ rollback: plan.steps })),
      },
    }),
  };
}

/**
 * Find the nearest EARLIER step that has a usable rollback, for the run loop's
 * `[r]` fallback when the current step has none of its own.
 *
 * Search order:
 *  1. If a dependency graph is supplied and `fromIndex` has `needs`, walk the
 *     needs chain (breadth-first, nearest — highest index — first) looking for a
 *     step with rollback content.
 *  2. Otherwise (or if the chain yields nothing) scan `fromIndex-1 … 0` in
 *     document order.
 *
 * `isCandidate` (e.g. "status === completed") further filters which steps may be
 * offered — the run loop only offers undoing steps that actually ran.
 * Returns the matched step index + its content-bearing rollback entries, or
 * undefined when nothing qualifies anywhere.
 */
export function findNearestRollbackSource(
  steps: Step[],
  fromIndex: number,
  opts: {
    graph?: StepDepGraph;
    isCandidate?: (index: number) => boolean;
    /** When set, rollback entries are filtered to those whose `when` matches. */
    targetEnv?: string;
  } = {},
): { stepIndex: number; rollback: RollbackStep[] } | undefined {
  const isCandidate = opts.isCandidate ?? (() => true);

  /** Returns the env-filtered, content-bearing rollback for step `idx`. */
  const pickRollback = (idx: number): RollbackStep[] => {
    const raw = (steps[idx].rollback ?? []).filter(hasRollbackContent);
    return opts.targetEnv ? filterRollbackByEnv(raw, opts.targetEnv) : raw;
  };

  const qualifies = (idx: number): boolean =>
    idx >= 0 &&
    idx < steps.length &&
    pickRollback(idx).length > 0 &&
    isCandidate(idx);

  const pick = (idx: number) => ({
    stepIndex: idx,
    rollback: pickRollback(idx),
  });

  // 1. Needs-chain BFS (nearest dependency first).
  if (opts.graph) {
    const seen = new Set<number>();
    // Direct needs, nearest (highest index) first.
    let frontier = [...opts.graph.needsByIndex[fromIndex]].sort(
      (a, b) => b - a,
    );
    while (frontier.length > 0) {
      const next: number[] = [];
      for (const idx of frontier) {
        if (seen.has(idx)) continue;
        seen.add(idx);
        if (qualifies(idx)) return pick(idx);
        next.push(...opts.graph.needsByIndex[idx]);
      }
      frontier = next.sort((a, b) => b - a);
    }
  }

  // 2. Document-order scan backwards.
  for (let idx = fromIndex - 1; idx >= 0; idx--) {
    if (qualifies(idx)) return pick(idx);
  }

  return undefined;
}
