import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Operation } from '../../src/models/operation';
import { parseFixture } from '../fixtures/fixtures';

// when-scope-gaps.yaml:
//   Step 1  Warm web-server cache   when: [production] (+ rollback)
//   Step 2  Deploy web-server
//     2.1 / 2a  Drain node          when: [production]
//     2.2 / 2b  Restart web-server
//   Step 3  Seed demo data          when: [qa]  (not a declared environment)
//   Step 4  Verify web-server
//
// Every manual keeps the authored numbers (the run uses them too) and shows a
// left-out step as a one-line entry: never its command, checks or rollback.
const LEFT_OUT_BODIES = [
  'warm-production-only',
  'cool-production-only',
  'drain-production-only',
  'seed-qa-only',
];

function assertNoLeftOutBody(output: string, bodies = LEFT_OUT_BODIES): void {
  for (const body of bodies) {
    assert.ok(!output.includes(body), `${body} must not be rendered`);
  }
}

describe('steps when: leaves out keep their number in every manual', () => {
  it('Markdown --env: every number in order, left-out steps as one line', async () => {
    const op = await parseFixture('whenScopeGaps');
    const md = generateSingleEnvManual(op, 'staging');
    const headings = [...md.matchAll(/^#{2,3} (Step [\d.]+: .*)$/gm)].map(
      (m) => m[1],
    );
    assert.deepStrictEqual(headings, [
      'Step 1: Warm web-server cache (not in staging)',
      'Step 2: Deploy web-server',
      'Step 2.1: Drain node (not in staging)',
      'Step 2.2: Restart web-server',
      'Step 3: Seed demo data (not in staging)',
      'Step 4: Verify web-server',
    ]);
    assert.ok(
      md.includes('> ⏭ Not in staging: runs only in production.'),
      'says where the left-out step runs',
    );
    assert.ok(md.includes('> ⏭ Not in staging: runs only in qa.'));
    assertNoLeftOutBody(md);
    assert.ok(md.includes('echo deploy') && md.includes('echo verify'));
  });

  it('Markdown --env production: the step it runs is rendered in full', async () => {
    const op = await parseFixture('whenScopeGaps');
    const md = generateSingleEnvManual(op, 'production');
    assert.ok(md.includes('## Step 1: Warm web-server cache\n'));
    assert.ok(md.includes('echo warm-production-only'));
    assert.ok(md.includes('### Step 2.1: Drain node\n'));
    assert.ok(md.includes('## Step 3: Seed demo data (not in production)'));
    assertNoLeftOutBody(md, ['seed-qa-only']);
  });

  it('multi-env Markdown: authored numbers (Step 4 stays Step 4)', async () => {
    const op = await parseFixture('whenScopeGaps');
    const md = generateManualWithMetadata(op);
    assert.match(md, /\| \[ \] Step 1: Warm web-server cache /);
    assert.match(
      md,
      /\| ⏭ Step 3: Seed demo data<br><em>Not in any environment of this operation: runs only in qa<\/em> \| — \| — \|/,
    );
    assert.match(md, /\| \[ \] Step 4: Verify web-server /);
    assert.ok(!md.includes('Step 3: Verify'), 'not renumbered');
    assertNoLeftOutBody(md, ['seed-qa-only']);
  });

  it('table Markdown for one environment (HTML --env): authored numbers, no leak', async () => {
    const op = await parseFixture('whenScopeGaps');
    const md = generateManualWithMetadata(op, undefined, 'staging');
    const labels = [
      ...md.matchAll(/\| (?:\[ \] |⏭ )(?:&nbsp;)*(Step \w+)/g),
    ].map((m) => m[1]);
    assert.deepStrictEqual(labels, [
      'Step 1',
      'Step 2',
      'Step 2a',
      'Step 2b',
      'Step 3',
      'Step 4',
    ]);
    assert.match(
      md,
      /\| ⏭ Step 1: Warm web-server cache<br><em>Not in staging: runs only in production<\/em> \| — \|/,
    );
    assertNoLeftOutBody(md);
  });

  it('Confluence --env: authored numbers, left-out rows marked (off)', async () => {
    const op = await parseFixture('whenScopeGaps');
    const wiki = generateConfluenceContent(op, false, false, 'staging');
    const labels = [...wiki.matchAll(/^\| \((?:i|off)\) (Step \w+):/gm)].map(
      (m) => m[1],
    );
    assert.deepStrictEqual(labels, [
      'Step 1',
      'Step 2',
      'Step 2a',
      'Step 2b',
      'Step 3',
      'Step 4',
    ]);
    assert.ok(
      wiki.includes(
        '| (off) Step 2a: Drain node\n_Not in staging: runs only in production_ | — |',
      ),
    );
    assertNoLeftOutBody(wiki);
  });

  it('ADF --env: authored numbers, left-out rows and no rollback leak', async () => {
    const op = await parseFixture('whenScopeGaps');
    const adf = generateADFString(op, undefined, 'staging');
    for (const label of [
      '⏭ Step 1: Warm web-server cache',
      'Step 2: Deploy web-server',
      '⏭ Step 2a: Drain node',
      'Step 2b: Restart web-server',
      '⏭ Step 3: Seed demo data',
      'Step 4: Verify web-server',
    ]) {
      assert.ok(adf.includes(label), label);
    }
    assert.ok(adf.includes('Not in staging: runs only in production'));
    // The production-only step's rollback used to appear in the staging
    // ADF manual's Rollback Procedures.
    assertNoLeftOutBody(adf);
  });

  it('an environment where every step is left out still lists every number', () => {
    const op = {
      name: 'all-hidden',
      version: '1.0.0',
      description: 'x',
      environments: [
        { name: 'staging', description: 's' },
        { name: 'production', description: 'p' },
      ],
      steps: [
        { name: 'A', type: 'manual', when: ['production'], command: 'echo a' },
        { name: 'B', type: 'manual', when: ['production'], command: 'echo b' },
      ],
    } as unknown as Operation;
    const md = generateSingleEnvManual(op, 'staging');
    assert.ok(md.includes('## Step 1: A (not in staging)'));
    assert.ok(md.includes('## Step 2: B (not in staging)'));
    assert.ok(!md.includes('echo a') && !md.includes('echo b'));
  });
});
