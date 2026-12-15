import assert from 'node:assert';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { EventLogger } from '../../src/lib/event-logger';
import { createEventLogger } from '../../src/lib/event-logger';
import {
  filterRollbackByEnv,
  findNearestRollbackSource,
  rollbackAppliesToEnv,
  scopeStepRollbacksToEnv,
} from '../../src/lib/rollback';
import { buildStepDepGraph } from '../../src/lib/step-deps';
import { StepController, type StepControllerOptions } from '../../src/lib/tui';
import type { RollbackStep, Step } from '../../src/models/operation';

function makeLogger(id: string): EventLogger {
  return createEventLogger(id, join(tmpdir(), 'op.yaml'));
}

function cleanLogger(logger: EventLogger): void {
  logger.close();
  if (existsSync(logger.path)) unlinkSync(logger.path);
}

function readLog(logger: EventLogger): Array<Record<string, any>> {
  return readFileSync(logger.path, 'utf-8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

describe('StepController and rollback', () => {
  const opts = (logger: EventLogger): StepControllerOptions => ({
    logger,
    tmux: undefined,
    sessionState: null as any,
    autoSend: false,
    autoExec: false,
  });

  // Rollback entries are walked by the run's step loop; the controller has
  // no path that sends rollback commands by itself (they went out with
  // Enter and were recorded `success`, with no gate).
  it('has no send-only rollback path', () => {
    const proto = StepController.prototype as unknown as Record<
      string,
      unknown
    >;
    assert.strictEqual(proto.rollback, undefined);
    assert.strictEqual(proto.runRollbackSteps, undefined);
  });

  it("tags a rollback entry's verify, send and completion with index + context", async () => {
    const logger = makeLogger('rb-tag-1');
    try {
      const ctrl = new StepController(opts(logger));
      const tag = { index: 2, context: 'rollback' };
      ctrl.verifyOutput(
        { name: 'Undo', expect: { contains: 'ok' } } as Step,
        0,
        'ok\n',
        undefined,
        undefined,
        tag,
      );
      await ctrl.sendCommand('default', 'echo undo', 0, tag);
      ctrl.completeStep(0, tag);
      // A forward step's events carry neither.
      ctrl.completeStep(1);
      const events = readLog(logger);
      const tagged = events.filter((e) => e.context === 'rollback');
      assert.deepStrictEqual(
        tagged.map((e) => [e.type, e.step, e.index]),
        [
          ['assert_result', 0, 2],
          ['command_sent', undefined, 2],
          ['step_complete', 0, 2],
        ],
      );
      const forward = events.find(
        (e) => e.type === 'step_complete' && e.step === 1,
      );
      assert.ok(forward);
      assert.strictEqual(forward.context, undefined);
      assert.strictEqual(forward.index, undefined);
    } finally {
      cleanLogger(logger);
    }
  });

  it('StepController has waitForCompletion method', () => {
    assert.strictEqual(
      typeof StepController.prototype.waitForCompletion,
      'function',
      'StepController must have waitForCompletion method',
    );
  });
});

describe('rollback `when:` at every level', () => {
  const rollback: RollbackStep[] = [
    {
      name: 'Restore',
      sub_steps: [
        { name: 'Drain', command: 'echo drain', when: ['production'] },
        { name: 'Warm', command: 'echo warm' },
      ],
    },
    { name: 'Page owner', instruction: 'page', when: ['production'] },
    {
      name: 'Prod-only group',
      sub_steps: [{ command: 'echo x', when: ['production'] }],
    },
  ];

  it('filterRollbackByEnv drops nested entries for other environments', () => {
    const staging = filterRollbackByEnv(rollback, 'staging');
    assert.deepStrictEqual(
      staging.map((rb) => [rb.name, rb.sub_steps?.map((s) => s.name)]),
      // The group whose only sub-step is production-only goes too.
      [['Restore', ['Warm']]],
    );
    const production = filterRollbackByEnv(rollback, 'production');
    assert.strictEqual(production.length, 3);
    // Nothing filtered: the same objects (provenance survives).
    assert.strictEqual(production[0], rollback[0]);
  });

  it("rollbackAppliesToEnv reads only the entry's own when", () => {
    assert.strictEqual(rollbackAppliesToEnv(rollback[0], 'staging'), true);
    assert.strictEqual(rollbackAppliesToEnv(rollback[1], 'staging'), false);
    assert.strictEqual(rollbackAppliesToEnv(rollback[1], 'production'), true);
  });

  it('scopeStepRollbacksToEnv narrows step and sub-step rollbacks', () => {
    const steps = [
      {
        name: 'Deploy',
        type: 'manual',
        rollback,
        sub_steps: [{ name: 'Child', type: 'manual', rollback: [rollback[1]] }],
      },
    ] as Step[];
    const [scoped] = scopeStepRollbacksToEnv(steps, 'staging');
    assert.deepStrictEqual(
      scoped.rollback?.map((rb) => rb.name),
      ['Restore'],
    );
    assert.deepStrictEqual(scoped.sub_steps?.[0].rollback, []);
  });
});

describe('findNearestRollbackSource', () => {
  function step(
    name: string,
    opts: { id?: string; needs?: string[]; rollback?: boolean } = {},
  ): Step {
    return {
      name,
      type: 'manual',
      id: opts.id,
      needs: opts.needs,
      rollback: opts.rollback ? [{ command: `undo ${name}` }] : undefined,
    } as Step;
  }

  it('scans earlier steps in document order', () => {
    const steps = [step('A', { rollback: true }), step('B'), step('C')];
    const found = findNearestRollbackSource(steps, 2);
    assert.strictEqual(found?.stepIndex, 0);
    assert.strictEqual(found?.rollback[0].command, 'undo A');
  });

  it('prefers the needs chain over document order', () => {
    // C needs A (has rollback); B (nearer in doc order) also has rollback,
    // but the needs chain wins.
    const steps = [
      step('A', { id: 'a', rollback: true }),
      step('B', { rollback: true }),
      step('C', { needs: ['a'] }),
    ];
    const graph = buildStepDepGraph(steps);
    const found = findNearestRollbackSource(steps, 2, { graph });
    assert.strictEqual(
      found?.stepIndex,
      0,
      'should follow the needs chain to A',
    );
  });

  it('follows a transitive needs chain', () => {
    const steps = [
      step('A', { id: 'a', rollback: true }),
      step('B', { id: 'b', needs: ['a'] }),
      step('C', { needs: ['b'] }),
    ];
    const graph = buildStepDepGraph(steps);
    const found = findNearestRollbackSource(steps, 2, { graph });
    assert.strictEqual(found?.stepIndex, 0, 'B has no rollback → hop to A');
  });

  it('respects the isCandidate filter', () => {
    const steps = [
      step('A', { rollback: true }),
      step('B', { rollback: true }),
      step('C'),
    ];
    // Only step 1 (B) is a candidate.
    const found = findNearestRollbackSource(steps, 2, {
      isCandidate: (i) => i === 1,
    });
    assert.strictEqual(found?.stepIndex, 1);
  });

  it('returns undefined when nothing qualifies', () => {
    const steps = [step('A'), step('B'), step('C')];
    assert.strictEqual(findNearestRollbackSource(steps, 2), undefined);
  });
});
