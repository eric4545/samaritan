import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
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
 * Rules from review feedback on operation manuals: secret files printed,
 * reads nobody checks, copy-paste repeats, an expect waiting for another
 * change's status, and options a command does not take.
 */

const ALL: LintConfig = {
  ...defaultLintConfig(),
  rules: { ...BUILTIN_PRESETS['samaritan:all'] },
};

function lint(
  steps: unknown[],
  config: Partial<LintConfig> = {},
  extra: Record<string, unknown> = {},
) {
  const operation = {
    name: 'review',
    version: '1.0.0',
    description: 'x',
    environments: [
      { name: 'staging', description: 's' },
      { name: 'production', description: 'p' },
    ],
    ...extra,
    steps,
  } as unknown as Operation;
  return lintOperation(operation, {
    operationFile: join(tmpdir(), 'review.yaml'),
    config: { ...ALL, ...config },
  });
}

const s = (
  name: string,
  command?: string,
  more: Record<string, unknown> = {},
) => ({
  name,
  type: 'manual',
  ...(command === undefined ? {} : { command }),
  ...more,
});
const of = (rule: string, findings: { ruleId: string; message: string }[]) =>
  findings.filter((f) => f.ruleId === rule).map((f) => f.message);
const fires = (rule: string, steps: unknown[], config = {}, extra = {}) =>
  assert.ok(of(rule, lint(steps, config, extra)).length > 0, `${rule} silent`);
const silent = (rule: string, steps: unknown[], config = {}, extra = {}) =>
  assert.deepStrictEqual(of(rule, lint(steps, config, extra)), [], rule);

/** Lint a file next to a samaritan.config.yaml, as `samaritan lint` does. */
async function lintFiles(configYaml: string, opYaml: string) {
  const dir = mkdtempSync(join(tmpdir(), 'samaritan-review-'));
  writeFileSync(join(dir, 'samaritan.config.yaml'), configYaml);
  const op = join(dir, 'op.yaml');
  writeFileSync(op, opYaml);
  const config = loadLintConfig(op, LINT_REGISTRY);
  return lintOperation(await parseOperation(op), { operationFile: op, config });
}

const OP_HEADER = `name: review
version: 1.0.0
description: x
environments:
  - name: staging
    description: s
steps:
`;

describe('shell/secret-printed: files whose path looks secret', () => {
  const rule = 'shell/secret-printed';

  it('cat of a credentials file fires; of a config file it does not', () => {
    const [message] = of(rule, lint([s('A', 'cat /etc/app/credentials.env')]));
    assert.match(message, /prints `\/etc\/app\/credentials\.env`/);
    assert.match(message, /matches secret path `\*credentials\*`/);
    silent(rule, [s('A', 'cat /etc/app/config.yaml')]);
  });

  it('every program that prints a file; stdin redirect too', () => {
    for (const command of [
      'head -n 5 /srv/web/.env',
      'tail /home/app/.ssh/id_ed25519',
      'less tls/web.key',
      'base64 keystore.jks',
      'cat < .pgpass',
      'grep PASSWORD /etc/app/secrets.yaml',
    ]) {
      fires(rule, [s('A', command)]);
    }
  });

  it('reads that do not print it, and public certificates, stay silent', () => {
    for (const command of [
      'sha256sum /etc/app/credentials.env',
      'ls -l /home/app/.ssh/id_rsa',
      'grep -q PASSWORD /etc/app/secrets.yaml',
      'grep -c PASSWORD /etc/app/secrets.yaml',
      'cat /etc/app/credentials.env | sha256sum',
      'cat /etc/app/credentials.env > /tmp/copy',
      'TOKEN=$(cat /etc/app/credentials.env)',
      'cat /etc/ssl/certs/ca.pem',
      // The pattern operand of grep is not a file.
      'grep secret /var/log/app.log',
    ]) {
      silent(rule, [s('A', command)]);
    }
  });

  it('team paths add to the defaults; ignore_paths and default_paths narrow', () => {
    const team = (options: Record<string, unknown>) => ({
      ruleOptions: { [rule]: [options] },
    });
    fires(rule, [s('A', 'cat /srv/db.vault')], team({ paths: ['*.vault'] }));
    fires(
      rule,
      [s('A', 'cat /etc/app/credentials.env')],
      team({ paths: ['*.vault'] }),
    );
    silent(
      rule,
      [s('A', 'cat /etc/app/credentials.env')],
      team({ ignore_paths: ['/etc/app/*'] }),
    );
    silent(
      rule,
      [s('A', 'cat /etc/app/credentials.env')],
      team({ default_paths: false, paths: ['*.vault'] }),
    );
    fires(
      rule,
      [s('A', 'cat /srv/team/db/app.conf')],
      team({ paths: ['/srv/team/**/*.conf'] }),
    );
  });

  it('the secret-value reads still fire as before', () => {
    fires(rule, [s('A', 'aws secretsmanager get-secret-value --secret-id x')]);
  });
});

