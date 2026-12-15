import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  buildStepDepGraph,
  dependentsOf,
  envExcludedNeeds,
  operationNeedsIssues,
  prerequisitesToRun,
  sortStepsByDependencies,
  unmetNeeds,
  validateStepDeps,
} from '../../src/lib/step-deps';
import type { Step } from '../../src/models/operation';

function step(partial: Partial<Step> & { name: string }): Step {
  return { type: 'manual', ...partial } as Step;
}

describe('buildStepDepGraph', () => {
  it('resolves needs by id and by name', () => {
    const steps = [
      step({ name: 'Build', id: 'build' }),
      step({ name: 'Push', needs: ['build'] }),
      step({ name: 'Deploy', needs: ['Push'] }),
    ];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(g.needsByIndex, [[], [0], [1]]);
    assert.deepStrictEqual(g.dependentsByIndex, [[1], [2], []]);
    assert.deepStrictEqual(g.unknownRefs, []);
  });

  it('collects unknown refs without throwing', () => {
    const steps = [step({ name: 'A', needs: ['ghost'] })];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(g.unknownRefs, [{ stepIndex: 0, ref: 'ghost' }]);
  });

  it('a foreach-source ref depends on all expanded instances', () => {
    const steps = [
      step({ name: 'Deploy (us)', foreachSource: { name: 'Deploy' } }),
      step({ name: 'Deploy (eu)', foreachSource: { name: 'Deploy' } }),
      step({ name: 'Verify', needs: ['Deploy'] }),
    ];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(g.needsByIndex[2], [0, 1]);
  });
});

