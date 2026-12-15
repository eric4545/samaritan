/**
 * Static checks for step `if:` conditions, shared by `validate` and the start
 * of a run (`run` / `resume`), so both refuse the same things:
 *
 * - a condition that does not parse                         → error
 * - `steps.<id>` naming no step                              → error
 * - `steps.<id>` naming a step that runs at or after this one → error (its
 *   status is always `pending` there)
 * - a variable the scope does not define → `undefinedVar` (a warning in
 *   `validate`, where `--var` may still supply it; an error at run start,
 *   where every variable is known)
 *
 * The run evaluates the same expression with the same scope
 * (`conditionScope`), so a condition that passed the run-start check never
 * fails on an unknown name half way through the run.
 */

import type { Operation, RollbackStep, Step } from '../models/operation';
import { getStepSource } from '../operations/step-source';
import { BUILTIN_VARIABLE_NAMES } from './builtin-variables';
import {
  ConditionSyntaxError,
  conditionRefs,
  parseCondition,
} from './condition';
import { SourceIndex } from './lint/source-index';
import { filterRollbackByEnv } from './rollback';
import {
  mergeStepVariables,
  mergeStepVariant,
  shouldRenderStepForEnvironment,
} from './step-resolution';

type AnyStep = Step | RollbackStep;

/** A rollback list depth-first, sections before their sub-steps. */
function flattenRollbackSteps(steps: RollbackStep[]): RollbackStep[] {
  return steps.flatMap((rb) => [
    rb,
    ...flattenRollbackSteps(rb.sub_steps ?? []),
  ]);
}

/** One `if:` to check, with what it may reference. */
export interface ConditionSite {
  step: AnyStep;
  /** `step "Deploy"` / `rollback entry 2 of step "Deploy"`. */
  where: string;
  /** Step ids that have run (or been skipped) before this step. */
  earlierIds: ReadonlySet<string>;
  /** Step ids that run at or after this step. */
  laterIds: ReadonlySet<string>;
  /** Variables the step can read, per environment it runs in. */
  scopes: { env: string; vars: Record<string, unknown> }[];
  /** Why a condition is not allowed on this step at all. */
  unsupported?: string;
}

export interface ConditionIssue {
  severity: 'error' | 'warning';
  message: string;
}

/**
 * The variables an `if:` reads: built-in run-time names, then the run's
 * variables, then the step's own (`ownerVars` for a rollback entry) — the
 * same layering as the command it gates.
 */
export function conditionScope(
  runVars: Record<string, unknown>,
  stepVars?: Record<string, unknown>,
  ownerVars?: Record<string, unknown>,
): Record<string, unknown> {
  const builtins = Object.fromEntries(
    BUILTIN_VARIABLE_NAMES.map((name) => [name, `<${name}>`]),
  );
  return mergeStepVariables(
    { ...builtins, ...runVars },
    { ...ownerVars, ...stepVars },
  );
}

/** Check every site; `file` turns positions into `line:col`. */
export function checkConditionSites(
  sites: ConditionSite[],
  options: { undefinedVar: 'error' | 'warning'; file?: string },
): ConditionIssue[] {
  const index = new SourceIndex();
  const issues: ConditionIssue[] = [];
  const seen = new Set<string>();
  const at = (step: AnyStep, column: number): string => {
    const source = getStepSource(step);
    if (!source || !options.file) return '';
    const loc = index.locateInValue(source.file, source.path, 'if', column);
    if (!loc) return '';
    const file = source.file === options.file ? '' : `${source.file}:`;
    return ` (${file}${loc.line}:${loc.column})`;
  };
  const push = (severity: ConditionIssue['severity'], message: string) => {
    if (seen.has(message)) return;
    seen.add(message);
    issues.push({ severity, message });
  };

  for (const site of sites) {
    const expr = site.step.if;
    if (
      site.unsupported &&
      (expr !== undefined || site.step.ask_if !== undefined)
    ) {
      push(
        'error',
        `${site.where}${at(site.step, 1)} ${expr !== undefined ? 'if:' : 'ask_if:'} ${site.unsupported}`,
      );
      continue;
    }
    if (expr === undefined) continue;
    const head = `${site.where} if:`;
    let tree: ReturnType<typeof parseCondition>;
    try {
      tree = parseCondition(expr);
    } catch (error) {
      if (!(error instanceof ConditionSyntaxError)) throw error;
      push(
        'error',
        `${head}${at(site.step, error.column)} ${error.message} — in "${expr}"`,
      );
      continue;
    }
    const refs = conditionRefs(tree);
    for (const ref of refs.steps) {
      if (site.earlierIds.has(ref.id)) continue;
      push(
        'error',
        site.laterIds.has(ref.id)
          ? `${head}${at(site.step, ref.column)} steps.${ref.id} runs at or after this step, so its status is always 'pending' here`
          : `${head}${at(site.step, ref.column)} no step with id "${ref.id}"`,
      );
    }
    for (const ref of refs.variables) {
      for (const scope of site.scopes) {
        if (Object.hasOwn(scope.vars, ref.name)) continue;
        push(
          options.undefinedVar,
          options.undefinedVar === 'error'
            ? `${head}${at(site.step, ref.column)} variable ${ref.name} is not defined in environment '${scope.env}' — add it to variables: or pass --var ${ref.name}=<value>`
            : `${head}${at(site.step, ref.column)} variable ${ref.name} is not defined in environment '${scope.env}' — a run there refuses to start unless you pass --var ${ref.name}=<value>`,
        );
      }
    }
  }
  return issues;
}

