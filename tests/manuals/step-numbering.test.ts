import assert from 'node:assert';
import { describe, it } from 'node:test';
import { childStepLabel, multiEnvStepLabel } from '../../src/lib/step-position';
import {
  generateManual,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Step } from '../../src/models/operation';
import { parseFixture } from '../fixtures/fixtures';

// The step numbers the manuals print are the ones the Lean model proves
// injective (`formal/Samaritan/Manual.lean`: `dotted_inj`, `menv_inj`,
// `dotted_eq_menv`): the single-env manual prints `childStepLabel` (1.2.1),
// the multi-env manual `multiEnvStepLabel` of it (1b1). The generators build
// those numbers inline, so this ties what they print to the proved functions.
function labelled(
  steps: Step[],
  parent = '',
): { label: string; name: string }[] {
  return steps.flatMap((step, i) => {
    const label = childStepLabel(parent, i);
    return [
      { label, name: step.name },
      ...labelled(step.sub_steps ?? [], label),
    ];
  });
}

describe('manual step numbers are the proved labels', () => {
  it('multi-env prints multiEnvStepLabel, single-env prints childStepLabel', async () => {
    const operation = await parseFixture('nestedSubSteps3Levels');
    const steps = labelled(operation.steps);
    assert.ok(
      steps.some((s) => s.label.split('.').length === 4),
      'fixture reaches depth 4',
    );

    const multi = generateManual(operation);
    const single = generateSingleEnvManual(operation, 'production');
    // Heading texts of the single-env manual, compared as plain strings: a
    // RegExp built from a step name would treat its `.`, `\\`, `(`… as syntax.
    const singleHeadings = new Set(
      single
        .split('\n')
        .filter((line) => /^#{1,6} /.test(line))
        .map((line) => line.replace(/^#{1,6} /, '')),
    );
    for (const { label, name } of steps) {
      assert.ok(
        multi.includes(`Step ${multiEnvStepLabel(label)}: ${name}`),
        `multi-env manual lacks "Step ${multiEnvStepLabel(label)}: ${name}"`,
      );
      assert.ok(
        singleHeadings.has(`Step ${label}: ${name}`),
        `single-env manual lacks the heading "Step ${label}: ${name}"`,
      );
    }
    // And no two steps share a number in either manual.
    const multiNumbers = steps.map((s) => multiEnvStepLabel(s.label));
    assert.strictEqual(new Set(multiNumbers).size, steps.length);
  });
});