describe('flow/read-without-verify', () => {
  const rule = 'flow/read-without-verify';

  it('a read step without expect fires; any check silences it', () => {
    fires(rule, [s('A', 'kubectl get pods -n web')]);
    for (const more of [
      { expect: { contains: 'Running' } },
      { confirm: 'Every pod is Running' },
      { evidence: { required: true } },
      { capture: { PODS: { line: 'last' } } },
    ]) {
      silent(rule, [s('A', 'kubectl get pods -n web', more)]);
    }
  });

  it('a mutating step without any check is reported once, by mutate-without-verify', () => {
    const findings = lint([s('A', 'kubectl scale deploy/web --replicas=3')]);
    assert.deepStrictEqual(of(rule, findings), []);
    assert.strictEqual(
      of('flow/mutate-without-verify', findings).length,
      1,
      'one report',
    );
  });

  it('approval steps, output to a file and unknown programs are not reads to check', () => {
    silent(rule, [s('A', 'kubectl get pods', { type: 'approval' })]);
    silent(rule, [s('A', 'kubectl get pods -o yaml > /tmp/pods.yaml')]);
    silent(rule, [s('A', './check-health.sh')]);
  });

  it('a suppression comment silences it', async () => {
    const findings = await lintFiles(
      'lint:\n  extends: [samaritan:all]\n',
      `${OP_HEADER}  - name: Look at the nodes
    type: manual
    # samaritan-lint-disable-next-line flow/read-without-verify
    command: kubectl get nodes
`,
    );
    assert.deepStrictEqual(of(rule, findings), []);
  });

  it('is opt-in: off by default, a warning under samaritan:strict', () => {
    assert.deepStrictEqual(
      of(rule, lint([s('A', 'kubectl get pods')], { rules: {} })),
      [],
    );
    assert.strictEqual(BUILTIN_PRESETS['samaritan:strict'][rule], 'warning');
  });
});

