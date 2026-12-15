import assert from 'node:assert';
import { describe, it } from 'node:test';
import { OperationValidator } from '../../src/cli/commands/validate';
import { buildStepDepGraph } from '../../src/lib/step-deps';
import { getFixturePath, parseFixture } from '../fixtures/fixtures';

describe('needs on uses: fragment steps', () => {
  it('stamps each uses: expansion with its own scope', async () => {
    const op = await parseFixture('needsFragment');
    const [a, b, c, d, report] = op.steps;
    assert.strictEqual(a.usesScope?.length, 1);
    assert.deepStrictEqual(a.usesScope, b.usesScope);
    assert.deepStrictEqual(c.usesScope, d.usesScope);
    assert.notDeepStrictEqual(a.usesScope, c.usesScope);
    assert.strictEqual(report.usesScope, undefined);
  });

  it('resolves fragment-local first: each restart needs its own read', async () => {
    const op = await parseFixture('needsFragment');
    const g = buildStepDepGraph(op.steps);
    assert.deepStrictEqual(g.needsByIndex, [[], [0], [], [2], [1, 3]]);
  });

  it('validates clean (no ambiguous-ref for the repeated name)', async () => {
    const log = console.log;
    console.log = () => {};
    try {
      const result = await new OperationValidator().validateFile(
        getFixturePath('needsFragment'),
      );
      assert.deepStrictEqual(result.errors, []);
      assert.ok(
        !result.warnings.some((w) => w.includes('ambiguous')),
        result.warnings.join('\n'),
      );
    } finally {
      console.log = log;
    }
  });
});
