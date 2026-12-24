import type { Operation, RollbackStep, Step } from '../models/operation';
import { parentLabelOf } from './step-position';
import { shouldRenderStepForEnvironment } from './step-resolution';
import { describeFlatStep, flattenStepTree } from './step-walk';

/**
 * Step dependency graph derived from `step.needs` (like GitHub Actions
 * `jobs.<id>.needs`). References match a step's `id`, `name`, or — for a
 * foreach/matrix-expanded step — its ORIGINAL authored name/id (`foreachSource`),
 * so `needs: [Deploy]` on a foreach step depends on ALL expanded instances.
 *
 * A `needs` entry on a step expanded from a `uses:` fragment resolves inside
 * that fragment first (innermost `uses:` expansion outwards, `usesScope`),
 * then against the whole list: one fragment used twice keeps its own
 * derivation step each time.
 *
 * Forward flow: every step takes `needs`, a sub-step too. A ref resolves
 * like a nested scope (`DepScope` `nested`): among the step's siblings first,
 * then among its parent's siblings, and so on up to the top-level steps;
 * the first level with a match wins. A step never needs one that contains
 * it (reported as `self-ref`). A rollback list is its own scope: its entries
 * `needs` entries of the same list (see `operationNeedsIssues`), never a
 * step of the forward flow.
 */

export type DepIssueKind =
  | 'unknown-ref'
  | 'forward-ref'
  | 'self-ref'
  | 'cycle'
  | 'ambiguous-ref'
  | 'env-excluded'
  | 'rollback-forward-ref';

export interface DepIssue {
  kind: DepIssueKind;
  /** Index in the list checked (for an operation: `flattenStepTree` order). */
  stepIndex: number;
  ref?: string;
  message: string;
  /** The step (or rollback entry) the issue is about, for lint positions. */
  step: Step | RollbackStep;
  /** `env-excluded` only: the environment the dependency does not run in. */
  env?: string;
  /**
   * In a `variants.<env>.rollback`: `validate` warns and lint does not report
   * it, because files with one were accepted before it was checked.
   */
  inVariant?: boolean;
}

export interface StepDepGraph {
  /** For each step index, the indices it depends on (its `needs`, resolved). */
  needsByIndex: number[][];
  /**
   * The same edges in the order the `needs` list names them (a ref that
   * matches several steps, e.g. a foreach fan-out, in document order).
   * Prerequisites run in this order.
   */
  needsListed: number[][];
  /** For each step index, the indices that depend on it (reverse edges). */
  dependentsByIndex: number[][];
  /** Refs that did not resolve to any step, per step index. */
  unknownRefs: Array<{ stepIndex: number; ref: string }>;
  /** Every resolved ref, per step index: what each `needs` entry matched. */
  resolvedRefs: Array<Array<{ ref: string; targets: number[] }>>;
  /** Refs that name only a step containing the dependent one (its parent). */
  containingRefs: Array<{ stepIndex: number; ref: string; container: number }>;
  /** For each step index, the steps that contain it, innermost first. */
  containers: number[][];
}

/**
 * How the entries of a flat list labelled like the manual (`1`, `1.2`,
 * `1.2.1`) see each other. Omitted: one scope (a plain list).
 *  - `nested` (the forward flow, in `validate` and in `run`): a ref looks
 *    among the entry's siblings first, then each enclosing level up to the
 *    top; the first level with a match wins. A step never needs one that
 *    contains it.
 *  - `siblings` (a rollback walk): only entries with the same parent.
 */
export interface DepScope {
  labels: string[];
  mode: 'nested' | 'siblings';
}

/** Per entry: its scope key, the scopes a ref looks in, its containers. */
interface ScopeTable {
  key: string[];
  lookup: string[][];
  containers: number[][];
}

function scopeTable(count: number, scope?: DepScope): ScopeTable {
  if (!scope) {
    const none = Array.from({ length: count }, () => '');
    return {
      key: none,
      lookup: none.map(() => ['']),
      containers: none.map(() => []),
    };
  }
  const parent = (label: string) => parentLabelOf(label) ?? '';
  const key = scope.labels.map(parent);
  if (scope.mode === 'siblings')
    return {
      key,
      lookup: key.map((k) => [k]),
      containers: key.map(() => []),
    };
  const byLabel = new Map(scope.labels.map((l, k) => [l, k]));
  const lookup = scope.labels.map((label) => {
    const chain: string[] = [];
    for (let cur = parent(label); ; cur = parent(cur)) {
      chain.push(cur);
      if (cur === '') break;
    }
    return chain;
  });
  const containers = lookup.map((chain) =>
    chain
      .map((l) => byLabel.get(l))
      .filter((c): c is number => c !== undefined),
  );
  return { key, lookup, containers };
}

