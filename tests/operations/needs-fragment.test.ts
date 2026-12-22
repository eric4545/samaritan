import assert from 'node:assert';
import {
  copyFileSync,
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

describe('needs on sub-steps imported from a uses: file', () => {
  const quiet = async <T>(fn: () => Promise<T>): Promise<T> => {
    const log = console.log;
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = log;
    }
  };

  it('validates clean: each copy needs its own sibling and the top-level step', async () => {
    const result = await quiet(() =>
      new OperationValidator().validateFile(getFixturePath('needsSubstep'), {
        strict: true,
      }),
    );
    assert.deepStrictEqual(result.errors, []);
    assert.ok(
      !result.warnings.some((w) => /needs|ambiguous|ignored/.test(w)),
      result.warnings.join('\n'),
    );
  });

  it('a sub-step needs entry that names no step fails validate --strict', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-substep-needs-'));
    try {
      const op = join(dir, 'op.yaml');
      copyFileSync(getFixturePath('needsSubstep'), op);
      cpSync(
        'tests/fixtures/operations/features/needs-substep',
        join(dir, 'needs-substep'),
        { recursive: true },
      );
      const fragment = join(dir, 'needs-substep/rotate.yaml');
      writeFileSync(
        fragment,
        readFileSync(fragment, 'utf8').replace(
          'needs: [enter-workdir, prepare]',
          'needs: [enter-workdri, prepare]',
        ),
      );
      const result = await quiet(() =>
        new OperationValidator().validateFile(op, { strict: true }),
      );
      assert.ok(result.errors.length > 0, 'not valid');
      assert.ok(
        result.errors.includes(
          "Step 2.2 (restart): dependency 'enter-workdri' not found among step names or IDs",
        ),
        result.errors.join('\n'),
      );
      assert.ok(
        result.errors.includes(
          "Step 3.2 (restart): dependency 'enter-workdri' not found among step names or IDs",
        ),
        result.errors.join('\n'),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
