import assert from 'node:assert';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  configFor,
  type LintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../src/lib/lint/config';
import {
  LintEnvironmentError,
  type LintFinding,
  lintOperation,
} from '../../src/lib/lint/engine';
import { LINT_REGISTRY } from '../../src/lib/lint/rules';
import type { Operation } from '../../src/models/operation';

/** A temp tree: `<root>/samaritan.config.yaml` and `<root>/ops/web/op.yaml`. */
function tree(
  config: string,
  extra: Record<string, string> = {},
): { root: string; op: string } {
  const root = mkdtempSync(join(tmpdir(), 'samaritan-overrides-'));
  mkdirSync(join(root, 'ops', 'web'), { recursive: true });
  const op = join(root, 'ops', 'web', 'op.yaml');
  writeFileSync(op, 'name: x\n');
  writeFileSync(join(root, 'samaritan.config.yaml'), config);
  for (const [file, text] of Object.entries(extra)) {
    writeFileSync(join(root, file), text);
  }
  return { root, op };
}

const load = (config: string, extra: Record<string, string> = {}) => {
  const { op } = tree(config, extra);
  return { op, config: loadLintConfig(op, LINT_REGISTRY) };
};

const rejects = (config: string, pattern: RegExp, extra = {}) =>
  assert.throws(
    () => load(config, extra),
    (e: Error) => e instanceof LintConfigError && pattern.test(e.message),
  );

const ENVS = ['dev', 'staging', 'production'];

function operation(steps: unknown[], envs: string[] = ENVS): Operation {
  return {
    name: 'overrides-test',
    version: '1.0.0',
    description: 'mock',
    environments: envs.map((name) => ({ name, variables: {} })),
    variables: Object.fromEntries(envs.map((n) => [n, {}])),
    steps,
  } as unknown as Operation;
}

const step = (command: string, extra: Record<string, unknown> = {}) => ({
  name: 'Step',
  type: 'automatic',
  command,
  ...extra,
});

function lint(
  config: LintConfig,
  op: string,
  steps: unknown[],
  extra: { env?: string; scope?: 'all' | 'validate'; envs?: string[] } = {},
): LintFinding[] {
  return lintOperation(operation(steps, extra.envs), {
    operationFile: op,
    config,
    env: extra.env,
    scope: extra.scope,
  });
}

const only = (findings: LintFinding[], id: string) =>
  findings
    .filter((f) => f.ruleId === id)
    .map((f) => ({ severity: f.severity, environments: f.environments }));

const DELETE_NS = 'kubectl delete namespace web';