const describeStep = (step: AnyStep, fallback: string): string =>
  step.name ? `step "${step.name}"` : fallback;

/**
 * Sites for one environment's view of the forward steps (`flat`, in run
 * order, already variant-merged) and every rollback reachable from them.
 * `runVars` are the variables of that environment (plus `--var` in a run).
 */
export function conditionSitesForRun(
  operation: Operation,
  flat: { step: Step; filteredByEnv?: boolean }[],
  env: string,
  runVars: Record<string, unknown>,
): ConditionSite[] {
  const sites: ConditionSite[] = [];
  const forwardIds = flat.map((f) => f.step.id);
  const allForward = new Set(forwardIds.filter((id): id is string => !!id));

  flat.forEach((f, i) => {
    if (f.filteredByEnv) return;
    sites.push({
      step: f.step,
      where: describeStep(f.step, `step ${i + 1}`),
      earlierIds: new Set(
        forwardIds.slice(0, i).filter((id): id is string => !!id),
      ),
      laterIds: new Set(forwardIds.slice(i).filter((id): id is string => !!id)),
      scopes: [{ env, vars: conditionScope(runVars, f.step.variables) }],
    });
    const rollback = filterRollbackByEnv(f.step.rollback ?? [], env);
    sites.push(
      ...rollbackSites(
        rollback,
        `rollback of ${describeStep(f.step, `step ${i + 1}`)}`,
        allForward,
        env,
        runVars,
        f.step.variables,
      ),
    );
  });

  if (operation.rollback) {
    // Only the explicit plan: entries `aggregate_step_rollbacks` folds in are
    // copies of the step rollbacks checked above.
    const global = filterRollbackByEnv(operation.rollback.steps ?? [], env);
    sites.push(
      ...rollbackSites(global, 'global rollback', allForward, env, runVars),
    );
  }
  return sites;
}

function rollbackSites(
  list: RollbackStep[],
  label: string,
  forwardIds: ReadonlySet<string>,
  env: string,
  runVars: Record<string, unknown>,
  ownerVars?: Record<string, unknown>,
): ConditionSite[] {
  const entries = flattenRollbackSteps(list);
  const entryIds = entries.map((e) => e.id);
  return entries.map((entry, k) => ({
    step: entry,
    where: `${label}, entry ${k + 1}${entry.name ? ` ("${entry.name}")` : ''}`,
    // An entry reads the forward steps (all of them ran or were skipped
    // before any rollback) and the entries before it in the same list.
    earlierIds: new Set([
      ...forwardIds,
      ...entryIds.slice(0, k).filter((id): id is string => !!id),
    ]),
    laterIds: new Set(entryIds.slice(k).filter((id): id is string => !!id)),
    scopes: [
      { env, vars: conditionScope(runVars, entry.variables, ownerVars) },
    ],
    // A rollback runs its entries one by one, sections flattened: a
    // condition on a section would not reach the entries under it.
    unsupported:
      entry.sub_steps && entry.sub_steps.length > 0
        ? 'is not supported on a rollback entry with sub_steps: put the condition on each sub-step'
        : undefined,
  }));
}

/** Run order of the forward steps for one environment (variants merged). */
function flattenForEnv(
  steps: Step[],
  env: string,
  inheritFiltered = false,
): { step: Step; filteredByEnv?: boolean }[] {
  return steps.flatMap((authored) => {
    const step = mergeStepVariant(authored, env);
    const filtered =
      inheritFiltered || !shouldRenderStepForEnvironment(step, env);
    return [
      { step, filteredByEnv: filtered || undefined },
      ...flattenForEnv(step.sub_steps ?? [], env, filtered),
    ];
  });
}

/**
 * `validate`: every environment's view of the operation. An undefined
 * variable is a warning (a run may pass `--var`); the rest are errors.
 */
export function checkOperationConditions(
  operation: Operation,
  file?: string,
): ConditionIssue[] {
  const envs = operation.environments?.map((e) => e.name) ?? [];
  const sites: ConditionSite[] = [];
  for (const env of envs.length > 0 ? envs : ['default']) {
    const vars = {
      ...(operation.common_variables ?? {}),
      ...(operation.variables?.[env] ?? {}),
    };
    sites.push(
      ...conditionSitesForRun(
        operation,
        flattenForEnv(operation.steps, env),
        env,
        vars,
      ),
    );
  }
  return checkConditionSites(sites, { undefinedVar: 'warning', file });
}
