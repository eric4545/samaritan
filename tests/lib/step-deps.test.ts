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
  withNeededSubSteps,
} from '../../src/lib/step-deps';
import { flattenStepTree } from '../../src/lib/step-walk';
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

describe('needs on sub-steps (nested scopes)', () => {
  const issuesOf = (steps: Step[], environments?: Array<{ name: string }>) =>
    operationNeedsIssues({
      steps,
      environments: environments as never,
    }).map((i) => `${i.kind}: ${i.message}`);

  it('flattens a tree with the manual labels', () => {
    const flat = flattenStepTree([
      step({ name: 'A' }),
      step({
        name: 'B',
        sub_steps: [
          step({ name: 'B1', sub_steps: [step({ name: 'B1a' })] }),
          step({ name: 'B2' }),
        ],
      }),
    ]);
    assert.deepStrictEqual(flat.labels, ['1', '2', '2.1', '2.1.1', '2.2']);
    const g = buildStepDepGraph(flat.steps, {
      labels: flat.labels,
      mode: 'nested',
    });
    // B1a (2.1.1) sits in B1 (2.1), which sits in B (2): innermost first.
    assert.deepStrictEqual(g.containers[3], [2, 1]);
    assert.deepStrictEqual(g.containers[0], []);
  });

  it('a sibling, then an enclosing level: the innermost match wins', () => {
    const steps = [
      step({ name: 'prepare' }),
      step({ name: 'enter' }),
      step({
        name: 'Rotate',
        sub_steps: [
          step({ name: 'enter' }),
          step({ name: 'restart', needs: ['enter', 'prepare'] }),
        ],
      }),
    ];
    const flat = flattenStepTree(steps);
    const g = buildStepDepGraph(flat.steps, {
      labels: flat.labels,
      mode: 'nested',
    });
    // restart (3.2 = flat 4): its sibling enter (flat 3), not the top-level
    // enter (flat 1), and the top-level prepare (flat 0).
    assert.deepStrictEqual(g.needsListed[4], [3, 0]);
    assert.deepStrictEqual(issuesOf(steps), []);
  });

  it('a sub-step ref that names no step is an unknown-ref error', () => {
    assert.deepStrictEqual(
      issuesOf([
        step({
          name: 'outer',
          sub_steps: [
            step({ name: 'alpha' }),
            step({ name: 'beta', needs: ['does-not-exist'] }),
          ],
        }),
      ]),
      [
        "unknown-ref: Step 1.2 (beta): dependency 'does-not-exist' not found among step names or IDs",
      ],
    );
  });

  it('a later sibling is a forward-ref; a sibling cycle is a cycle', () => {
    const forward = issuesOf([
      step({
        name: 'outer',
        sub_steps: [
          step({ name: 'alpha', needs: ['beta'] }),
          step({ name: 'beta' }),
        ],
      }),
    ]);
    assert.deepStrictEqual(forward, [
      'forward-ref: Step 1.1 (alpha): depends on a later step (Step 1.2 (beta)); dependencies must come earlier',
    ]);
    const cycle = issuesOf([
      step({
        name: 'outer',
        sub_steps: [
          step({ name: 'alpha', needs: ['beta'] }),
          step({ name: 'beta', needs: ['alpha'] }),
        ],
      }),
    ]);
    assert.ok(
      cycle.includes('cycle: Step 1.1 (alpha): part of a dependency cycle'),
      cycle.join('\n'),
    );
  });

  it('a sub-step that needs the step containing it is a self-ref', () => {
    assert.deepStrictEqual(
      issuesOf([
        step({
          name: 'outer',
          sub_steps: [step({ name: 'inner', needs: ['outer'] })],
        }),
      ]),
      [
        "self-ref: Step 1.1 (inner): cannot depend on 'outer', Step 1 (outer), which contains it",
      ],
    );
  });

  it("a top-level step still cannot name another step's sub-step", () => {
    assert.deepStrictEqual(
      issuesOf([
        step({ name: 'outer', sub_steps: [step({ name: 'inner' })] }),
        step({ name: 'after', needs: ['inner'] }),
      ]),
      [
        "unknown-ref: Step 2 (after): dependency 'inner' not found among step names or IDs",
      ],
    );
  });

  it('env-excluded applies to a sub-step need (sibling or outer level)', () => {
    const issues = issuesOf(
      [
        step({
          name: 'deploy',
          sub_steps: [step({ name: 'switch', needs: ['prepare'] })],
        }),
        step({ name: 'prepare', when: ['production'] }),
      ],
      [{ name: 'staging' }, { name: 'production' }],
    );
    // prepare comes later (also a forward-ref); staging leaves it out.
    assert.ok(
      issues.some((i) =>
        i.startsWith(
          "env-excluded: [staging] Step 1.1 (switch): needs 'prepare'",
        ),
      ),
      issues.join('\n'),
    );
    const sibling = issuesOf(
      [
        step({
          name: 'deploy',
          sub_steps: [
            step({ name: 'warm-cache', when: ['production'] }),
            step({ name: 'switch', needs: ['warm-cache'] }),
          ],
        }),
      ],
      [{ name: 'staging' }, { name: 'production' }],
    );
    assert.deepStrictEqual(sibling, [
      "env-excluded: [staging] Step 1.2 (switch): needs 'warm-cache', which does not run in staging (when: [production])",
    ]);
  });
});

describe('withNeededSubSteps: needing a section is needing its sub-steps', () => {
  const flat = flattenStepTree([
    step({
      name: 'Prepare',
      sub_steps: [
        step({ name: 'Drain' }),
        step({ name: 'Snapshot', sub_steps: [step({ name: 'Check' })] }),
      ],
    }),
    step({ name: 'Other' }),
    step({ name: 'Deploy', needs: ['Prepare'] }),
  ]);
  const authored = buildStepDepGraph(flat.steps, {
    labels: flat.labels,
    mode: 'nested',
  });

  it('walks the section, then everything under it', () => {
    const graph = withNeededSubSteps(authored, flat.labels, () => true);
    assert.deepStrictEqual(authored.needsListed[5], [0]);
    assert.deepStrictEqual(graph.needsListed[5], [0, 1, 2, 3]);
    assert.deepStrictEqual(graph.dependentsByIndex[3], [5]);
    // The heading alone does not meet the need; what ran is not run again.
    assert.deepStrictEqual(
      prerequisitesToRun(graph, 5, (k) => k <= 1),
      [2, 3],
    );
  });

  it('leaves out the sub-steps that are not part of this run', () => {
    const graph = withNeededSubSteps(authored, flat.labels, (k) => k !== 2);
    assert.deepStrictEqual(graph.needsListed[5], [0, 1, 3]);
  });
});