describe('lint.overrides: config', () => {
  it('keeps overrides as data; the base rules are not changed by them', () => {
    const { config } = load(`lint:
  rules:
    kubectl/delete-ns: off
  overrides:
    - environments: ['prod*']
      rules:
        kubectl/delete-ns: error
`);
    assert.strictEqual(config.rules['kubectl/delete-ns'], 'off');
    assert.strictEqual(config.overrides.length, 1);
    assert.deepStrictEqual(config.overrides[0].environments, ['prod*']);
  });

  it('rejects unknown keys, tools, selector-less entries and unknown rules', () => {
    rejects(
      'lint:\n  overrides:\n    - environments: [dev]\n      typo: 1\n',
      /additional properties 'typo'/,
    );
    rejects(
      'lint:\n  overrides:\n    - environments: [dev]\n      tools: []\n',
      /additional properties 'tools'/,
    );
    rejects(
      'lint:\n  overrides:\n    - rules: { kubectl/delete-ns: off }\n',
      /must have required property/,
    );
    rejects(
      'lint:\n  overrides:\n    - environments: [dev]\n      rules: { no/such-rule: off }\n',
      /lint\.overrides\.0.*unknown rule 'no\/such-rule'/,
    );
    rejects(
      "lint:\n  overrides:\n    - environments: [dev]\n      rules:\n        step/restricted: [error, { matches: '(' }]\n",
      /lint\.overrides\.0.*not a valid regex/,
    );
    rejects(
      'lint:\n  overrides:\n    - environments: []\n',
      /must NOT have fewer than 1 items/,
    );
  });

  it('merges the ESLint way: severity-only keeps options, options replace', () => {
    const { op, config } = load(`lint:
  rules:
    step/restricted: [error, { command: 'rm -rf' }, { command: 'git push' }]
  overrides:
    - environments: [dev]
      rules:
        step/restricted: warn
    - environments: [production]
      rules:
        step/restricted: [error, { command: 'kubectl delete' }]
`);
    const dev = configFor(config, op, 'dev');
    assert.strictEqual(dev.rules['step/restricted'], 'warning');
    assert.strictEqual(dev.ruleOptions['step/restricted'].length, 2);
    const prod = configFor(config, op, 'production');
    assert.deepStrictEqual(prod.ruleOptions['step/restricted'], [
      { command: 'kubectl delete' },
    ]);
    // staging: no override applies
    assert.strictEqual(configFor(config, op, 'staging'), config);
  });

  it('applies in order: the later override wins', () => {
    const { op, config } = load(`lint:
  overrides:
    - environments: ['*']
      rules: { kubectl/delete-ns: error }
    - environments: [dev]
      rules: { kubectl/delete-ns: off }
`);
    assert.strictEqual(
      configFor(config, op, 'dev').rules['kubectl/delete-ns'],
      'off',
    );
    assert.strictEqual(
      configFor(config, op, 'staging').rules['kubectl/delete-ns'],
      'error',
    );
  });

  it('selects environments by glob, with excluded_environments', () => {
    const { op, config } = load(`lint:
  overrides:
    - environments: ['prod*', staging]
      excluded_environments: [production-dr]
      rules: { kubectl/delete-ns: error }
`);
    const sev = (env?: string) =>
      configFor(config, op, env).rules['kubectl/delete-ns'];
    assert.strictEqual(sev('production'), 'error');
    assert.strictEqual(sev('prod-east'), 'error');
    assert.strictEqual(sev('staging'), 'error');
    assert.strictEqual(sev('production-dr'), undefined);
    assert.strictEqual(sev('dev'), undefined);
    // An operation without environments: environment overrides never apply.
    assert.strictEqual(sev(undefined), undefined);
  });

  it('files globs are relative to the config file, and AND with environments', () => {
    const { op, config } = load(`lint:
  overrides:
    - files: ['ops/web/**']
      rules: { git/no-verify: error }
    - files: ['op.yaml']
      excluded_files: ['ops/web/*']
      rules: { aws/region-required: error }
    - files: ['ops/db/**']
      environments: [production]
      rules: { kubectl/delete-ns: error }
    - files: ['ops/web/**']
      environments: [production]
      rules: { flow/no-rollback-on-mutate: error }
`);
    const prod = configFor(config, op, 'production');
    assert.strictEqual(prod.rules['git/no-verify'], 'error');
    // A glob without `/` matches the file name; excluded_files wins.
    assert.strictEqual(prod.rules['aws/region-required'], undefined);
    assert.strictEqual(prod.rules['kubectl/delete-ns'], undefined);
    assert.strictEqual(prod.rules['flow/no-rollback-on-mutate'], 'error');
    assert.strictEqual(
      configFor(config, op, 'dev').rules['flow/no-rollback-on-mutate'],
      undefined,
    );
    // Without environments a files-only override still applies.
    assert.strictEqual(configFor(config, op).rules['git/no-verify'], 'error');
  });

  it('an override can extend a preset or a file; a file extended by the section brings its overrides first', () => {
    const { op, config } = load(
      `lint:
  extends: [./team.yaml]
  overrides:
    - environments: [production]
      extends: [./prod.yaml]
      rules: { git/no-verify: warn }
`,
      {
        'team.yaml': `lint:
  overrides:
    - environments: [production]
      rules: { git/no-verify: error, aws/region-required: error }
`,
        'prod.yaml': 'lint:\n  rules: { kubectl/delete-ns: error }\n',
      },
    );
    const prod = configFor(config, op, 'production');
    assert.strictEqual(prod.rules['kubectl/delete-ns'], 'error');
    assert.strictEqual(prod.rules['aws/region-required'], 'error');
    // The section's own override applies after the extended file's.
    assert.strictEqual(prod.rules['git/no-verify'], 'warning');
  });

  it('a file an override extends cannot set tools or overrides', () => {
    rejects(
      'lint:\n  overrides:\n    - environments: [dev]\n      extends: [./t.yaml]\n',
      /cannot set tools/,
      { 't.yaml': "lint:\n  tools: [{ binaries: ['web-ctl'] }]\n" },
    );
    rejects(
      'lint:\n  overrides:\n    - environments: [dev]\n      extends: [./o.yaml]\n',
      /cannot have overrides of its own/,
      { 'o.yaml': 'lint:\n  overrides: [{ environments: [x] }]\n' },
    );
  });
});