/** All the tokens a `needs` entry may match for a given step. */
function stepRefTokens(step: Step): string[] {
  const tokens: string[] = [];
  if (step.id) tokens.push(step.id);
  if (step.name) tokens.push(step.name);
  if (step.foreachSource?.id) tokens.push(step.foreachSource.id);
  if (step.foreachSource?.name) tokens.push(step.foreachSource.name);
  return tokens;
}

/**
 * Build the dependency graph for the given steps. Unknown refs are collected
 * (not thrown); cycles are tolerated (the graph just contains the edges).
 * Duplicate-named targets resolve to ALL matches (a safe over-approximation)
 * — surfaced as `ambiguous-ref` by validateStepDeps — unless the `uses:`
 * fragment the step came from holds a match (fragment-local first).
 */
export function buildStepDepGraph(
  steps: Step[],
  scope?: DepScope,
): StepDepGraph {
  const table = scopeTable(steps.length, scope);
  // token -> indices that expose it (a foreach fan-out or duplicate names
  // produce more than one index per token).
  const tokenToIndices = new Map<string, number[]>();
  steps.forEach((step, i) => {
    for (const token of stepRefTokens(step)) {
      const key = `${table.key[i]}\u0000${token}`;
      const list = tokenToIndices.get(key) ?? [];
      if (!list.includes(i)) list.push(i);
      tokenToIndices.set(key, list);
    }
  });

  const needsByIndex: number[][] = steps.map(() => []);
  const needsListed: number[][] = steps.map(() => []);
  const dependentsByIndex: number[][] = steps.map(() => []);
  const unknownRefs: Array<{ stepIndex: number; ref: string }> = [];
  const containingRefs: StepDepGraph['containingRefs'] = [];
  const resolvedRefs: Array<Array<{ ref: string; targets: number[] }>> =
    steps.map(() => []);

  steps.forEach((step, i) => {
    const refs = step.needs ?? [];
    const listed: number[] = [];
    const containers = table.containers[i];
    for (const ref of refs) {
      // Innermost level with a match wins; the step itself and the steps
      // that contain it are never a target.
      let all: number[] = [];
      for (const level of table.lookup[i]) {
        all = (tokenToIndices.get(`${level}\u0000${ref}`) ?? []).filter(
          (t) => t !== i && !containers.includes(t),
        );
        if (all.length > 0) break;
      }
      if (all.length === 0) {
        // A ref naming only the step itself is a self-ref, not unknown; one
        // naming only a step that contains it, the same.
        const container = containers.find((c) =>
          stepRefTokens(steps[c]).includes(ref),
        );
        if (container !== undefined)
          containingRefs.push({ stepIndex: i, ref, container });
        else if (!stepRefTokens(step).includes(ref))
          unknownRefs.push({ stepIndex: i, ref });
        continue;
      }
      const targets = fragmentLocal(steps, i, all);
      resolvedRefs[i].push({ ref, targets });
      for (const t of targets) if (!listed.includes(t)) listed.push(t);
    }
    needsListed[i] = listed;
    const deps = [...listed].sort((a, b) => a - b);
    needsByIndex[i] = deps;
    for (const d of deps) dependentsByIndex[d].push(i);
  });

  return {
    needsByIndex,
    needsListed,
    dependentsByIndex,
    unknownRefs,
    resolvedRefs,
    containingRefs,
    containers: table.containers,
  };
}

/**
 * The matches of a ref made from step `i`, narrowed to the innermost `uses:`
 * expansion of `i` that holds one. A step outside any fragment, or a ref no
 * enclosing fragment matches, keeps every match.
 */
function fragmentLocal(steps: Step[], i: number, all: number[]): number[] {
  const scope = steps[i].usesScope ?? [];
  for (let d = scope.length - 1; d >= 0; d--) {
    const local = all.filter((t) => steps[t].usesScope?.includes(scope[d]));
    if (local.length > 0) return local;
  }
  return all;
}

/**
 * The graph a run walks: a need on a section is a need on its sub-steps too
 * (`isPart` says which ones belong to this run), in document order after
 * the section itself. Without this, `needs: [Section]` was met by the heading
 * alone while nothing under it had run. Validate checks the refs as written,
 * so it reads the graph before this.
 */
