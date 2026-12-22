/**
 * A sub-step is a step that lives inside another one, so it sees what its
 * parent sees: the parent's `variables:` are in scope for the sub-step, and
 * the sub-step's own `variables:` add to them or override them.
 *
 * Applied ONCE, at parse time, so every consumer (manuals, run, validate,
 * lint) reads the merged `step.variables` without a scope walk of its own.
 * The same rule for every nested list:
 *   - `sub_steps` of a step,
 *   - the `sub_steps` of a rollback entry, at every depth (an entry itself
 *     gets its owning step's variables where it is used: every consumer
 *     merges them then, for the environment, variant included),
 *   - `sub_steps` / `rollback` of a `variants.<env>` override (the step's
 *     variables in that environment).
 * A parent whose `variants.<env>.variables` change a value passes that
 * environment's value down too: the child gets `variants.<env>.variables`
 * holding its whole scope there, which `mergeStepVariant` (every consumer's
 * one variant merge) lays over its base variables.
 * Copies, never mutates: a parsed object may be shared by two parents.
 */
import type { RollbackStep, Step } from '../models/operation';
import { copyStepSource } from './step-source';

type Vars = Record<string, any>;
type Variant = {
  variables?: Vars;
  sub_steps?: Scoped[];
  rollback?: Scoped[];
};
type Scoped = Variant & {
  when?: string[];
  variants?: Record<string, Variant>;
};
/** A parent's variables in each environment where they differ from its base. */
type EnvScopes = Record<string, Vars>;

const INHERITED = Symbol.for('samaritan.inheritedVariables');

/**
 * Names in `variables` that came from an enclosing step, not from what was
 * written there (a name set again is its own). On a step and on a
 * `variants.<env>` entry. Lets a check that reports per declaration
 * (`validate`'s chain check, `env/foreign-reference`) report a parent's
 * variable once, where it is written.
 */
export function inheritedVariableNames(entry: object): ReadonlySet<string> {
  return (
    (entry as Record<symbol, Set<string> | undefined>)[INHERITED] ?? new Set()
  );
}

function markInherited(target: object, names: string[]): void {
  if (!names.length) return;
  Object.defineProperty(target, INHERITED, {
    value: new Set(names),
    enumerable: false,
  });
}

const sameVars = (a: Vars, b: Vars): boolean => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k])
  );
};

function withScope<T extends Scoped>(
  step: T,
  scope: Vars,
  envScopes: EnvScopes,
): T {
  const own = step.variables ?? {};
  const inherited = Object.keys(scope).filter((k) => !Object.hasOwn(own, k));
  const variables = inherited.length ? { ...scope, ...own } : step.variables;
  const base = variables ?? {};

  // This step's variables in each environment, where they differ from base.
  const variants: Record<string, Variant> = { ...step.variants };
  const childEnv: EnvScopes = {};
  const envs = new Set([...Object.keys(envScopes), ...Object.keys(variants)]);
  for (const env of envs) {
    if (step.when && !step.when.includes(env)) continue;
    const variant = variants[env];
    const fromParent = envScopes[env];
    const envVars = {
      ...(fromParent ?? scope),
      ...own,
      ...variant?.variables,
    };
    const differs = !sameVars(envVars, base);
    if (differs) childEnv[env] = envVars;
    const rescoped: Variant | undefined =
      fromParent && differs ? { ...variant, variables: envVars } : variant;
    if (!rescoped) continue;
    // A variant's own lists run only in its environment: that scope.
    const next: Variant = {
      ...rescoped,
      ...(rescoped.sub_steps
        ? {
            sub_steps: rescoped.sub_steps.map((s) => withScope(s, envVars, {})),
          }
        : {}),
      ...(rescoped.rollback
        ? { rollback: rescoped.rollback.map((r) => withScope(r, {}, {})) }
        : {}),
    };
    if (rescoped !== variant) {
      markInherited(
        next,
        Object.keys(envVars).filter(
          (k) =>
            !Object.hasOwn(own, k) &&
            !Object.hasOwn(variant?.variables ?? {}, k),
        ),
      );
    } else if (variant) {
      copyMark(variant, next);
    }
    variants[env] = next;
  }

  const subSteps = step.sub_steps?.map((s) => withScope(s, base, childEnv));
  // A rollback entry starts its own scope: every consumer lays the owner's
  // variables (as resolved for the environment, variant included) under the
  // entry's when it uses it, so they are not copied in here. The entry's
  // sub-steps inherit the entry's.
  const rollback = step.rollback?.map((r) => withScope(r, {}, {}));
  const result = {
    ...step,
    ...(variables ? { variables } : {}),
    ...(subSteps ? { sub_steps: subSteps } : {}),
    ...(rollback ? { rollback } : {}),
    ...(Object.keys(variants).length ? { variants } : {}),
  } as T;
  copyStepSource(step, result);
  markInherited(result, inherited);
  return result;
}

function copyMark(from: object, to: object): void {
  markInherited(to, [...inheritedVariableNames(from)]);
}

/** Steps with every nested list given its parent's variables. */
export function inheritStepVariables(steps: Step[]): Step[] {
  return steps.map(
    (s) => withScope(s as unknown as Scoped, {}, {}) as unknown as Step,
  );
}

/** An operation-level rollback list: each entry's sub-steps inherit it. */
export function inheritRollbackVariables(
  entries: RollbackStep[],
): RollbackStep[] {
  return entries.map(
    (r) => withScope(r as unknown as Scoped, {}, {}) as unknown as RollbackStep,
  );
}