describe('flow/duplicate-command', () => {
  const rule = 'flow/duplicate-command';

  it('two steps with the identical command fire, naming the earlier step', () => {
    const [message] = of(
      rule,
      lint([
        s('Pods', 'kubectl get pods -n web'),
        s('Pods again', 'kubectl get pods -n web'),
      ]),
    );
    assert.match(
      message,
      /step "Pods again": `kubectl get` repeats step "Pods"/,
    );
  });

  it('allowlisted with the allow option: silent', () => {
    silent(
      rule,
      [
        s('Who am I', 'aws sts get-caller-identity --no-cli-pager'),
        s('Who am I again', 'aws sts get-caller-identity --no-cli-pager'),
      ],
      { ruleOptions: { [rule]: [{ allow: ['aws sts get-caller-identity'] }] } },
    );
  });

  it('same program, other operands: silent', () => {
    silent(rule, [
      s('A', 'kubectl get pods -n web'),
      s('B', 'kubectl get pods -n api'),
    ]);
  });

  it('option order does not make two commands different', () => {
    fires(rule, [
      s('A', 'kubectl get pods -n web -o wide'),
      s('B', 'kubectl get pods -o wide -n web'),
    ]);
  });

  it('a change, a manual step or another check in between: silent', () => {
    silent(rule, [
      s('A', 'kubectl get pods -n web'),
      s('Scale', 'kubectl scale deploy/web --replicas=3 -n web'),
      s('B', 'kubectl get pods -n web'),
    ]);
    silent(rule, [
      s('A', 'kubectl get pods -n web'),
      s('Wait', undefined, { instruction: 'Wait for the alarm to clear.' }),
      s('B', 'kubectl get pods -n web'),
    ]);
    silent(rule, [
      s('A', 'kubectl get pods -n web'),
      s('Pause', 'sleep 60'),
      s('B', 'kubectl get pods -n web'),
    ]);
    silent(rule, [
      s('Progress', 'aws cloudformation describe-stacks --stack-name web'),
      s('Done', 'aws cloudformation describe-stacks --stack-name web', {
        expect: { contains: 'UPDATE_COMPLETE' },
      }),
    ]);
  });

  it('a change earlier in the same step resets, a section header does not', () => {
    silent(rule, [
      s('A', 'kubectl get pods -n web'),
      s(
        'B',
        'kubectl rollout restart deploy/web -n web\nkubectl get pods -n web',
      ),
    ]);
    fires(rule, [
      s('A', 'kubectl get pods -n web'),
      s('Section', undefined, {
        sub_steps: [s('B', 'kubectl get pods -n web')],
      }),
    ]);
  });

  it('a change repeated with only reads between fires', () => {
    fires(rule, [
      s('Apply', 'kubectl apply -f web.yaml', {
        expect: { contains: 'configured' },
      }),
      s('Look', 'kubectl get deploy web'),
      s('Apply again', 'kubectl apply -f web.yaml', {
        expect: { contains: 'configured' },
      }),
    ]);
  });

  it('each step’s own variables are put in (foreach items differ)', () => {
    silent(rule, [
      s('A', 'kubectl get deploy ${APP}', { variables: { APP: 'web' } }),
      s('B', 'kubectl get deploy ${APP}', { variables: { APP: 'api' } }),
    ]);
    fires(rule, [
      s('A', 'kubectl get deploy ${APP}', { variables: { APP: 'web' } }),
      s('B', 'kubectl get deploy web'),
    ]);
  });

  it('steps for different environments never run together; rollback lists are their own', () => {
    silent(rule, [
      s('A', 'kubectl get pods', { when: ['staging'] }),
      s('B', 'kubectl get pods', { when: ['production'] }),
    ]);
    silent(rule, [
      s('A', 'kubectl get pods', {
        rollback: [{ command: 'kubectl get pods' }],
      }),
    ]);
  });

  it('is on by default', () => {
    fires(rule, [s('A', 'kubectl get pods'), s('B', 'kubectl get pods')], {
      rules: {},
    });
  });
});

describe('expect/verb-token', () => {
  const rule = 'expect/verb-token';
  const cfn = (verb: string) =>
    `aws cloudformation ${verb} --stack-name web --no-cli-pager`;

  it('create-stack expecting UPDATE_COMPLETE fires', () => {
    const [message] = of(
      rule,
      lint([
        s('A', cfn('create-stack'), {
          expect: { contains: 'UPDATE_COMPLETE' },
        }),
      ]),
    );
    assert.match(message, /looks for `UPDATE_COMPLETE`/);
    assert.match(message, /ends in `CREATE_COMPLETE`/);
  });

  it('delete-stack expecting CREATE_COMPLETE fires', () => {
    fires(rule, [
      s('A', cfn('delete-stack'), { expect: { contains: 'CREATE_COMPLETE' } }),
    ]);
  });

  it('matching family and token: silent', () => {
    silent(rule, [
      s('A', cfn('update-stack'), { expect: { contains: 'UPDATE_COMPLETE' } }),
    ]);
    silent(rule, [s('A', cfn('deploy'), { expect: 'CREATE_COMPLETE' })]);
  });

  it('a command in no known family: silent', () => {
    silent(rule, [
      s('A', 'kubectl get pods', { expect: { contains: 'CREATE_COMPLETE' } }),
    ]);
  });

  it('a later read of the same stack checks against the last change', () => {
    fires(rule, [
      s('Update', cfn('update-stack')),
      s('Wait', cfn('describe-stacks'), {
        expect: { contains: 'CREATE_COMPLETE' },
      }),
    ]);
    silent(rule, [
      s('Update', cfn('update-stack')),
      s('Other stack', 'aws cloudformation describe-stacks --stack-name api', {
        expect: { contains: 'CREATE_COMPLETE' },
      }),
    ]);
    silent(rule, [
      s('Update', cfn('update-stack')),
      s('Not created again', cfn('describe-stacks'), {
        expect: { not_contains: 'CREATE_COMPLETE' },
      }),
    ]);
  });

  it('a check that is not for the same tool is not compared', () => {
    silent(rule, [
      s('Stop', 'aws rds stop-db-instance --db-instance-identifier web-db'),
      s('Health', 'curl -fsS https://web.example.com/health', {
        expect: { contains: 'available' },
      }),
    ]);
    fires(rule, [
      s('Stop', 'aws rds stop-db-instance --db-instance-identifier web-db'),
      s(
        'Look',
        'aws rds describe-db-instances --db-instance-identifier web-db',
        { expect: { contains: '"DBInstanceStatus": "available"' } },
      ),
    ]);
  });

  it('a team family from lint.tools outcomes', async () => {
    const findings = await lintFiles(
      `lint:
  tools:
    - binaries: [web-ctl]
      mutating: ['deploy|undeploy']
      outcomes:
        - { family: web-app, verb: deploy, tokens: [DEPLOYED] }
        - { family: web-app, verb: undeploy, tokens: [REMOVED] }
`,
      `${OP_HEADER}  - name: Remove the app
    type: manual
    command: web-ctl undeploy --app web-server
    expect:
      contains: DEPLOYED
`,
    );
    assert.match(of(rule, findings)[0] ?? '', /ends in `REMOVED`/);
  });
});