describe('lint.overrides: findings', () => {
  const PROD_ONLY = `lint:
  rules:
    kubectl/delete-ns: off
  overrides:
    - environments: ['prod*']
      rules:
        kubectl/delete-ns: error
`;

  it('a rule on in one environment only reports there, tagged', () => {
    const { op, config } = load(PROD_ONLY);
    assert.deepStrictEqual(
      only(lint(config, op, [step(DELETE_NS)]), 'kubectl/delete-ns'),
      [{ severity: 'error', environments: ['production'] }],
    );
  });

  it('a different severity per environment gives one line per severity', () => {
    const { op, config } = load(`lint:
  rules:
    kubectl/delete-ns: warn
  overrides:
    - environments: [staging, production]
      rules: { kubectl/delete-ns: error }
`);
    assert.deepStrictEqual(
      only(lint(config, op, [step(DELETE_NS)]), 'kubectl/delete-ns'),
      [
        { severity: 'warning', environments: ['dev'] },
        { severity: 'error', environments: ['staging', 'production'] },
      ],
    );
  });

  it('the same finding in every environment has no tag', () => {
    const { op, config } = load(`lint:
  overrides:
    - environments: [dev]
      rules: { git/no-verify: error }
`);
    // kubectl/delete-ns is on everywhere (default); only git/no-verify splits.
    assert.deepStrictEqual(
      only(lint(config, op, [step(DELETE_NS)]), 'kubectl/delete-ns'),
      [{ severity: 'warning', environments: undefined }],
    );
  });

  it('a step limited by when: is tagged with where it runs', () => {
    const { op, config } = load(`lint:
  overrides:
    - environments: [production]
      rules: { git/no-verify: error }
`);
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS, { when: ['dev', 'staging'] })]),
        'kubectl/delete-ns',
      ),
      [{ severity: 'warning', environments: ['dev', 'staging'] }],
    );
  });

  it('without environment overrides nothing is split or tagged', () => {
    const { op, config } = load(`lint:
  overrides:
    - files: ['**']
      rules: { kubectl/delete-ns: error }
`);
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS, { when: ['dev'] })]),
        'kubectl/delete-ns',
      ),
      [{ severity: 'error', environments: undefined }],
    );
  });

  it('an operation without environments ignores environment overrides', () => {
    const { op, config } = load(PROD_ONLY);
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS)], { envs: [] }),
        'kubectl/delete-ns',
      ),
      [],
    );
  });

  it('env: lints one environment with its config, untagged', () => {
    const { op, config } = load(PROD_ONLY);
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS)], { env: 'production' }),
        'kubectl/delete-ns',
      ),
      [{ severity: 'error', environments: undefined }],
    );
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS)], { env: 'dev' }),
        'kubectl/delete-ns',
      ),
      [],
    );
    // Steps that do not run there are not linted.
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS, { when: ['dev'] })], {
          env: 'production',
        }),
        'kubectl/delete-ns',
      ),
      [],
    );
    assert.throws(
      () => lint(config, op, [step(DELETE_NS)], { env: 'qa' }),
      (e: Error) =>
        e instanceof LintEnvironmentError &&
        /no such environment \(dev, staging, production\)/.test(e.message),
    );
  });

  it('validate scope follows the overrides too', () => {
    const { op, config } = load(PROD_ONLY);
    assert.deepStrictEqual(
      only(
        lint(config, op, [step(DELETE_NS)], { scope: 'validate' }),
        'kubectl/delete-ns',
      ),
      [{ severity: 'error', environments: ['production'] }],
    );
  });

  it('step/restricted entries per environment (the ticket zip case)', () => {
    const { op, config } = load(`lint:
  overrides:
    - environments: [staging, production]
      rules:
        step/restricted:
          - error
          - { command: 'aws ssm send-command', matches: '/tickets/' }
    - environments: [dev]
      rules:
        step/restricted:
          - error
          - { command: 'aws ssm send-command', matches: '/releases/shared/' }
`);
    const shared =
      'aws ssm send-command --parameters package=s3://example-bucket/releases/shared/app.zip';
    assert.deepStrictEqual(
      only(lint(config, op, [step(shared)]), 'step/restricted'),
      [{ severity: 'error', environments: ['dev'] }],
    );
  });
});
