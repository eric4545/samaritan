import type { RollbackStep, Step } from '../models/operation';
import type { StepDepGraph } from './step-deps';

/**
 * True when a rollback step has any renderable content — its own body
 * (command / instruction / script / expect) or nested sub_steps. Used to gate
 * rollback rendering uniformly across every manual format, replacing the
 * copy-pasted `rb && (rb.command || rb.instruction || ...)` guards. Acts as a
 * type guard so callers narrow `RollbackStep | undefined` to `RollbackStep`.
 */
export function hasRollbackContent(
  rb: RollbackStep | undefined,
): rb is RollbackStep {
  return (
    !!rb &&
    (!!rb.command ||
      !!rb.instruction ||
      !!rb.script ||
      rb.expect != null ||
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
 * provenance survives. Generic so `EffectiveRollbackStep[]` stays that type.
 */
export function filterRollbackByEnv<T extends RollbackStep>(
  rollback: T[],
  targetEnv: string,
): T[] {
  return rollback.flatMap((rb): T[] => {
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

/** A rollback entry's own body, not counting its sub-steps. */
function hasOwnRollbackContent(rb: RollbackStep): boolean {
  return !!(rb.command || rb.instruction || rb.script || rb.expect != null);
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
 * entries for `targetEnv` (`filterRollbackByEnv`): what a single-environment
 * manual folds into its aggregated Rollback Plan.
 */
export function scopeStepRollbacksToEnv(
  steps: Step[],
  targetEnv: string,
): Step[] {
  return steps.map((step) => {
    if (!step.rollback && !step.sub_steps) return step;
    return {
      ...step,
      ...(step.rollback
        ? { rollback: filterRollbackByEnv(step.rollback, targetEnv) }
        : {}),
      ...(step.sub_steps
        ? { sub_steps: scopeStepRollbacksToEnv(step.sub_steps, targetEnv) }
        : {}),
    };
  });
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
