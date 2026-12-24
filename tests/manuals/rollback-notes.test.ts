import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  generateConfluenceContent,
  operationDocsMarkdown,
} from '../../src/cli/commands/generate';
import { OperationValidator } from '../../src/cli/commands/validate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { generateMinimalManual } from '../../src/manuals/minimal-generator';
import { parseOperation } from '../../src/operations/parser';

const root = mkdtempSync(join(tmpdir(), 'samaritan-rollback-notes-'));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;
function write(steps: string): string {
  const file = join(root, `op-${seq++}.yaml`);
  writeFileSync(
    file,
    `name: Rollback notes
version: 1.0.0
description: d
author: alice
environments:
  - { name: staging, description: s, variables: { APP: web-server } }
${steps}`,
  );
  return file;
}

const GATE = `- name: Lead approves
  type: approval
  description: "Ask a|b about \${APP}"
  ticket: OPS-0000
- name: Restore
  needs: [Lead approves]
  command: echo restore
  evidence: { required: true, types: [screenshot] }
`;
const indent = (text: string, by: number) =>
  text.replace(/^/gm, ' '.repeat(by));
const STEP = `steps:\n  - name: Deploy\n    command: echo deploy\n`;
const LISTS = {
  'step rollback': `${STEP}    rollback:\n${indent(GATE, 6)}`,
  'nested in a step rollback': `${STEP}    rollback:\n      - name: Block\n        sub_steps:\n${indent(GATE, 10)}`,
  'rollback.steps': `${STEP}rollback:\n  steps:\n${indent(GATE, 4)}`,
};

describe('a rollback entry shows its gate, description and notes', () => {
  for (const [list, yaml] of Object.entries(LISTS)) {
    it(`${list}: in every format, with no command of its own`, async () => {
      const op = await parseOperation(write(yaml));
      const formats = {
        table: generateManualWithMetadata(op),
        single: generateSingleEnvManual(op, 'staging'),
        adf: generateADFString(op),
        confluence: generateConfluenceContent(op, false),
        docs: operationDocsMarkdown(op),
      };
      for (const [format, out] of Object.entries(formats)) {
        const has = (text: string) =>
          assert.ok(out.includes(text), `${format}: ${text}\n${out}`);
        has('approve or reject before going on');
        has('OPS-0000');
        has('Lead approves');
        has('screenshot');
        has(format === 'table' ? 'Ask a\\|b about' : 'Ask a|b about');
      }
      const minimal = generateMinimalManual(op, 'staging');
      assert.match(minimal, /### note Ask a\|b/);
      assert.match(minimal, /### approval/);
    });
  }

  it('resolves the description like a step does', async () => {
    const op = await parseOperation(write(LISTS['rollback.steps']));
    assert.match(
      generateSingleEnvManual(op, 'staging', true),
      /Ask a\|b about web-server/,
    );
  });

  it('puts the notes above the work in one table cell', async () => {
    const op = await parseOperation(
      write(
        `${STEP}rollback:\n  steps:\n    - name: R\n      description: First\n      command: echo r\n`,
      ),
    );
    assert.match(
      generateManualWithMetadata(op),
      /\| Rollback Step 1: R \| First<br>`echo r` \|/,
    );
  });

  it('--minimal keeps the condition of a rollback entry', async () => {
    const op = await parseOperation(
      write(
        `${STEP}rollback:\n  steps:\n    - name: R\n      if: "\${APP} == 'x'"\n      command: echo r\n`,
      ),
    );
    assert.match(generateMinimalManual(op, 'staging'), /### if .*\necho r/);
  });
});

describe('validate on rollback gates', () => {
  const run = async (yaml: string) => {
    const log = console.log;
    console.log = () => {};
    try {
      return await new OperationValidator().validateFile(write(yaml));
    } finally {
      console.log = log;
    }
  };

  it('does not call an approval-only entry empty', async () => {
    const { warnings } = await run(
      `${STEP}    rollback:\n      - { name: Lead approves, type: approval }\n`,
    );
    assert.deepEqual(warnings, []);
  });

  it('warns on needs in a variant rollback; the file stays valid', async () => {
    const { valid, warnings } = await run(
      `${STEP}    variants:\n      staging:\n        rollback:\n          - { name: Undo, command: echo u, needs: [Nope] }\n`,
    );
    assert.equal(valid, true);
    assert.match(
      warnings.join('\n'),
      /Step 1 \(Deploy\) rollback in staging, entry 1 \(Undo\): dependency 'Nope' not found/,
    );
  });
});
