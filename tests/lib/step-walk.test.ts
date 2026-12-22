import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  isSectionHeading,
  stepDisplayName,
  walkOperationSteps,
} from '../../src/lib/step-walk';
import type { Operation, Step } from '../../src/models/operation';

describe('walkOperationSteps', () => {
  it('visits steps, sub-steps, step rollbacks and the operation rollback', () => {
    const operation = {
      steps: [
        {
          name: 'Deploy',
          sub_steps: [
            {
              name: 'Deploy part',
              rollback: [{ name: 'Undo part', command: 'echo undo-part' }],
            },
          ],
          rollback: [
            {
              name: 'Undo deploy',
              sub_steps: [{ name: 'Undo nested', command: 'echo nested' }],
            },
          ],
        },
        { name: 'Check' },
      ],
      rollback: { steps: [{ name: 'Global undo' }, { command: 'echo x' }] },
    } as unknown as Operation;

    const names = [...walkOperationSteps(operation)].map(stepDisplayName);
    assert.deepStrictEqual(names, [
      'Deploy',
      'Deploy part',
      'Undo part',
      'Undo deploy',
      'Undo nested',
      'Check',
      'Global undo',
      '(rollback)',
    ]);
  });

  it('handles an operation without rollback', () => {
    const operation = { steps: [{ name: 'Only' }] } as unknown as Operation;
    assert.deepStrictEqual(
      [...walkOperationSteps(operation)].map((s) => s.name),
      ['Only'],
    );
  });
});

describe('isSectionHeading', () => {
  const parent = (more: object): Step =>
    ({
      name: 'Parent',
      type: 'manual',
      sub_steps: [{ name: 'Child', type: 'manual' }],
      ...more,
    }) as Step;

  it('a parent that only groups its sub-steps is a heading', () => {
    assert.ok(isSectionHeading(parent({})));
    assert.ok(isSectionHeading(parent({ instruction: 'Read this first' })));
    assert.ok(isSectionHeading(parent({ evidence: { required: false } })));
  });

  it('a parent with work, a check or a gate of its own is a step', () => {
    for (const work of [
      { command: 'echo x' },
      { script: 'x.sh' },
      { type: 'approval' },
      { expect: { contains: 'x' } },
      { confirm: 'The team agreed' },
      { evidence: { required: true } },
    ])
      assert.ok(!isSectionHeading(parent(work)), JSON.stringify(work));
  });

  it('a step without sub-steps is never a heading', () => {
    assert.ok(!isSectionHeading(parent({ sub_steps: undefined })));
    assert.ok(!isSectionHeading(parent({ sub_steps: [] })));
  });
});