export function withNeededSubSteps(
  graph: StepDepGraph,
  labels: string[],
  isPart: (index: number) => boolean,
): StepDepGraph {
  const under = (k: number): number[] => {
    const found: number[] = [];
    for (let j = k + 1; labels[j]?.startsWith(`${labels[k]}.`); j++)
      if (isPart(j)) found.push(j);
    return found;
  };
  const needsListed = graph.needsListed.map((deps) => [
    ...new Set(deps.flatMap((k) => [k, ...under(k)])),
  ]);
  const dependentsByIndex: number[][] = needsListed.map(() => []);
  needsListed.forEach((deps, i) => {
    for (const k of deps) dependentsByIndex[k].push(i);
  });
  return {
    ...graph,
    needsListed,
    needsByIndex: needsListed.map((deps) => [...deps].sort((a, b) => a - b)),
    dependentsByIndex,
  };
}

export interface ValidateDepsOptions {
  scope?: DepScope;
  /** How a message names entry `i`. Default: `Step 3 (Deploy)`. */
  describe?: (index: number) => string;
  /** The graph of `steps` with `scope`, when the caller already built it. */
  graph?: StepDepGraph;
}

/**
 * Validate `step.needs`. Returns typed issues (never throws) so the caller
 * decides severity. Detects unknown refs, self refs, forward refs (a step
 * needing a LATER step — can never be satisfied at run time), cycles, ambiguous
 * (duplicate-named) targets, and a step needing one that contains it. The
 * list is flat: pass a tree through `flattenStepTree` with a `nested`
 * scope (as `operationNeedsIssues` does) to check sub-steps.
 */
export function validateStepDeps(
  steps: Step[],
  options: ValidateDepsOptions = {},
): DepIssue[] {
  const issues: DepIssue[] = [];
  const graph = options.graph ?? buildStepDepGraph(steps, options.scope);
  const describe =
    options.describe ?? ((i: number) => `Step ${i + 1} (${steps[i].name})`);

  for (const { stepIndex, ref, container } of graph.containingRefs) {
    issues.push({
      kind: 'self-ref',
      stepIndex,
      ref,
      step: steps[stepIndex],
      message: `${describe(stepIndex)}: cannot depend on '${ref}', ${describe(container)}, which contains it`,
    });
  }

  for (const { stepIndex, ref } of graph.unknownRefs) {
    issues.push({
      kind: 'unknown-ref',
      stepIndex,
      ref,
      step: steps[stepIndex],
      message: `${describe(stepIndex)}: dependency '${ref}' not found among step names or IDs`,
    });
  }

  steps.forEach((step, i) => {
    for (const ref of step.needs ?? []) {
      // self reference (ref matches this step's own tokens)
      if (stepRefTokens(step).includes(ref)) {
        issues.push({
          kind: 'self-ref',
          stepIndex: i,
          ref,
          step,
          message: `${describe(i)}: cannot depend on itself ('${ref}')`,
        });
      }
    }
    // ambiguous: a ref resolved (fragment-local first) to two or more
    // distinct steps. A foreach fan-out shares one foreachSource token across
    // instances, which is intentional (depend on all).
    for (const { ref, targets } of graph.resolvedRefs[i]) {
      const distinctSources = new Set(
        targets.map(
          (idx) =>
            steps[idx].foreachSource?.name ??
            steps[idx].foreachSource?.id ??
            `#${idx}`,
        ),
      );
      if (distinctSources.size > 1) {
        issues.push({
          kind: 'ambiguous-ref',
          stepIndex: i,
          ref,
          step,
          message: `${describe(i)}: dependency '${ref}' is ambiguous (matches multiple steps)`,
        });
      }
    }
    // forward refs: any resolved dep at a LATER index
    for (const dep of graph.needsByIndex[i]) {
      if (dep > i) {
        issues.push({
          kind: 'forward-ref',
          stepIndex: i,
          step,
          message: `${describe(i)}: depends on a later step (${describe(dep)}); dependencies must come earlier`,
        });
      }
    }
  });

  // cycle detection (Kahn): any node left with in-degree > 0 is in a cycle
  const cycleIndices = detectCycleIndices(graph);
  for (const i of cycleIndices) {
    issues.push({
      kind: 'cycle',
      stepIndex: i,
      step: steps[i],
      message: `${describe(i)}: part of a dependency cycle`,
    });
  }

  return issues;
}

