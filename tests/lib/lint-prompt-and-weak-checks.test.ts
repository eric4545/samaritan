import assert from 'node:assert';
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  defaultLintConfig,
  type LintConfig,
  loadLintConfig,
} from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { BUILTIN_PRESETS, LINT_REGISTRY } from '../../src/lib/lint/rules';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';

/**
 * Checks that can pass for the wrong reason or need input the run does not
 * record: a command that holds a terminal prompt, `${NAME}` for a variable
 * the shell sets, a one-word `contains`, and a change checked only by a
 * bare `confirm`.
 */

function lint(
  steps: unknown[],
  config: Partial<LintConfig> = {},
  variables: Record<string, string> = {},
) {
  const operation = {
    name: 'checks',
    version: '1.0.0',
    description: 'x',
    environments: [{ name: 'staging', description: 's', variables }],
    variables: { staging: variables },
    steps,
  } as unknown as Operation;
  return lintOperation(operation, {
    operationFile: join(tmpdir(), 'checks.yaml'),
    config: { ...defaultLintConfig(), ...config },
  });
}

const s = (name: string, command: string, more = {}) => ({
  name,
  type: 'manual',
  command,
  ...more,
});
const of = (rule: string, findings: { ruleId: string; message: string }[]) =>
  findings.filter((f) => f.ruleId === rule).map((f) => f.message);

/** Lint a file next to a samaritan.config.yaml, as `samaritan lint` does. */
async function lintFiles(configYaml: string, opYaml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'samaritan-checks-'));
  writeFileSync(join(dir, 'samaritan.config.yaml'), configYaml);
  const op = join(dir, 'op.yaml');
  writeFileSync(op, opYaml);
  const config = loadLintConfig(op, LINT_REGISTRY);
  return lintOperation(await parseOperation(op), { operationFile: op, config });
}

const OP = `name: checks
version: 1.0.0
description: x
environments:
  - name: staging
    description: s
steps:
`;

describe('shell/interactive-prompt', () => {
  const rule = 'shell/interactive-prompt';

  it('is on by default and reports read -p, read -s and a combined -rp', () => {
    for (const command of [
      'read -p "Continue? [y/n] " answer',
      'read -s DB_PASSWORD',
      'read -rp "Continue? " answer',
      'kubectl get pods && read -p "Looks right? " ok',
    ]) {
      const hits = of(rule, lint([s('Gate', command)]));
      assert.strictEqual(hits.length, 1, command);
      assert.match(hits[0], /`read` waits for an answer typed on the terminal/);
    }
  });

  it('looks inside bash -c', () => {
    const hits = of(
      rule,
      lint([s('Gate', `bash -c 'read -p "Continue? [y/n] " ans'`)]),
    );
    assert.strictEqual(hits.length, 1);
  });

  it('passes a read whose stdin is a pipe, a file or a here-string', () => {
    for (const command of [
      'while read -r line; do echo "$line"; done < hosts.txt',
      'read -r first',
      'echo yes | read -p "Continue? " ans',
      'read -p "Continue? " ans < answers.txt',
      'read -s PW <<< "$PW_FROM_VAULT"',
      'echo "read -p is a prompt"',
    ]) {
      assert.deepStrictEqual(of(rule, lint([s('A', command)])), [], command);
    }
  });

  it('a team adds its own prompting tools with `prompts` in lint.tools', async () => {
    const config = `lint:
  tools:
    - binaries: [web-deploy.sh]
      prompts: [{ without_option: --yes }]
`;
    const findings = await lintFiles(
      config,
      `${OP}  - name: Deploy
    type: manual
    command: ./web-deploy.sh --env staging
  - name: Deploy unattended
    type: manual
    command: ./web-deploy.sh --env staging --yes
`,
    );
    const hits = of(rule, findings);
    assert.strictEqual(hits.length, 1);
    assert.match(hits[0], /step "Deploy"/);
  });
});