describe('cmd/unknown-option', () => {
  const rule = 'cmd/unknown-option';

  it('a known operation with an invented flag fires, with the nearest one', () => {
    const [message] = of(
      rule,
      lint([
        s('A', 'aws ec2 describe-instances --filter Name=tag:app,Values=web'),
      ]),
    );
    assert.match(
      message,
      /`aws ec2 describe-instances` does not take `--filter`; did you mean `--filters`\?/,
    );
  });

  it('valid, global and --no- options: silent', () => {
    silent(rule, [
      s(
        'A',
        'aws ec2 describe-instances --filters Name=tag:app,Values=web --region us-east-1 --no-cli-pager --output json --query Reservations --no-dry-run',
      ),
    ]);
    silent(rule, [s('A', 'aws sts get-caller-identity --profile ops')]);
  });

  it('an operation without a list: silent', () => {
    silent(rule, [s('A', 'aws ec2 describe-volumes --made-up x')]);
  });

  it('a team list in lint.tools is honored end to end', async () => {
    const findings = await lintFiles(
      `lint:
  tools:
    - binaries: [web-ctl]
      value_options: [--cluster, --app]
      known_options:
        - verb: status
          options: [--app]
      global_options: [--cluster]
`,
      `${OP_HEADER}  - name: Status
    type: manual
    command: web-ctl --cluster c1 status --app web-server --verbose
    expect: { contains: running }
`,
    );
    assert.deepStrictEqual(of(rule, findings), [
      'step "Status": `web-ctl status` does not take `--verbose`',
    ]);
  });
});

describe('step/restricted: team rules as data', () => {
  const rule = 'step/restricted';
  const with_ = (...entries: unknown[]) => ({
    ruleOptions: { [rule]: entries },
  });

  it('no entries, no findings', () => {
    silent(rule, [s('A', 'kubectl delete pod web-0')]);
  });

  it('a class with unless: fires without the field, silent with it', () => {
    const options = with_({
      class: 'mutating',
      unless: ['rollback'],
      message: 'give every change a rollback',
    });
    const [message] = of(
      rule,
      lint([s('A', 'kubectl scale deploy/web --replicas=0')], options),
    );
    assert.strictEqual(
      message,
      'step "A": `kubectl scale`: give every change a rollback',
    );
    silent(
      rule,
      [
        s('A', 'kubectl scale deploy/web --replicas=0', {
          rollback: [{ command: 'kubectl scale deploy/web --replicas=3' }],
        }),
      ],
      options,
    );
    // The rollback entry is the rollback; it needs none of its own.
    assert.deepStrictEqual(
      of(
        rule,
        lint(
          [
            s('A', 'kubectl scale deploy/web --replicas=0', {
              rollback: [{ command: 'kubectl scale deploy/web --replicas=3' }],
            }),
          ],
          options,
        ),
      ),
      [],
    );
  });

  it('a command pattern limited to forward steps', () => {
    const options = with_({ command: 'kubectl delete *', in: 'forward' });
    fires(rule, [s('A', 'kubectl delete pod web-0')], options);
    silent(
      rule,
      [
        s('A', 'kubectl run debug --image=busybox', {
          expect: 'created',
          rollback: [{ command: 'kubectl delete pod debug' }],
        }),
      ],
      options,
    );
  });

  it('expresses read-without-verify as a team rule', () => {
    const options = with_({
      class: 'read',
      unless: ['expect', 'confirm', 'capture', 'evidence'],
    });
    const [message] = of(rule, lint([s('A', 'kubectl get pods')], options));
    assert.strictEqual(
      message,
      'step "A": `kubectl get` is restricted (a read command) without expect / confirm / capture / evidence',
    );
    silent(rule, [s('A', 'kubectl get pods', { expect: 'Running' })], options);
  });

  it('takes its severity from the rule entry', async () => {
    const findings = await lintFiles(
      `lint:
  rules:
    step/restricted:
      - warn
      - { command: 'kubectl delete *', message: deletes go through the pipeline }
`,
      `${OP_HEADER}  - name: Remove
    type: manual
    command: kubectl delete pod web-0
    expect: deleted
`,
    );
    const found = findings.filter((f) => f.ruleId === rule);
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0].severity, 'warning');
  });
});

