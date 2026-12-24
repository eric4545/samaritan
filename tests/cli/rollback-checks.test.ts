import assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { operationDocsMarkdown } from '../../src/cli/commands/generate';
import { OperationValidator } from '../../src/cli/commands/validate';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { parseOperation } from '../../src/operations/parser';

const root = mkdtempSync(join(tmpdir(), 'samaritan-rollback-checks-'));
after(() => rmSync(root, { recursive: true, force: true }));

const HEAD = `name: Rollback checks
version: 1.0.0
description: d
author: alice
environments:
  - { name: staging, description: s, variables: { APP: web-server } }
  - { name: production, description: p, variables: { APP: web-server } }
`;
let seq = 0;
function write(body: string): string {
  const file = join(root, `op-${seq++}.yaml`);
  writeFileSync(file, HEAD + body);
  return file;
}
writeFileSync(
  join(root, 'restore.yaml'),
  `steps:
  - name: \${STEP_NAME}
    sub_steps:
      - name: Read the gate
        instruction: \${GATE_NOTE}
      - name: Reapply
        command: echo restore \${STACK}
`,
);

async function validate(file: string) {
  const log = console.log;
  console.log = () => {};
  try {
    return await new OperationValidator().validateFile(file);
  } finally {
    console.log = log;
  }
}

describe('uses: in the sub_steps of a rollback entry', () => {
  const body = (vars: string) => `steps:
  - name: Deploy
    command: echo deploy
rollback:
  steps:
    - name: Restore the stacks
      sub_steps:
        - name: Plain
          command: echo plain
        - uses: ./restore.yaml
          with: { ${vars} }
`;

  it('expands with its with: values, in both Markdown manuals', async () => {
    const op = await parseOperation(
      write(body('STEP_NAME: Stack A, STACK: stack-a, GATE_NOTE: Check first')),
    );
    for (const manual of [
      generateManualWithMetadata(op),
      generateSingleEnvManual(op, 'staging'),
    ]) {
      assert.match(manual, /Rollback Step 1\.2: Stack A/);
      assert.match(manual, /Rollback Step 1\.2\.1: Read the gate/);
      assert.match(manual, /Check first/);
      assert.match(manual, /Rollback Step 1\.2\.2: Reapply/);
      assert.match(manual, /echo restore stack-a/);
    }
  });

  it('a with: value the file needs and does not get is an error', async () => {
    const { valid, errors } = await validate(
      write(body('STEP_NAME: Stack A, STAK: stack-a, GATE_NOTE: Check first')),
    );
    assert.equal(valid, false);
    assert.match(
      errors.join('\n'),
      /rollback\.steps\[0\]\.sub_steps\[1\]\.with: Required variables not provided: STACK/,
    );
  });
});

describe('validate checks the variables of rollback entries', () => {
  const undefinedNames = async (body: string) =>
    (await validate(write(body))).warnings.filter((w) =>
      /not defined in environment/.test(w),
    );

  it('names the entry, at any depth of any list', async () => {
    const found = await undefinedNames(`steps:
  - name: Deploy
    command: echo \${APP}
    rollback:
      - name: Undo
        sub_steps:
          - name: Restore
            command: echo \${ONE}
    variants:
      production:
        rollback:
          - name: Undo in production
            command: echo \${TWO}
rollback:
  steps:
    - name: Global
      instruction: Tell \${THREE}
`);
    const one = 'Step 1 (Deploy), rollback 1.1 (Restore)';
    const two =
      'Step 1 (Deploy), rollback in production 1 (Undo in production)';
    assert.deepEqual(found, [
      `Variable 'ONE' used in ${one} but not defined in environment 'staging'`,
      `Variable 'THREE' used in Rollback 1 (Global) but not defined in environment 'staging'`,
      `Variable 'ONE' used in ${one} but not defined in environment 'production'`,
      `Variable 'TWO' used in ${two} but not defined in environment 'production'`,
      `Variable 'THREE' used in Rollback 1 (Global) but not defined in environment 'production'`,
    ]);
  });

  it('knows the variables an entry can see', async () => {
    // Its step's, its own, its parent entry's, a loop's, a capture, built-ins.
    const found = await undefinedNames(`steps:
  - name: Deploy
    command: echo v1
    variables: { OWNER: web }
    capture: { VERSION: { pattern: '(v\\d+)' } }
    rollback:
      - name: Undo
        variables: { PARENT: a, CHAIN: '\${OWNER}-\${APP}' }
        sub_steps:
          - name: Restore
            variables: { OWN: b }
            command: echo \${OWNER} \${PARENT} \${OWN} \${CHAIN} \${VERSION} \${CURRENT_DATE}
          - name: Each
            foreach: { var: SVC, values: [x, y] }
            command: echo \${SVC}
`);
    assert.deepEqual(found, []);
  });

  it('reports a broken chain once, where it is written', async () => {
    const found = await undefinedNames(`steps:
  - name: Deploy
    command: echo deploy
rollback:
  steps:
    - name: Global
      variables: { CHAIN: 'x-\${NOWHERE}' }
      sub_steps:
        - name: Restore
          command: echo \${CHAIN}
`);
    assert.equal(found.length, 2, found.join('\n'));
    for (const w of found)
      assert.match(w, /'CHAIN' \(Rollback 1 \(Global\)\) references/);
  });
});

describe('generate docs lists a step rollback in full', () => {
  it('sub-steps with their numbers; a lone command as before', async () => {
    const docs = operationDocsMarkdown(
      await parseOperation(
        write(`steps:
  - name: Deploy
    command: echo deploy
    rollback:
      - command: echo undo
      - name: Restore
        sub_steps:
          - name: Table
            command: echo restore table
          - name: Tell the team
            instruction: Post in the channel
`),
      ),
    );
    assert.ok(
      docs.includes(
        '**Rollback**:\n`echo undo`\n2. Restore\n2.1. Table: `echo restore table`\n2.2. Tell the team: Post in the channel',
      ),
      docs,
    );
  });
});
