import assert from 'node:assert';
import { describe, it } from 'node:test';
import { buildStepInfos } from '../../src/lib/lint/engine';
import { BUILTIN_TOOLS } from '../../src/lib/lint/tools/registry';
import type { Operation } from '../../src/models/operation';

/** An operation with dev / production, the way the parser returns it. */
function operation(steps: unknown[], extra: Record<string, unknown> = {}) {
  const dev = {
    PACKAGE_URL: 's3://example-bucket/tickets/${TICKET}/app.zip',
    REGION: 'us-east-1',
  };
  const production = {
    PACKAGE_URL: 's3://example-bucket/releases/shared/app.zip',
    REGION: 'us-east-1',
  };
  return {
    name: 'resolve-test',
    version: '1.0.0',
    description: 'mock',
    environments: [
      { name: 'dev', variables: dev },
      { name: 'production', variables: production },
    ],
    variables: { dev, production },
    common_variables: { APP: 'web-server' },
    steps,
    ...extra,
  } as unknown as Operation;
}

const infoNamed = (op: Operation, name: string) => {
  const info = buildStepInfos(op, BUILTIN_TOOLS).all.find(
    (i) => i.stepName === name,
  );
  assert.ok(info, `no step info named ${name}`);
  return info;
};

const resolvedTexts = (op: Operation, name: string) =>
  Object.fromEntries(
    infoNamed(op, name)
      .resolved()
      .map((r) => [r.env ?? '-', r.text]),
  );

describe('lint: per-environment command resolution', () => {
  it('fills each environment its own values, common variables included', () => {
    const op = operation([
      {
        name: 'Deploy',
        type: 'automatic',
        command: 'deploy --app ${APP} --url ${PACKAGE_URL}',
      },
    ]);
    assert.deepStrictEqual(resolvedTexts(op, 'Deploy'), {
      dev: 'deploy --app web-server --url s3://example-bucket/tickets/${TICKET}/app.zip',
      production:
        'deploy --app web-server --url s3://example-bucket/releases/shared/app.zip',
    });
  });

  it('parses the resolved text: the URL is one operand', () => {
    const op = operation([
      { name: 'Deploy', type: 'automatic', command: 'deploy ${PACKAGE_URL}' },
    ]);
    const prod = infoNamed(op, 'Deploy')
      .resolved()
      .find((r) => r.env === 'production');
    assert.deepStrictEqual(prod?.commands[0].operands, [
      's3://example-bucket/releases/shared/app.zip',
    ]);
  });

  it('keeps the raw text and commands as written', () => {
    const op = operation([
      { name: 'Deploy', type: 'automatic', command: 'deploy ${PACKAGE_URL}' },
    ]);
    const info = infoNamed(op, 'Deploy');
    assert.strictEqual(info.text, 'deploy ${PACKAGE_URL}');
    assert.deepStrictEqual(info.commands[0].operands, ['${PACKAGE_URL}']);
  });

  it('step variables win over environment ones, through the ancestor chain', () => {
    const op = operation([
      {
        name: 'Parent',
        type: 'automatic',
        variables: { TARGET: 'web-a' },
        sub_steps: [
          {
            name: 'Child',
            type: 'automatic',
            variables: { REGION: 'eu-west-1' },
            command: 'deploy ${TARGET} ${REGION}',
          },
        ],
      },
    ]);
    assert.deepStrictEqual(resolvedTexts(op, 'Child'), {
      dev: 'deploy web-a eu-west-1',
      production: 'deploy web-a eu-west-1',
    });
  });

  it('a step-level rollback sees its owner step variables', () => {
    const op = operation([
      {
        name: 'Deploy',
        type: 'automatic',
        variables: { TARGET: 'web-a' },
        command: 'deploy ${TARGET}',
        rollback: [{ name: 'Undo', command: 'undeploy ${TARGET}' }],
      },
    ]);
    assert.deepStrictEqual(resolvedTexts(op, 'Undo'), {
      dev: 'undeploy web-a',
      production: 'undeploy web-a',
    });
  });

  it('only the environments a step runs in: when: and variants', () => {
    const op = operation([
      {
        name: 'Dev only',
        type: 'automatic',
        when: ['dev'],
        command: 'deploy ${PACKAGE_URL}',
      },
      {
        name: 'Varied',
        type: 'automatic',
        command: 'deploy ${PACKAGE_URL}',
        variants: { production: { command: 'deploy --prod ${PACKAGE_URL}' } },
      },
    ]);
    assert.deepStrictEqual(Object.keys(resolvedTexts(op, 'Dev only')), ['dev']);
    // The base command does not run where the variant replaces it.
    assert.deepStrictEqual(Object.keys(resolvedTexts(op, 'Varied')), ['dev']);
    assert.deepStrictEqual(resolvedTexts(op, 'Varied [variants.production]'), {
      production: 'deploy --prod s3://example-bucket/releases/shared/app.zip',
    });
  });

  it('run-time values stay literal', () => {
    const op = operation([
      {
        name: 'Stamp',
        type: 'automatic',
        command: 'echo ${DATE} ${UNDECLARED}',
      },
    ]);
    assert.strictEqual(
      resolvedTexts(op, 'Stamp').dev,
      'echo ${DATE} ${UNDECLARED}',
    );
  });

  it('no environments: one entry, common variables only', () => {
    const op = operation(
      [{ name: 'Deploy', type: 'automatic', command: 'deploy ${APP}' }],
      { environments: undefined, variables: {} },
    );
    assert.deepStrictEqual(infoNamed(op, 'Deploy').resolved(), [
      {
        text: 'deploy web-server',
        commands: infoNamed(op, 'Deploy').resolved()[0].commands,
      },
    ]);
    assert.strictEqual(
      infoNamed(op, 'Deploy').resolved()[0].commands[0].operands[0],
      'web-server',
    );
  });

  it('a step without a command resolves to nothing', () => {
    const op = operation([
      { name: 'Look', type: 'manual', instruction: 'Check the dashboard' },
    ]);
    assert.deepStrictEqual(infoNamed(op, 'Look').resolved(), []);
  });
});