describe("loop: inside | outside on bans (a loop's sleep is its tick)", () => {
  const config = `lint:
  banned:
    - pattern: sleep *
      loop: outside
      message: wait for the state, not a fixed time
`;
  const step = (name: string, command: string, comment = '') =>
    `  - name: ${name}\n    type: manual\n${comment}    command: ${JSON.stringify(command)}\n`;

  it('bans a sleep outside a loop, never the tick of a sampling loop', async () => {
    const findings = await lintFiles(
      config,
      OP_HEADER +
        step('fixed wait', 'sleep 30') +
        step(
          'sample',
          'while sleep 0.2; do echo "$(date +%T) probe"; done | tee -a probe.log',
        ) +
        step(
          'for',
          'for _ in 1 2 3; do curl -s https://example.com/health; sleep 1; done',
        ) +
        step(
          'then read',
          'sleep 30 && aws cloudformation describe-stacks --stack-name web-stack',
        ) +
        step(
          'poll',
          'until kubectl rollout status deploy/web-server; do sleep 5; done',
        ) +
        step(
          'suppressed',
          'sleep 10',
          '    # samaritan-lint-disable-next-line cmd/banned\n',
        ),
    );
    const banned = findings.filter((f) => f.ruleId === 'cmd/banned');
    assert.deepStrictEqual(
      banned.map((f) => f.message.match(/step "([^"]+)"/)?.[1] ?? f.message),
      ['fixed wait', 'then read'],
    );
  });

  it('without loop: the ban still fires everywhere (zero sleeps)', async () => {
    const findings = await lintFiles(
      'lint:\n  banned:\n    - pattern: sleep *\n',
      OP_HEADER + step('sample', 'while sleep 0.2; do date; done'),
    );
    assert.strictEqual(
      findings.filter((f) => f.ruleId === 'cmd/banned').length,
      1,
    );
  });

  it('loop: inside picks only loop commands', () => {
    const banned = [{ pattern: 'curl *', loop: 'inside' as const }];
    fires(
      'cmd/banned',
      [s('A', 'while true; do curl https://example.com; done')],
      { banned },
    );
    silent('cmd/banned', [s('A', 'curl https://example.com')], { banned });
  });

  it('step/restricted entries take the same selector', () => {
    const restricted = (loop: 'inside' | 'outside') => ({
      ruleOptions: {
        'step/restricted': [
          { command: 'sleep *', loop, message: 'no fixed waits' },
        ],
      },
    });
    fires('step/restricted', [s('A', 'sleep 30')], restricted('outside'));
    silent(
      'step/restricted',
      [s('A', 'while sleep 1; do date; done')],
      restricted('outside'),
    );
    fires(
      'step/restricted',
      [s('A', 'while sleep 1; do date; done')],
      restricted('inside'),
    );
  });

  it('an unknown loop value is a config error', async () => {
    await assert.rejects(
      lintFiles(
        'lint:\n  banned:\n    - pattern: sleep *\n      loop: never\n',
        OP_HEADER + step('a', 'date'),
      ),
      /lint\.banned\.0\.loop: must be equal to one of the allowed values \(inside, outside\)/,
    );
  });
});
