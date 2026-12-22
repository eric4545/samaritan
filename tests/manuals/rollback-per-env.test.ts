import assert from 'node:assert';
import { before, describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { generateMinimalManual } from '../../src/manuals/minimal-generator';
import type { Operation } from '../../src/models/operation';
import { parseFixture } from '../fixtures/fixtures';

// A manual with one column per environment showed the BASE rollback in every
// column: `variants.production` (its variables, its own `rollback`, or
// `variants` on the entry) was lost, so production's column named staging's
// target. Confluence also left out the rollback of a sub-step with no
// sub-steps of its own.

const ONLY_STAGING = [
  'undo-drain node-staging',
  'undo-resize pool-staging',
  'undo-switch-staging',
  'undo-announce-staging',
];
const ONLY_PRODUCTION = [
  'undo-drain node-production',
  'undo-resize pool-production',
  'undo-page',
  'undo-switch-production',
  'undo-switch-dns',
  'undo-announce-production',
];

/** Undo commands in a text, in order of appearance, each once. */
const undos = (text: string): string[] => [
  ...new Set(text.match(/undo-[a-z-]+(?: (?:node|pool)-[a-z]+)?/g) ?? []),
];

const RENDER: Record<string, (op: Operation, env?: string) => string> = {
  markdown: (op, env) =>
    env
      ? generateSingleEnvManual(op, env, true)
      : generateManualWithMetadata(op, undefined, undefined, true),
  adf: (op, env) => generateADFString(op, undefined, env, true),
  confluence: (op, env) => generateConfluenceContent(op, true, false, env),
};

describe('rollback per environment', () => {
  let op: Operation;
  before(async () => {
    op = await parseFixture('rollbackPerEnv');
  });

  const aggregated = (): Operation => ({
    ...op,
    rollback: { steps: [], aggregate_step_rollbacks: true },
  });

  for (const [format, render] of Object.entries(RENDER)) {
    for (const [mode, source] of [
      ['', () => op],
      [' (aggregated)', aggregated],
    ] as const) {
      it(`${format} --env shows that environment's undo only${mode}`, () => {
        assert.deepStrictEqual(
          undos(render(source(), 'staging')).sort(),
          [...ONLY_STAGING].sort(),
        );
        assert.deepStrictEqual(
          undos(render(source(), 'production')).sort(),
          [...ONLY_PRODUCTION].sort(),
        );
      });

      it(`${format} with a column per environment shows both${mode}`, () => {
        assert.deepStrictEqual(
          undos(render(source())).sort(),
          [...ONLY_STAGING, ...ONLY_PRODUCTION].sort(),
        );
      });
    }
  }

  it('--minimal resolves the same entries', () => {
    assert.deepStrictEqual(
      undos(generateMinimalManual(op, 'production')).sort(),
      [...ONLY_PRODUCTION].sort(),
    );
  });

  it('each command sits in its own environment’s cell', () => {
    const rows = RENDER.markdown(op)
      .split('\n')
      .filter((l) => /^\| (staging|production) \|.*undo-/.test(l));
    for (const row of rows) {
      const [other] = row.startsWith('| staging')
        ? [ONLY_PRODUCTION]
        : [ONLY_STAGING];
      assert.ok(!other.some((cmd) => row.includes(cmd)), row);
    }
    // `when: [production]` on the step: nothing to undo in staging.
    const page = RENDER.markdown(op).split('undo-page')[0].split('\n');
    assert.strictEqual(page.at(-2), '| staging | - |');
  });

  it('Rollback Procedures holds sub-step rollbacks too', () => {
    const [, section] = RENDER.markdown(op).split('## 🔄 Rollback Procedures');
    assert.deepStrictEqual(
      [...section.matchAll(/^### Rollback for: (.*)$/gm)].map((m) => m[1]),
      ['Drain', 'Resize', 'Page on-call', 'Switch', 'Announce'],
    );
  });

  it('Confluence keeps sub-step rollbacks as rows of the step table', () => {
    const lines = RENDER.confluence(op).split('\n');
    const at = lines.findIndex((l) =>
      l.startsWith('| (<) Rollback for Step 2a: Resize |'),
    );
    assert.ok(at > 0);
    assert.ok(lines[at - 1].endsWith(' |'), 'the table is still open');
  });
});
