/**
 * The TypeScript must compute what the proved Lean model computes.
 *
 * `formal/` proves properties of a Lean model of each algorithm (see
 * `docs/formal-verification.md`). `lake exe vectors` writes the model's
 * answers for pseudo-random inputs to `formal/vectors/*.json`; this test
 * feeds the same inputs to the real functions. A proof without this check
 * would be about code that may have drifted.
 */
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { rollbackAnchors } from '../../src/lib/anchor';
import { OperationExecutor } from '../../src/lib/executor';
import {
  buildEffectiveRollback,
  buildGlobalRollback,
} from '../../src/lib/global-rollback';
import { indexToLetters } from '../../src/lib/letter-sequence';
import {
  checkEnterSafe,
  commandFinished,
  type PaneState,
} from '../../src/lib/pane-enter-guard';
import { mergeStepRecords } from '../../src/lib/report-merge';
import { pendingReturns } from '../../src/lib/resume-state';
import type { SessionEvent } from '../../src/lib/session-log';
import {
  prerequisitesToRun,
  type StepDepGraph,
  sortStepsByDependencies,
  validateStepDeps,
} from '../../src/lib/step-deps';
import { childStepLabel, multiEnvStepLabel } from '../../src/lib/step-position';
import { normalizePasteText } from '../../src/lib/tmux-session';
import type { Operation, RollbackStep, Step } from '../../src/models/operation';
import type { StepRecord } from '../../src/models/step-record';

const VECTORS = join(__dirname, '..', '..', 'formal', 'vectors');

function load<T>(name: string): T[] {
  const file = JSON.parse(readFileSync(join(VECTORS, `${name}.json`), 'utf8'));
  assert.ok(file.cases.length > 0, `${name}.json has no cases`);
  return file.cases as T[];
}

/** Step `k` of a generated runbook, named so a `needs` ref picks it alone. */
const stepName = (k: number) => `s${k}`;

function stepsWithNeeds(needs: number[][]): Step[] {
  return needs.map(
    (deps, k) =>
      ({
        name: stepName(k),
        type: 'manual',
        needs: deps.map(stepName),
      }) as Step,
  );
}

describe('formal vectors: needs prerequisite walk', () => {
  interface Case {
    n: number;
    needs: number[][];
    satisfied: boolean[];
    index: number;
    expected: number[];
  }
  it('prerequisitesToRun matches the proved model', () => {
    for (const c of load<Case>('needs')) {
      const graph = { needsListed: c.needs } as unknown as StepDepGraph;
      const got = prerequisitesToRun(graph, c.index, (k) => c.satisfied[k]);
      assert.deepStrictEqual(got, c.expected, JSON.stringify(c));
    }
  });
});

describe('formal vectors: stable topological sort and cycles', () => {
  interface Case {
    n: number;
    needs: number[][];
    sorted: number[];
    cycle: number[];
  }
  it('sortStepsByDependencies and the cycle check match the proved model', () => {
    for (const c of load<Case>('toposort')) {
      const steps = stepsWithNeeds(c.needs);
      const sorted = sortStepsByDependencies(steps).map((s) =>
        steps.indexOf(s),
      );
      assert.deepStrictEqual(sorted, c.sorted, JSON.stringify(c));
      const cycle = validateStepDeps(steps)
        .filter((i) => i.kind === 'cycle')
        .map((i) => i.stepIndex);
      assert.deepStrictEqual(cycle, c.cycle, JSON.stringify(c));
    }
  });
});

