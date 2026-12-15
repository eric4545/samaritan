import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManual,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { parseFixture } from '../fixtures/fixtures';

const PROD_ONLY = /prod-only-(drain|page|global)/;

/** The table row of one environment (`| staging | … |`), multi-env Markdown. */
function rowsOf(md: string, env: string): string[] {
  return md.split('\n').filter((line) => line.startsWith(`| ${env} |`));
}

// Regression: `when:` on a nested rollback sub-step was ignored by every
// manual, and a top-level entry's `when:` by the `--env` manuals. The
// staging manual showed production-only rollback steps.
describe('rollback `when:` at every level, in every manual', () => {
  it('single-env Markdown leaves other environments out, numbers kept', async () => {
    const operation = await parseFixture('rollbackNestedWhen');
    const staging = generateSingleEnvManual(operation, 'staging');
    assert.doesNotMatch(staging, PROD_ONLY);
    // Warm the cache is the 2nd sub-step: it keeps its number.
    assert.match(staging, /#### 🔄 Rollback\.2: Warm the cache/);
    assert.match(staging, /echo warm-both/);

    const production = generateSingleEnvManual(operation, 'production');
    assert.match(production, /prod-only-drain/);
    assert.match(production, /prod-only-page/);
    assert.match(production, /prod-only-global/);
  });

  it('multi-env Markdown keeps production-only entries out of the staging row', async () => {
    const operation = await parseFixture('rollbackNestedWhen');
    const md = generateManual(operation);
    const staging = rowsOf(md, 'staging');
    assert.ok(staging.length > 0);
    for (const row of staging) assert.doesNotMatch(row, PROD_ONLY);
    assert.ok(staging.some((row) => /↳ 2: Warm the cache/.test(row)));
    assert.ok(
      rowsOf(md, 'production').some((row) => /prod-only-drain/.test(row)),
    );
    // The plan's production-only sub-step row: '-' for staging.
    assert.match(
      md,
      /\| Rollback Step 1\.1: Production check \| - \| `echo prod-only-global` \|/,
    );
  });

  it('ADF --env staging leaves them out', async () => {
    const operation = await parseFixture('rollbackNestedWhen');
    const staging = generateADFString(operation, undefined, 'staging', false);
    assert.doesNotMatch(staging, PROD_ONLY);
    assert.match(staging, /warm-both/);
    const all = generateADFString(operation, undefined, undefined, false);
    assert.match(all, /prod-only-drain/);
  });

  it('Confluence --env staging leaves them out', async () => {
    const operation = await parseFixture('rollbackNestedWhen');
    const staging = generateConfluenceContent(
      operation,
      false,
      false,
      'staging',
    );
    assert.doesNotMatch(staging, PROD_ONLY);
    assert.match(staging, /warm-both/);
    const all = generateConfluenceContent(operation, false);
    assert.match(all, /prod-only-drain/);
  });
});