describe('vars/shell-assigned', () => {
  const rule = 'vars/shell-assigned';

  it('reports ${NAME} declared under variables when an earlier command sets NAME', () => {
    const findings = lint(
      [
        s('Create snapshot', 'SNAP_ID=$(./snapshot.sh create web-server)'),
        s('Wait', './snapshot.sh wait ${SNAP_ID}'),
      ],
      {},
      { SNAP_ID: '<set by the run>' },
    );
    const hits = of(rule, findings);
    assert.strictEqual(hits.length, 1);
    assert.match(hits[0], /step "Wait"/);
    assert.match(hits[0], /its declared value/);
    assert.match(hits[0], /`SNAP_ID=…` in step "Create snapshot"/);
    assert.match(hits[0], /Write `\$SNAP_ID`/);
  });

  it('reports an undeclared one instead of vars/undefined', () => {
    const findings = lint([
      s('Create', 'export SNAP_ID=$(./snapshot.sh create web-server)'),
      s('Wait', './snapshot.sh wait ${SNAP_ID}'),
    ]);
    assert.strictEqual(of(rule, findings).length, 1);
    assert.match(of(rule, findings)[0], /asks for at the start/);
    assert.deepStrictEqual(of('vars/undefined', findings), []);
  });

  it('reports a reference in the same step and in a rollback entry', () => {
    const findings = lint([
      s('Create', 'TMP_DIR=$(mktemp -d) && ls ${TMP_DIR}', {
        rollback: [{ name: 'Clean', command: 'rm -r ${TMP_DIR}' }],
      }),
    ]);
    const hits = of(rule, findings);
    assert.strictEqual(hits.length, 2);
    assert.match(hits[0], /in this step/);
  });

  it('passes $NAME, a prefix assignment, and NAME=${NAME}', () => {
    const vars = { REGION: 'us-east-1', SNAP_ID: 'x' };
    for (const steps of [
      [s('A', 'SNAP_ID=$(./snapshot.sh)'), s('B', 'echo "$SNAP_ID"')],
      [s('A', 'REGION=eu-west-1 ./sync.sh'), s('B', 'echo ${REGION}')],
      [s('A', 'export REGION=${REGION}'), s('B', 'echo ${REGION}')],
      [s('A', 'echo ${REGION}')],
    ]) {
      assert.deepStrictEqual(of(rule, lint(steps, {}, vars)), []);
    }
  });
});

describe('expect/common-word', () => {
  const rule = 'expect/common-word';
  const on: Partial<LintConfig> = {
    rules: { ...defaultLintConfig().rules, [rule]: 'warning' },
  };

  it('is opt-in: off by default, a warning under samaritan:strict and samaritan:all', () => {
    const steps = [
      s('A', './status.sh web', { expect: { contains: 'ready' } }),
    ];
    assert.deepStrictEqual(of(rule, lint(steps)), []);
    assert.strictEqual(BUILTIN_PRESETS['samaritan:all'][rule], 'warning');
    assert.strictEqual(BUILTIN_PRESETS['samaritan:strict'][rule], 'warning');
  });

  it('reports one common word in contains, any_line_contains and the scalar form', () => {
    for (const expect of [
      { contains: 'active' },
      { any_line_contains: 'Ready' },
      'ok',
      [{ contains: 'web-server' }, { contains: 'running' }],
    ]) {
      const hits = of(rule, lint([s('A', './status.sh web', { expect })], on));
      assert.strictEqual(hits.length, 1, JSON.stringify(expect));
      assert.match(hits[0], /is a common word/);
    }
  });

  it('passes a distinctive token, a phrase, equals and matches', () => {
    for (const expect of [
      { contains: 'web-server-7f9c' },
      { contains: 'status: active' },
      { equals: 'active' },
      { matches: '^active$' },
      { not_contains: 'error' },
    ]) {
      assert.deepStrictEqual(
        of(rule, lint([s('A', './status.sh web', { expect })], on)),
        [],
        JSON.stringify(expect),
      );
    }
  });

  it('leaves a word the command also prints to expect/token-from-command', () => {
    const findings = lint(
      [s('A', 'systemctl is-active web', { expect: { contains: 'active' } })],
      on,
    );
    assert.deepStrictEqual(of(rule, findings), []);
    assert.strictEqual(of('expect/token-from-command', findings).length, 1);
  });

  it('takes words and allow options', async () => {
    const findings = await lintFiles(
      `lint:
  rules:
    expect/common-word: [warn, { words: [Healthy], allow: [ok] }]
`,
      `${OP}  - name: A
    type: manual
    command: ./status.sh web
    expect: { contains: healthy }
  - name: B
    type: manual
    command: ./status.sh api
    expect: { contains: ok }
`,
    );
    const hits = of(rule, findings);
    assert.strictEqual(hits.length, 1);
    assert.match(hits[0], /step "A"/);
  });
});