describe('formal vectors: rollback order', () => {
  interface Tree {
    count: number;
    subs: Tree[];
  }
  interface Case {
    trees: Tree[];
    global: number;
    aggregate: boolean;
    needs: number[][];
    plan: string[];
    effective: string[];
  }
  /** A step whose rollback entries are tagged `t<top>p<pos>k<k>`. */
  function toSteps(trees: Tree[], needs: number[][]): Step[] {
    return trees.map((tree, top) => {
      let pos = 0;
      const build = (t: Tree, name: string): Step => {
        const here = pos++;
        const rollback: RollbackStep[] = Array.from(
          { length: t.count },
          (_, k) => ({ command: `t${top}p${here}k${k}` }),
        );
        const step = { name, type: 'manual', rollback } as Step;
        // children in document order, each numbered after its parent
        step.sub_steps = t.subs.map((s, j) => build(s, `${name}.${j + 1}`));
        return step;
      };
      const step = build(tree, stepName(top));
      step.needs = needs[top].map(stepName);
      return step;
    });
  }
  it('buildGlobalRollback and buildEffectiveRollback match the proved model', () => {
    for (const c of load<Case>('rollback')) {
      const steps = toSteps(c.trees, c.needs);
      const global: RollbackStep[] = Array.from(
        { length: c.global },
        (_, j) => ({ command: `g${j}` }),
      );
      const plan = buildGlobalRollback(global, steps, {
        aggregate: c.aggregate,
      }).map((e) => e.command);
      assert.deepStrictEqual(plan, c.plan, JSON.stringify(c));
      const effective = buildEffectiveRollback(
        { steps: global, aggregate_step_rollbacks: c.aggregate },
        steps,
      ).map((e) => e.command);
      assert.deepStrictEqual(effective, c.effective, JSON.stringify(c));
    }
  });
});

describe('formal vectors: resume return stack', () => {
  interface Frame {
    to: number;
    revisiting: number;
    needs?: boolean;
  }
  interface Case {
    events: SessionEvent[];
    start: number;
    expected: Frame[];
  }
  it('pendingReturns matches the proved model', () => {
    for (const c of load<Case>('resume')) {
      assert.deepStrictEqual(
        pendingReturns(c.events, c.start),
        c.expected,
        JSON.stringify(c),
      );
    }
  });
});

describe('formal vectors: report merge', () => {
  interface Rec {
    index: number;
    status: StepRecord['status'];
    tag: number;
    executed_by: string | null;
  }
  interface Case {
    folds: Array<{ operator: string; steps: Rec[] }>;
    expected: Rec[];
  }
  it('mergeStepRecords matches the proved model', () => {
    for (const c of load<Case>('merge')) {
      const folds = c.folds.map((f) => ({
        operator: f.operator,
        steps: f.steps.map(
          (r) =>
            ({
              ...r,
              name: `step ${r.index}`,
              commands: [],
              notes: [],
              evidence: [],
              executed_by: r.executed_by ?? undefined,
            }) as unknown as StepRecord,
        ),
      }));
      const got = mergeStepRecords(folds).map((r) => ({
        index: r.index,
        status: r.status,
        tag: (r as unknown as Rec).tag,
        executed_by: r.executed_by ?? null,
      }));
      assert.deepStrictEqual(got, c.expected, JSON.stringify(c));
    }
  });
});

describe('formal vectors: executor counters', () => {
  interface Snapshot {
    statuses: string[];
    completed: number;
    failed: number;
    skipped: number;
    waiting: number;
    current: number;
    total: number;
  }
  interface Case {
    n: number;
    excluded: number[];
    resume: {
      stepIndex: number;
      recorded: Array<'completed' | 'failed' | 'skipped' | 'pending' | null>;
      recordedUpTo: number;
      pending: number[];
    } | null;
    ops: Array<{ op: string; step: number }>;
    snapshots: Snapshot[];
  }
  function executorFor(n: number): OperationExecutor {
    const operation = {
      id: 'op-formal',
      name: 'formal vectors',
      version: '1.0.0',
      steps: Array.from({ length: n }, (_, k) => ({
        name: stepName(k),
        type: 'manual',
      })),
    } as unknown as Operation;
    return new OperationExecutor(operation, {
      operationId: 'op-formal',
      environment: 'staging',
      variables: {},
      operator: 'alice',
      sessionId: 'session-formal',
      dryRun: false,
      autoMode: false,
    });
  }
  function snapshot(ex: OperationExecutor): Snapshot {
    const s = ex.getState();
    return {
      statuses: s.steps.map((st) => st.status),
      completed: s.completedSteps,
      failed: s.failedSteps,
      skipped: s.skippedSteps,
      waiting: s.waitingSteps,
      current: s.currentStepIndex,
      total: s.totalSteps,
    };
  }
  it('every navigation keeps the counters the proved model keeps', async () => {
    for (const c of load<Case>('executor')) {
      const ex = executorFor(c.n);
      ex.excludeSteps(c.excluded);
      if (c.resume) {
        const r = c.resume;
        ex.resumeFromIndex(r.stepIndex, (i) => r.recorded[i] ?? undefined, {
          recordedUpTo: r.recordedUpTo,
          pending: r.pending,
        });
      }
      const trail = [snapshot(ex)];
      for (const { op, step } of c.ops) {
        if (op === 'skip') ex.skipStep(step);
        else if (op === 'complete') await ex.executeStepManually(step, 'ok');
        else if (op === 'goTo') ex.goToStep(step);
        else if (op === 'revisit') ex.revisitStep(step);
        else if (op === 'returnTo') ex.returnToStep(step);
        else ex.jumpToStep(step);
        trail.push(snapshot(ex));
      }
      // The executor starts at `pending`; the model has no operation status.
      assert.deepStrictEqual(trail, c.snapshots, JSON.stringify(c));
    }
  });
});

