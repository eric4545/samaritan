import assert from 'node:assert';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultLintConfig, type LintConfig } from '../../src/lib/lint/config';
import { type LintFinding, lintOperation } from '../../src/lib/lint/engine';
import type { Operation } from '../../src/models/operation';

const ENVS: Record<string, Record<string, string>> = {
  dev: {
    TICKET: 'OPS-0000',
    PACKAGE_URL: 's3://example-bucket/tickets/${TICKET}/app.zip',
  },
  staging: { PACKAGE_URL: 's3://example-bucket/releases/shared/app.zip' },
  production: { PACKAGE_URL: 's3://example-bucket/releases/shared/app.zip' },
};

function lint(
  steps: unknown[],
  config: Partial<LintConfig> = {},
): LintFinding[] {
  const operation = {
    name: 'foreign',
    version: '1.0.0',
    description: 'mock',
    environments: Object.entries(ENVS).map(([name, variables]) => ({
      name,
      variables,
    })),
    variables: ENVS,
    steps,
  } as unknown as Operation;
  return lintOperation(operation, {
    operationFile: join(tmpdir(), 'foreign.yaml'),
    config: { ...defaultLintConfig(), ...config },
  }).filter((f) => f.ruleId === 'env/foreign-reference');
}

const step = (command: string, extra: Record<string, unknown> = {}) => ({
  name: 'Deploy',
  type: 'manual',
  command,
  ...extra,
});

const SHARED = 's3://example-bucket/releases/shared/app.zip';

describe('env/foreign-reference', () => {
  it('is on by default as a warning, and names where the value is foreign', () => {
    const findings = lint([
      step(`aws ssm send-command --parameters package=${SHARED}`),
    ]);
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].severity, 'warning');
    assert.deepStrictEqual(findings[0].environments, ['dev']);
    assert.match(
      findings[0].message,
      /`s3:\/\/example-bucket\/releases\/shared\/app\.zip` is \$\{PACKAGE_URL\} of staging, production only, typed literally; write \$\{PACKAGE_URL\}/,
    );
  });

  it('a value resolved through a chain (dev ${TICKET}) is found too', () => {
    const findings = lint([
      step('aws s3 cp s3://example-bucket/tickets/OPS-0000/app.zip .'),
    ]);
    assert.deepStrictEqual(findings[0]?.environments, [
      'staging',
      'production',
    ]);
  });

  it('the ${VAR} itself is never reported', () => {
    assert.deepStrictEqual(
      lint([step('aws ssm send-command --parameters package=${PACKAGE_URL}')]),
      [],
    );
  });

  it('a step-level variable typed literally is reported on the variables', () => {
    const findings = lint([
      step('aws ssm send-command --parameters package=${URL}', {
        variables: { URL: SHARED },
      }),
    ]);
    assert.strictEqual(findings.length, 1);
    assert.match(findings[0].message, /typed literally in the step variables/);
  });

  it('variants and when: limit the environments', () => {
    assert.deepStrictEqual(
      lint([step(`deploy ${SHARED}`, { when: ['staging', 'production'] })]),
      [],
    );
    // dev runs its own variant command, so the base one is not dev's.
    assert.deepStrictEqual(
      lint([
        step(`deploy ${SHARED}`, {
          variants: { dev: { command: 'deploy ${PACKAGE_URL}' } },
        }),
      ]),
      [],
    );
    const variant = lint([
      step('deploy ${PACKAGE_URL}', {
        variants: { dev: { command: `deploy ${SHARED}` } },
      }),
    ]);
    assert.deepStrictEqual(variant[0]?.environments, ['dev']);
    assert.match(variant[0].message, /variants\.dev/);
  });

  it('options: ignore_values and min_value_length', () => {
    const steps = [step(`deploy ${SHARED}`)];
    assert.deepStrictEqual(
      lint(steps, {
        rules: { 'env/foreign-reference': 'warning' },
        ruleOptions: { 'env/foreign-reference': [{ ignore_values: [SHARED] }] },
      }),
      [],
    );
    assert.deepStrictEqual(
      lint(steps, {
        rules: { 'env/foreign-reference': 'warning' },
        ruleOptions: { 'env/foreign-reference': [{ min_value_length: 100 }] },
      }),
      [],
    );
  });

  it('lint only: validate does not run it', () => {
    const findings = lintOperation(
      {
        name: 'foreign',
        version: '1.0.0',
        description: 'mock',
        environments: Object.entries(ENVS).map(([name, variables]) => ({
          name,
          variables,
        })),
        variables: ENVS,
        steps: [step(`deploy ${SHARED}`)],
      } as unknown as Operation,
      {
        operationFile: join(tmpdir(), 'foreign.yaml'),
        config: defaultLintConfig(),
        scope: 'validate',
      },
    );
    assert.ok(!findings.some((f) => f.ruleId === 'env/foreign-reference'));
  });
});
