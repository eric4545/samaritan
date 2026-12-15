import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { envTag, formatText } from '../../src/cli/commands/lint';
import {
  defaultLintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../src/lib/lint/config';
import { type LintFinding, lintOperation } from '../../src/lib/lint/engine';
import { LINT_REGISTRY } from '../../src/lib/lint/rules';
import type { Operation } from '../../src/models/operation';

const ENVS = {
  dev: {
    PACKAGE_URL: 's3://example-bucket/tickets/${TICKET}/app.zip',
    TAG: 'latest',
  },
  staging: {
    PACKAGE_URL: 's3://example-bucket/releases/shared/app.zip',
    TAG: '1.4.0',
  },
  production: {
    PACKAGE_URL: 's3://example-bucket/releases/shared/app.zip',
    TAG: '1.4.0',
  },
};

function operation(steps: unknown[]): Operation {
  return {
    name: 'matches-test',
    version: '1.0.0',
    description: 'mock',
    environments: Object.entries(ENVS).map(([name, variables]) => ({
      name,
      variables,
    })),
    variables: ENVS,
    steps,
  } as unknown as Operation;
}

const deploy = (command: string, extra: Record<string, unknown> = {}) => ({
  name: 'Deploy',
  type: 'automatic',
  command,
  ...extra,
});

function restricted(steps: unknown[], ...entries: object[]): LintFinding[] {
  return lintOperation(operation(steps), {
    operationFile: 'tests/fixtures/none.yaml',
    config: {
      ...defaultLintConfig(),
      rules: { 'step/restricted': 'error' },
      ruleOptions: { 'step/restricted': entries },
    },
  }).filter((f) => f.ruleId === 'step/restricted');
}

const TICKET_ZIP = {
  command: 'aws ssm send-command',
  matches: 's3://[^ ]*/tickets/',
  message: 'deploy the shared release zip',
};

describe('step/restricted matches:', () => {
  it('tests each environment on its own resolved command, and names it', () => {
    const findings = restricted(
      [deploy('aws ssm send-command --parameters url=${PACKAGE_URL}')],
      TICKET_ZIP,
    );
    assert.strictEqual(findings.length, 1);
    assert.deepStrictEqual(findings[0].environments, ['dev']);
    assert.match(findings[0].message, /deploy the shared release zip/);
  });

  it('a match in several environments is one finding naming them all', () => {
    const findings = restricted(
      [deploy('aws ssm send-command --parameters url=${PACKAGE_URL}')],
      { command: 'aws ssm send-command', matches: 'releases/shared' },
    );
    assert.strictEqual(findings.length, 1);
    assert.deepStrictEqual(findings[0].environments, ['staging', 'production']);
  });

  it('a match in every environment carries no tag', () => {
    const findings = restricted(
      [
        deploy(
          'aws ssm send-command --parameters url=s3://example-bucket/tickets/1/app.zip',
        ),
      ],
      TICKET_ZIP,
    );
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].environments, undefined);
  });

  it('only the environments the step runs in', () => {
    const findings = restricted(
      [
        deploy('aws ssm send-command --parameters url=${PACKAGE_URL}', {
          when: ['staging', 'production'],
        }),
      ],
      TICKET_ZIP,
    );
    assert.deepStrictEqual(findings, []);
  });

  it('a variant is checked with its own command', () => {
    const findings = restricted(
      [
        deploy('aws ssm send-command --parameters url=${PACKAGE_URL}', {
          variants: {
            dev: {
              command:
                'aws ssm send-command --parameters url=s3://example-bucket/releases/shared/app.zip',
            },
          },
        }),
      ],
      TICKET_ZIP,
    );
    // dev runs the variant (shared path): the base command is not dev's.
    assert.deepStrictEqual(findings, []);
  });

  it('options and a regex anchor see the joined words', () => {
    const findings = restricted(
      [deploy('docker pull "example.com/web-server:${TAG}"')],
      { command: 'docker pull', matches: ':latest$' },
    );
    assert.deepStrictEqual(findings[0]?.environments, ['dev']);
    const withOption = restricted(
      [deploy('kubectl set image deploy/web --image=example.com/web:${TAG}')],
      { matches: '--image example\\.com/web:latest' },
    );
    assert.deepStrictEqual(withOption[0]?.environments, ['dev']);
  });

  it('combines with class: every given selector must hold', () => {
    const steps = [deploy('kubectl delete pod web-${TAG}')];
    assert.strictEqual(
      restricted(steps, { class: 'deletes-data', matches: 'latest' }).length,
      0,
    );
    assert.deepStrictEqual(
      restricted(steps, { class: 'mutating', matches: 'latest' })[0]
        ?.environments,
      ['dev'],
    );
  });

  it('entries without matches still read the command as written', () => {
    const findings = restricted(
      [deploy('aws ssm send-command --parameters url=${PACKAGE_URL}')],
      { command: 'aws ssm send-command' },
    );
    assert.strictEqual(findings.length, 1);
    assert.strictEqual(findings[0].environments, undefined);
  });

  it('a regex that does not compile is a config error', () => {
    const root = mkdtempSync(join(tmpdir(), 'samaritan-matches-'));
    const op = join(root, 'op.yaml');
    writeFileSync(op, 'name: x\n');
    writeFileSync(
      join(root, 'samaritan.config.yaml'),
      "lint:\n  rules:\n    step/restricted: [error, { matches: 'tickets/(' }]\n",
    );
    assert.throws(
      () => loadLintConfig(op, LINT_REGISTRY),
      (e: Error) =>
        e instanceof LintConfigError && /not a valid regex/.test(e.message),
    );
  });

  it('text output puts the environments before the message', () => {
    const finding: LintFinding = {
      ruleId: 'step/restricted',
      severity: 'error',
      tier: 2,
      message: 'msg',
      location: { file: 'op.yaml', line: 3, column: 5 },
      environments: ['production', 'staging'],
    };
    assert.strictEqual(envTag(finding), '[production, staging] ');
    assert.strictEqual(envTag({}), '');
    const text = formatText([
      {
        file: 'op.yaml',
        findings: [finding],
        errorCount: 1,
        warningCount: 0,
      },
    ]);
    assert.match(text, /step\/restricted {2}\[production, staging\] msg/);
  });
});