describe('formal vectors: [y] guard', () => {
  interface GuardCase {
    armed: { command: string; state: PaneState; offset: number };
    now: PaneState | null;
    offsetNow: number;
    expected: string | null;
  }
  it('checkEnterSafe refuses exactly when the proved model does, with the same reason', () => {
    for (const c of load<GuardCase>('enter-guard')) {
      const got = checkEnterSafe(c.armed, c.now ?? undefined, c.offsetNow);
      assert.strictEqual(got ?? null, c.expected, JSON.stringify(c));
    }
  });

  interface FinishCase {
    watch: { promptRow?: string; shell: string; offsetAtEnter: number };
    now: PaneState | null;
    offsetNow: number;
    quietMs: number;
    expected: string;
  }
  it('commandFinished matches the proved model', () => {
    for (const c of load<FinishCase>('command-finished')) {
      const got = commandFinished(
        c.watch,
        c.now ?? undefined,
        c.offsetNow,
        c.quietMs,
      );
      assert.strictEqual(got, c.expected, JSON.stringify(c));
    }
  });
});

describe('formal vectors: [p] paste text', () => {
  interface Case {
    input: string;
    expected: string;
  }
  it('normalizePasteText matches the proved model', () => {
    for (const c of load<Case>('paste')) {
      assert.strictEqual(
        normalizePasteText(c.input),
        c.expected,
        JSON.stringify(c),
      );
    }
  });
});

describe('formal vectors: manual step numbers', () => {
  interface Case {
    path: number[];
    dotted: string;
    multiEnv: string;
    letters: string[];
  }
  it('childStepLabel, multiEnvStepLabel and indexToLetters match the proved model', () => {
    for (const c of load<Case>('numbering')) {
      // A step's label is built the way the flattener builds it: parent by
      // parent, from 0-based sibling indices.
      const label = c.path.reduce(
        (parent, n) => childStepLabel(parent, n - 1),
        '',
      );
      assert.strictEqual(label, c.dotted, JSON.stringify(c));
      assert.strictEqual(
        multiEnvStepLabel(label),
        c.multiEnv,
        JSON.stringify(c),
      );
      assert.deepStrictEqual(
        c.path.map((n) => indexToLetters(n - 1)),
        c.letters,
        JSON.stringify(c),
      );
    }
  });
});

describe('formal vectors: rollback anchors', () => {
  interface Case {
    names: string[];
    expected: { name: string; heading: string; anchor: string }[];
  }
  it('rollbackAnchors matches the proved model', () => {
    for (const c of load<Case>('rollback-anchors')) {
      const steps = c.names.map(
        (name) =>
          ({
            name,
            type: 'manual',
            rollback: [{ command: `undo ${name}` }],
          }) as Step,
      );
      const got = [...rollbackAnchors(steps)].map(([name, link]) => ({
        name,
        heading: link.heading,
        anchor: link.anchor,
      }));
      assert.deepStrictEqual(got, c.expected, JSON.stringify(c));
    }
  });
});