describe('flow/mutate-without-verify { confirm: with-result }', () => {
  const rule = 'flow/mutate-without-verify';
  const withResult: Partial<LintConfig> = {
    ruleOptions: { [rule]: [{ confirm: 'with-result' }] },
  };
  const apply = (more = {}) => s('Apply', 'kubectl apply -f web.yaml', more);

  it('by default a bare confirm counts as the check', () => {
    assert.deepStrictEqual(
      of(rule, lint([apply({ confirm: 'Did the apply succeed?' })])),
      [],
    );
  });

  it('with-result reports a change checked only by a bare confirm', () => {
    for (const steps of [
      [apply({ confirm: 'Did the apply succeed?' })],
      [apply({ confirm: { prompt: 'Did it apply?', result: 'optional' } })],
      [apply(), { name: 'Look', type: 'manual', confirm: 'Pods ready?' }],
    ]) {
      const hits = of(rule, lint(steps, withResult));
      assert.strictEqual(hits.length, 1);
      assert.match(
        hits[0],
        /only check .* is a `confirm` that records no result/,
      );
    }
  });

  it('with-result passes result: required, an expect or required evidence', () => {
    for (const more of [
      { confirm: { prompt: 'Rollout status?', result: 'required' } },
      { expect: { contains: 'deployment.apps/web configured' } },
      { evidence: { required: true } },
    ]) {
      assert.deepStrictEqual(
        of(rule, lint([apply(more)], withResult)),
        [],
        JSON.stringify(more),
      );
    }
  });

  it('a step with no check at all keeps the original message', () => {
    const hits = of(rule, lint([apply()], withResult));
    assert.strictEqual(hits.length, 1);
    assert.match(hits[0], /neither this step nor the next checks the result/);
  });

  it('rejects an unknown option value', async () => {
    await assert.rejects(
      lintFiles(
        `lint:
  rules:
    flow/mutate-without-verify: [warn, { confirm: never }]
`,
        `${OP}  - name: A
    type: manual
    command: echo ok
`,
      ),
    );
  });
});

describe('examples/lint/weak-checks', () => {
  const dir = join(process.cwd(), 'examples/lint/weak-checks');
  const source = readFileSync(join(dir, 'snapshot-web-volume.yaml'), 'utf8');

  /** Lint the example (edited) under its own config. */
  async function lintExample(yaml: string) {
    const tmp = mkdtempSync(join(tmpdir(), 'samaritan-weak-'));
    copyFileSync(
      join(dir, 'samaritan.config.yaml'),
      join(tmp, 'samaritan.config.yaml'),
    );
    const op = join(tmp, 'op.yaml');
    writeFileSync(op, yaml);
    const config = loadLintConfig(op, LINT_REGISTRY);
    return lintOperation(await parseOperation(op), {
      operationFile: op,
      config,
    });
  }

  it('passes as shipped', async () => {
    assert.deepStrictEqual(
      (await lintExample(source)).map((f) => f.ruleId),
      [],
    );
  });

  // The one-line change each comment in the example describes.
  const breaks: [string, string, string][] = [
    ['vars/shell-assigned', 'wait "$SNAP_ID"', 'wait ${SNAP_ID}'],
    ['shell/interactive-prompt', '--env staging --yes', '--env staging'],
    ['expect/common-word', '"web-server: Healthy"', 'Healthy'],
    [
      'flow/mutate-without-verify',
      'after the restart?"\n      result: required',
      'after the restart?"',
    ],
  ];
  for (const [rule, from, to] of breaks) {
    it(`${rule} fires once the comment's change is made`, async () => {
      assert.ok(source.includes(from), from);
      const ids = (await lintExample(source.replace(from, to))).map(
        (f) => f.ruleId,
      );
      assert.deepStrictEqual(ids, [rule]);
    });
  }
});