/**
 * Per environment: a step that runs in `env` whose `needs` entry resolves
 * only to steps `when:` leaves out of `env` (its own `when:`, or one of a
 * step that contains it, as the run marks it). The prerequisite can never
 * run there, so the dependency is unreachable.
 */
export function envExcludedNeeds(
  steps: Step[],
  env: string,
  options: ValidateDepsOptions = {},
): DepIssue[] {
  const graph = options.graph ?? buildStepDepGraph(steps, options.scope);
  const describe =
    options.describe ?? ((i: number) => `Step ${i + 1} (${steps[i].name})`);
  const runsIn = (k: number) =>
    [k, ...graph.containers[k]].every((c) =>
      shouldRenderStepForEnvironment(steps[c], env),
    );
  const issues: DepIssue[] = [];
  steps.forEach((step, i) => {
    if (!runsIn(i)) return;
    for (const { ref, targets } of graph.resolvedRefs[i]) {
      if (targets.some(runsIn)) continue;
      const when = [
        ...new Set(
          targets.flatMap((t) =>
            [t, ...graph.containers[t]].flatMap((c) => steps[c].when ?? []),
          ),
        ),
      ];
      issues.push({
        kind: 'env-excluded',
        stepIndex: i,
        ref,
        env,
        step,
        message: `[${env}] ${describe(i)}: needs '${ref}', which does not run in ${env} (when: [${when.join(', ')}])`,
      });
    }
  });
  return issues;
}

/** A rollback entry's name for messages: its name, else its command's first line. */
function entryName(entry: RollbackStep): string {
  return (
    entry.name ??
    (entry.command ?? entry.instruction ?? entry.script ?? '')
      .split('\n')[0]
      .trim()
  );
}

/**
 * Every `needs` issue of an operation, in one place for `validate` and
 * `samaritan lint`:
 *  - the forward flow, every step and sub-step (`flattenStepTree`, resolved
 *    like the run resolves it: a `nested` scope), as `validateStepDeps`;
 *  - per environment, a dependency `when:` leaves out (`env-excluded`);
 *  - every rollback list (each step's `rollback`, its sub-steps', the
 *    operation's `rollback.steps`, and each entry's `sub_steps`), each its
 *    own scope. A rollback entry that names a step of the forward flow is
 *    `rollback-forward-ref`: the rollback runs when the forward flow failed
 *    or never got that far, so that step is not guaranteed to have run.
 */
export function operationNeedsIssues(
  operation: Pick<Operation, 'steps' | 'rollback' | 'environments'>,
): DepIssue[] {
  const envs = (operation.environments ?? []).map((e) => e.name);
  const issues: DepIssue[] = [];
  /** One graph per list, shared by the structural and the per-env checks. */
  const checkList = (
    steps: Step[],
    opts: ValidateDepsOptions,
    runsIn = envs,
  ): DepIssue[] => {
    const graph = buildStepDepGraph(steps, opts.scope);
    const found = validateStepDeps(steps, { ...opts, graph });
    for (const env of runsIn)
      found.push(...envExcludedNeeds(steps, env, { ...opts, graph }));
    return found;
  };

  const flat = flattenStepTree(operation.steps);
  issues.push(
    ...checkList(flat.steps, {
      scope: { labels: flat.labels, mode: 'nested' },
      describe: (k) => describeFlatStep(flat, k),
    }),
  );

  const forwardTokens = new Set(flat.steps.flatMap(stepRefTokens));
  const checkRollbackList = (
    list: RollbackStep[],
    where: string,
    /** The environment of a `variants.<env>.rollback`. */
    variantEnv?: string,
  ): void => {
    const inVariant = variantEnv === undefined ? {} : { inVariant: true };
    const describe = (k: number) => {
      const name = entryName(list[k]);
      return `${where}, entry ${k + 1}${name ? ` (${name})` : ''}`;
    };
    for (const issue of checkList(
      list as Step[],
      { describe },
      variantEnv === undefined ? envs : [variantEnv],
    )) {
      if (
        issue.kind === 'unknown-ref' &&
        issue.ref !== undefined &&
        forwardTokens.has(issue.ref)
      ) {
        issues.push({
          ...issue,
          ...inVariant,
          kind: 'rollback-forward-ref',
          message: `${describe(issue.stepIndex)}: needs '${issue.ref}', a step of the forward flow. A rollback runs when the forward flow failed or never got that far: put the shared derivation in a fragment the rollback \`uses:\` itself`,
        });
      } else {
        issues.push({ ...issue, ...inVariant });
      }
    }
    list.forEach((entry, k) => {
      if (entry.sub_steps?.length)
        checkRollbackList(
          entry.sub_steps,
          `${describe(k)}, sub-steps`,
          variantEnv,
        );
    });
  };

  flat.steps.forEach((step, k) => {
    if (step.rollback?.length)
      checkRollbackList(step.rollback, `${describeFlatStep(flat, k)} rollback`);
    for (const [env, variant] of Object.entries(step.variants ?? {})) {
      if (variant?.rollback?.length)
        checkRollbackList(
          variant.rollback,
          `${describeFlatStep(flat, k)} rollback in ${env}`,
          env,
        );
    }
  });
  if (operation.rollback?.steps?.length)
    checkRollbackList(operation.rollback.steps, 'Operation rollback');
  return issues;
}