describe('validateStepDeps', () => {
  it('flags unknown refs as unknown-ref', () => {
    const issues = validateStepDeps([step({ name: 'A', needs: ['ghost'] })]);
    assert.strictEqual(issues.length, 1);
    assert.strictEqual(issues[0].kind, 'unknown-ref');
  });

  it('flags self references', () => {
    const issues = validateStepDeps([
      step({ name: 'A', id: 'a', needs: ['a'] }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'self-ref'));
  });

  it('flags forward references', () => {
    const issues = validateStepDeps([
      step({ name: 'First', needs: ['Second'] }),
      step({ name: 'Second' }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'forward-ref'));
  });

  it('detects a two-node cycle', () => {
    const issues = validateStepDeps([
      step({ name: 'A', id: 'a', needs: ['b'] }),
      step({ name: 'B', id: 'b', needs: ['a'] }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'cycle'));
  });

  it('detects a longer cycle', () => {
    const issues = validateStepDeps([
      step({ name: 'A', id: 'a', needs: ['c'] }),
      step({ name: 'B', id: 'b', needs: ['a'] }),
      step({ name: 'C', id: 'c', needs: ['b'] }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'cycle'));
  });

  it('flags sub-step needs as ignored', () => {
    const issues = validateStepDeps([
      step({
        name: 'Parent',
        sub_steps: [step({ name: 'Child', needs: ['x'] })],
      }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'sub-step-needs'));
  });

  it('flags ambiguous refs (duplicate-named unrelated steps)', () => {
    const issues = validateStepDeps([
      step({ name: 'Deploy' }),
      step({ name: 'Deploy' }),
      step({ name: 'Verify', needs: ['Deploy'] }),
    ]);
    assert.ok(issues.some((i) => i.kind === 'ambiguous-ref'));
  });

  it('does not flag a foreach fan-out as ambiguous', () => {
    const issues = validateStepDeps([
      step({ name: 'Deploy (us)', foreachSource: { name: 'Deploy' } }),
      step({ name: 'Deploy (eu)', foreachSource: { name: 'Deploy' } }),
      step({ name: 'Verify', needs: ['Deploy'] }),
    ]);
    assert.ok(!issues.some((i) => i.kind === 'ambiguous-ref'));
  });

  it('is clean for a valid backward chain', () => {
    const issues = validateStepDeps([
      step({ name: 'Build', id: 'build' }),
      step({ name: 'Deploy', needs: ['build'] }),
    ]);
    assert.deepStrictEqual(issues, []);
  });
});

describe('sortStepsByDependencies', () => {
  it('keeps document order when there are no needs', () => {
    const steps = [
      step({ name: 'A' }),
      step({ name: 'B' }),
      step({ name: 'C' }),
    ];
    assert.deepStrictEqual(
      sortStepsByDependencies(steps).map((s) => s.name),
      ['A', 'B', 'C'],
    );
  });

  it('is cycle-safe (appends cyclic remainder in doc order, no throw)', () => {
    const steps = [
      step({ name: 'A', id: 'a', needs: ['b'] }),
      step({ name: 'B', id: 'b', needs: ['a'] }),
    ];
    const sorted = sortStepsByDependencies(steps);
    assert.deepStrictEqual(sorted.map((s) => s.name).sort(), ['A', 'B']);
  });
});

describe('dependentsOf', () => {
  it('returns the transitive dependents in ascending order', () => {
    const steps = [
      step({ name: 'A', id: 'a' }),
      step({ name: 'B', id: 'b', needs: ['a'] }),
      step({ name: 'C', id: 'c', needs: ['b'] }),
      step({ name: 'D', needs: ['a'] }),
    ];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(dependentsOf(g, 0), [1, 2, 3]);
    assert.deepStrictEqual(dependentsOf(g, 1), [2]);
    assert.deepStrictEqual(dependentsOf(g, 2), []);
  });
});

describe('unmetNeeds', () => {
  it('returns direct needs failing the predicate', () => {
    const steps = [
      step({ name: 'A', id: 'a' }),
      step({ name: 'B', id: 'b' }),
      step({ name: 'C', needs: ['a', 'b'] }),
    ];
    const g = buildStepDepGraph(steps);
    // only step 0 is satisfied → step 1 is unmet for C
    assert.deepStrictEqual(
      unmetNeeds(g, 2, (i) => i === 0),
      [1],
    );
    assert.deepStrictEqual(
      unmetNeeds(g, 2, () => true),
      [],
    );
  });
});

describe('needs: fragment-local resolution (uses:)', () => {
  it('a step from a fragment resolves a name inside its own expansion first', () => {
    // One fragment used twice: each copy has its own `derive`.
    const steps = [
      step({ name: 'derive', usesScope: ['f1'] }),
      step({ name: 'use', needs: ['derive'], usesScope: ['f1'] }),
      step({ name: 'derive', usesScope: ['f2'] }),
      step({ name: 'use', needs: ['derive'], usesScope: ['f2'] }),
    ];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(g.needsByIndex[1], [0]);
    assert.deepStrictEqual(g.needsByIndex[3], [2]);
    assert.deepStrictEqual(validateStepDeps(steps), []);
  });

  it('innermost expansion first, then outer, then the whole operation', () => {
    const steps = [
      step({ name: 'derive' }),
      step({ name: 'derive', usesScope: ['outer'] }),
      step({ name: 'derive', usesScope: ['outer', 'inner'] }),
      step({ name: 'a', needs: ['derive'], usesScope: ['outer', 'inner'] }),
      step({ name: 'b', needs: ['derive'], usesScope: ['outer', 'other'] }),
      step({ name: 'c', needs: ['derive'] }),
    ];
    const g = buildStepDepGraph(steps);
    assert.deepStrictEqual(g.needsByIndex[3], [2]);
    assert.deepStrictEqual(g.needsByIndex[4], [1, 2]);
    // From the importing operation: every match (ambiguous, as before).
    assert.deepStrictEqual(g.needsByIndex[5], [0, 1, 2]);
  });

  it('falls back to the importing operation when the fragment has no match', () => {
    const steps = [
      step({ name: 'login' }),
      step({ name: 'use', needs: ['login'], usesScope: ['f1'] }),
    ];
    assert.deepStrictEqual(buildStepDepGraph(steps).needsByIndex[1], [0]);
  });
});

describe('needs: listed order and prerequisitesToRun', () => {
  const steps = [
    step({ name: 'version' }),
    step({ name: 'region' }),
    step({ name: 'target', needs: ['version'] }),
    step({ name: 'apply', needs: ['target', 'region'] }),
  ];
  const g = buildStepDepGraph(steps);

  it('keeps the order the needs list names', () => {
    assert.deepStrictEqual(g.needsListed[3], [2, 1]);
    assert.deepStrictEqual(g.needsByIndex[3], [1, 2]);
  });

  it('runs each unmet need in listed order, its own unmet needs first', () => {
    assert.deepStrictEqual(
      prerequisitesToRun(g, 3, () => false),
      [0, 2, 1],
    );
  });

  it('never re-runs a satisfied prerequisite, nor looks behind it', () => {
    // target done (its needs were met when it ran): only region runs.
    assert.deepStrictEqual(
      prerequisitesToRun(g, 3, (k) => k === 2),
      [1],
    );
    assert.deepStrictEqual(
      prerequisitesToRun(g, 3, () => true),
      [],
    );
  });
});

describe('needs: envExcludedNeeds', () => {
  const steps = [
    step({ name: 'prod-only', when: ['production'] }),
    step({ name: 'any', needs: ['prod-only'] }),
    step({ name: 'staging-only', when: ['staging'], needs: ['prod-only'] }),
  ];

  it('flags a dependency `when:` leaves out of an env the dependent runs in', () => {
    const issues = envExcludedNeeds(steps, 'staging');
    assert.deepStrictEqual(
      issues.map((i) => [i.kind, i.stepIndex, i.env]),
      [
        ['env-excluded', 1, 'staging'],
        ['env-excluded', 2, 'staging'],
      ],
    );
    assert.match(
      issues[0].message,
      /^\[staging\] Step 2 \(any\): needs 'prod-only', which does not run in staging \(when: \[production\]\)$/,
    );
  });

  it('is clean in an env where the dependency runs', () => {
    assert.deepStrictEqual(envExcludedNeeds(steps, 'production'), []);
  });
});

describe('needs: operationNeedsIssues (rollback lists)', () => {
  const env = [{ name: 'staging' }] as never;

  it('an entry needs a sibling entry of its own rollback list', () => {
    const issues = operationNeedsIssues({
      environments: env,
      steps: [
        step({
          name: 'Deploy',
          rollback: [
            { name: 'derive', command: 'echo d' },
            { name: 'undo', command: 'echo u', needs: ['derive'] },
          ],
        }),
      ],
    });
    assert.deepStrictEqual(issues, []);
  });

  it('an entry that needs a forward step is rollback-forward-ref', () => {
    const issues = operationNeedsIssues({
      environments: env,
      steps: [
        step({ name: 'derive', command: 'echo d' }),
        step({
          name: 'Deploy',
          rollback: [{ command: 'echo undo', needs: ['derive'] }],
        }),
      ],
      rollback: { steps: [{ command: 'echo x', needs: ['Deploy'] }] },
    });
    assert.deepStrictEqual(
      issues.map((i) => i.kind),
      ['rollback-forward-ref', 'rollback-forward-ref'],
    );
    assert.match(
      issues[0].message,
      /^Step 2 \(Deploy\) rollback, entry 1 \(echo undo\): needs 'derive', a step of the forward flow\./,
    );
    assert.match(issues[1].message, /^Operation rollback, entry 1/);
  });

  it('unknown, forward and cyclic needs inside a rollback list are reported', () => {
    const issues = operationNeedsIssues({
      environments: env,
      steps: [step({ name: 'A' })],
      rollback: {
        steps: [
          { name: 'one', command: 'x', needs: ['two'] },
          { name: 'two', command: 'y', needs: ['one'] },
          { name: 'three', command: 'z', needs: ['ghost'] },
        ],
      },
    });
    const kinds = new Set(issues.map((i) => i.kind));
    assert.ok(kinds.has('forward-ref'));
    assert.ok(kinds.has('cycle'));
    assert.ok(kinds.has('unknown-ref'));
  });
});
