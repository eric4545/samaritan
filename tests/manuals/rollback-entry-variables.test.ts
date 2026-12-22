import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { buildEffectiveRollback } from '../../src/lib/global-rollback';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Operation } from '../../src/models/operation';
import { parseFixture } from '../fixtures/fixtures';

// A rollback entry is a step: its own `variables:` resolve in its command,
// under its owning step's, and its sub-steps see both. Every manual format
// ignored an entry's own variables (`echo restore ${POOL}`), while the run
// resolved them; a folded entry (`aggregate_step_rollbacks`) also lost its
// step's variables, in the manuals and in the run's [g].

const FORMATS: Array<[string, (op: Operation, env?: string) => string]> = [
  [
    'markdown',
    (op, env) =>
      env
        ? generateSingleEnvManual(op, env, true)
        : generateManualWithMetadata(op, undefined, undefined, true),
  ],
  ['adf', (op, env) => generateADFString(op, undefined, env, true)],
  ['confluence', (op, env) => generateConfluenceContent(op, true, false, env)],
];

const EXPECTED = [
  'echo undo step-var entry-var',
  'echo nested step-var entry-var',
  'echo restore blue',
  'echo point blue',
];

describe('rollback entry variables resolve in every manual format', () => {
  for (const aggregate of [false, true]) {
    for (const [format, render] of FORMATS) {
      for (const env of [undefined, 'staging']) {
        it(`${format}${env ? ' --env' : ''}${aggregate ? ' (aggregated)' : ''}`, async () => {
          const op = await parseFixture('rollbackEntryVariables');
          if (aggregate && op.rollback) {
            op.rollback.aggregate_step_rollbacks = true;
          }
          const text = render(op, env);
          for (const line of EXPECTED) assert.ok(text.includes(line), line);
          assert.doesNotMatch(text, /\$\{(OWN|OWNER|POOL)\}/);
        });
      }
    }
  }
});

// The run's [g] builds its plan with the same helper from the completed steps.
describe('a folded rollback entry keeps its step’s variables', () => {
  it('buildEffectiveRollback: owner under the entry, sub-steps under both', async () => {
    const op = await parseFixture('rollbackEntryVariables');
    const plan = buildEffectiveRollback(
      { ...op.rollback, steps: [], aggregate_step_rollbacks: true },
      op.steps,
    );
    assert.deepStrictEqual(plan[0].variables, {
      OWNER: 'step-var',
      OWN: 'entry-var',
    });
    assert.deepStrictEqual(plan[0].sub_steps?.[0].variables, {
      OWNER: 'step-var',
      OWN: 'entry-var',
    });
  });
});