/** Indices that participate in a cycle (Kahn's algorithm remainder). */
function detectCycleIndices(graph: StepDepGraph): number[] {
  const n = graph.needsByIndex.length;
  const indeg = graph.needsByIndex.map((deps) => deps.length);
  const queue: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) queue.push(i);
  let removed = 0;
  const gone = new Array<boolean>(n).fill(false);
  while (queue.length > 0) {
    const node = queue.shift() as number;
    gone[node] = true;
    removed++;
    for (const dependent of graph.dependentsByIndex[node]) {
      indeg[dependent]--;
      if (indeg[dependent] === 0) queue.push(dependent);
    }
  }
  if (removed === n) return [];
  const cyclic: number[] = [];
  for (let i = 0; i < n; i++) if (!gone[i]) cyclic.push(i);
  return cyclic;
}

/**
 * Reorder steps into a stable topological order (a dependency comes before its
 * dependents), breaking ties by original document order. Cycle-safe: any nodes
 * left in a cycle are appended in document order rather than dropped or thrown —
 * this runs at RUN time, where validation has not necessarily gated the doc.
 */
export function sortStepsByDependencies<T extends Step>(steps: T[]): T[] {
  const graph = buildStepDepGraph(steps);
  const n = steps.length;
  const indeg = graph.needsByIndex.map((deps) => deps.length);
  // Ready set kept in ascending index order for stable output.
  const ready: number[] = [];
  for (let i = 0; i < n; i++) if (indeg[i] === 0) ready.push(i);
  const order: number[] = [];
  const placed = new Array<boolean>(n).fill(false);
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const node = ready.shift() as number;
    order.push(node);
    placed[node] = true;
    for (const dependent of graph.dependentsByIndex[node]) {
      indeg[dependent]--;
      if (indeg[dependent] === 0) ready.push(dependent);
    }
  }
  // Append any cyclic remainder in document order (cycle-safe fallback).
  for (let i = 0; i < n; i++) if (!placed[i]) order.push(i);
  return order.map((i) => steps[i]);
}

/** Transitive set of steps that depend on `index` (ascending index order). */
export function dependentsOf(graph: StepDepGraph, index: number): number[] {
  const seen = new Set<number>();
  const stack = [...graph.dependentsByIndex[index]];
  while (stack.length > 0) {
    const cur = stack.pop() as number;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const d of graph.dependentsByIndex[cur]) stack.push(d);
  }
  return [...seen].sort((a, b) => a - b);
}

/**
 * Direct `needs` of `index` that are NOT yet satisfied, per the caller's
 * predicate (e.g. "status === completed"). Ascending index order.
 */
export function unmetNeeds(
  graph: StepDepGraph,
  index: number,
  isSatisfied: (depIndex: number) => boolean,
): number[] {
  return graph.needsByIndex[index].filter((dep) => !isSatisfied(dep));
}

/**
 * The prerequisites to run before step `index`, in the order to run them:
 * each unsatisfied `needs` entry in listed order, its own unsatisfied needs
 * first (depth-first). A satisfied prerequisite is never re-run, and its own
 * needs are not looked at: run-once by run state, so a step that recorded a
 * value (a version captured before a change) is never captured again.
 */
export function prerequisitesToRun(
  graph: StepDepGraph,
  index: number,
  isSatisfied: (depIndex: number) => boolean,
): number[] {
  const order: number[] = [];
  const seen = new Set<number>([index]);
  const visit = (k: number): void => {
    for (const dep of graph.needsListed[k] ?? []) {
      if (seen.has(dep)) continue;
      seen.add(dep);
      if (isSatisfied(dep)) continue;
      visit(dep);
      order.push(dep);
    }
  };
  visit(index);
  return order;
}
