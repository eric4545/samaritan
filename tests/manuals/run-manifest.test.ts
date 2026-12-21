import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Operation } from '../../src/models/operation';
import type { RunManifest } from '../../src/models/run-manifest';
import { parseOperation } from '../../src/operations/parser';
import { parseRunManifest } from '../../src/operations/run-manifest-parser';
import { parseFixture } from '../fixtures/fixtures';

const STEP_ID_RUN_FIXTURE = join(
  process.cwd(),
  'tests/fixtures/runs/step-id-lookup.yaml',
);

const RUN_FIXTURE = join(
  process.cwd(),
  'tests/fixtures/runs/staging-2025-10-16-v1.yaml',
);

describe('generateManualWithMetadata with run manifest', () => {
  it('includes run info block in output', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateManualWithMetadata(
      operation,
      undefined,
      undefined,
      false,
      false,
      undefined,
      runManifest,
    );
    assert.ok(md.includes('**Run**: staging-2025-10-16-v1'), 'has run ID');
    assert.ok(md.includes('**Operator**: ops@example.com'), 'has operator');
    assert.ok(md.includes('**Status**: completed'), 'has status');
  });

  it('overlays run manifest evidence over static YAML evidence', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateManualWithMetadata(
      operation,
      undefined,
      undefined,
      false,
      false,
      undefined,
      runManifest,
    );
    assert.ok(
      md.includes('run 2025-10-16'),
      'uses run manifest description not YAML description',
    );
  });

  it('includes orphaned evidence section for unmatched steps', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateManualWithMetadata(
      operation,
      undefined,
      undefined,
      false,
      false,
      undefined,
      runManifest,
    );
    assert.ok(
      md.includes('Orphaned Evidence'),
      'has orphaned evidence section',
    );
    assert.ok(md.includes('orphaned-step'), 'lists orphaned step key');
  });

  it('works without run manifest (backward compat)', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const md = generateManualWithMetadata(operation);
    assert.ok(!md.includes('**Run**:'), 'no run info without manifest');
    assert.ok(!md.includes('Orphaned Evidence'), 'no orphaned section');
  });
});

describe('generateSingleEnvManual with run manifest', () => {
  it('includes run info block', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateSingleEnvManual(
      operation,
      'staging',
      false,
      undefined,
      runManifest,
    );
    assert.ok(md.includes('**Run**: staging-2025-10-16-v1'), 'has run ID');
  });

  it('renders captured evidence under each step', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateSingleEnvManual(
      operation,
      'staging',
      false,
      undefined,
      runManifest,
    );
    assert.ok(md.includes('**Evidence Captured**'), 'has evidence section');
    assert.ok(
      md.includes('web-server created'),
      'embeds command_output content',
    );
  });

  it('includes orphaned evidence section', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    const md = generateSingleEnvManual(
      operation,
      'staging',
      false,
      undefined,
      runManifest,
    );
    assert.ok(md.includes('Orphaned Evidence'), 'has orphaned section');
  });

  it('uses step.id for evidence lookup when available', async () => {
    const op = await parseFixture('withStepIds');
    const run = parseRunManifest(STEP_ID_RUN_FIXTURE);
    const md = generateSingleEnvManual(op, 'staging', false, undefined, run);
    assert.ok(
      md.includes('Found via step.id'),
      'resolves evidence via step.id not slugified name',
    );
  });

  it('falls back to slugified name when step has no id', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const runManifest = parseRunManifest(RUN_FIXTURE);
    // "Deploy Application" → "deploy-application" (slug) must match run manifest key
    const md = generateSingleEnvManual(
      operation,
      'staging',
      false,
      undefined,
      runManifest,
    );
    assert.ok(
      md.includes('Deployment command output (run 2025-10-16)'),
      'slug-based lookup worked',
    );
  });

  it('backward compat: works without run manifest', async () => {
    const operation = await parseFixture('evidenceWithResults');
    const md = generateSingleEnvManual(operation, 'staging');
    assert.ok(!md.includes('**Run**:'), 'no run info');
    assert.ok(!md.includes('Orphaned Evidence'), 'no orphaned section');
  });
});

async function parseOperationText(yaml: string): Promise<Operation> {
  const file = join(
    mkdtempSync(join(tmpdir(), 'sam-run-manifest-')),
    'op.yaml',
  );
  writeFileSync(file, yaml);
  return parseOperation(file);
}

describe('run manifest evidence keyed to a sub-step', () => {
  const yaml = `name: Sub-step evidence
version: 1.0.0
environments:
  - name: staging
steps:
  - name: Rotate
    type: manual
    instruction: Rotate the pool
    sub_steps:
      - id: drain-node
        name: Drain node
        type: manual
        instruction: Drain web-server-1
        sub_steps:
          - name: Check pods
            type: manual
            instruction: List the pods
`;
  const run: RunManifest = {
    id: 'staging-run-1',
    operation: 'op.yaml',
    environment: 'staging',
    status: 'completed',
    steps: {
      'drain-node': {
        evidence: [
          {
            type: 'command_output',
            content: 'node drained',
            description: 'Drain output for the sub-step',
          },
        ],
      },
      'check-pods': {
        evidence: [
          {
            type: 'command_output',
            content: 'pods listed',
            description: 'Pod list for the sub-sub-step',
          },
        ],
      },
    },
  } as RunManifest;

  for (const [label, render] of [
    [
      'multi-env',
      (op: Operation) =>
        generateManualWithMetadata(
          op,
          undefined,
          undefined,
          false,
          false,
          undefined,
          run,
        ),
    ],
    [
      '--env',
      (op: Operation) =>
        generateSingleEnvManual(op, 'staging', false, undefined, run),
    ],
  ] as const) {
    it(`${label}: matches the sub-step instead of listing it as orphaned`, async () => {
      const op = await parseOperationText(yaml);
      const md = render(op);
      assert.ok(!md.includes('Orphaned Evidence'), md);
      assert.ok(
        md.includes('Drain output for the sub-step'),
        'sub-step evidence',
      );
      assert.ok(
        md.includes('Pod list for the sub-sub-step'),
        'sub-sub-step evidence',
      );
    });
  }
});
