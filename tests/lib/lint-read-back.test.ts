import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { parseCommands } from '../../src/lib/lint/command-model';
import {
  defaultLintConfig,
  type LintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { compareKeys, type KeyMatch } from '../../src/lib/lint/resource-key';
import { LINT_REGISTRY } from '../../src/lib/lint/rules';
import {
  BUILTIN_TOOLS,
  type ToolRegistry,
} from '../../src/lib/lint/tools/registry';
import type { Operation } from '../../src/models/operation';

const parse = (text: string, tools: ToolRegistry = BUILTIN_TOOLS) =>
  parseCommands(text, tools.specOf).commands[0];
const keyOf = (text: string, tools: ToolRegistry = BUILTIN_TOOLS) =>
  tools.resourceKey(parse(text, tools));

const ON: LintConfig = {
  ...defaultLintConfig(),
  rules: { 'flow/read-back': 'warning', 'shell/secret-printed': 'warning' },
};

type StepSpec = { command: string; [k: string]: unknown };
function lint(
  steps: StepSpec[],
  extra: Record<string, unknown> = {},
  config: LintConfig = ON,
) {
  const operation = {
    name: 'read-back',
    version: '1.0.0',
    description: 'mock',
    environments: [
      { name: 'staging', description: 's' },
      { name: 'production', description: 'p' },
    ],
    ...extra,
    steps: steps.map((s, k) => ({ name: `S${k + 1}`, type: 'manual', ...s })),
  } as unknown as Operation;
  return lintOperation(operation, {
    operationFile: join(tmpdir(), 'read-back.yaml'),
    config,
  });
}
const readBackHits = (steps: StepSpec[], extra = {}, config = ON) =>
  lint(steps, extra, config).filter((f) => f.ruleId === 'flow/read-back');
const secretHits = (command: string) =>
  lint([{ command }]).filter((f) => f.ruleId === 'shell/secret-printed');

describe('resource keys: what a command names', () => {
  const cases: [string, string | undefined, string[]][] = [
    [
      'kubectl create deployment web-server --image=nginx',
      'deployment',
      ['web-server'],
    ],
    ['kubectl get deploy/web-server -o yaml', 'deployment', ['web-server']],
    [
      'kubectl rollout status deployment web-server',
      'deployment',
      ['web-server'],
    ],
    [
      'kubectl set image deploy/web-server web=nginx:1.27',
      'deployment',
      ['web-server'],
    ],
    [
      'kubectl create secret generic web-db --from-literal=a=b',
      'secret',
      ['web-db'],
    ],
    [
      'kubectl scale --replicas=3 deployments.apps/web-server',
      'deployment',
      ['web-server'],
    ],
    ['kubectl get deploy', 'deployment', []],
    ['kubectl cordon node-1', 'node', ['node-1']],
    [
      'helm upgrade --install web-server ./chart -n web',
      'release',
      ['web-server'],
    ],
    ['helm get values web-server', 'release', ['web-server']],
    [
      'aws secretsmanager create-secret --name web-server/db --secret-string x',
      'aws:secretsmanager',
      ['web-server/db'],
    ],
    [
      'aws rds describe-db-instances --db-instance-identifier web-db',
      'aws:rds',
      ['web-db'],
    ],
    [
      'aws s3 cp app.tar s3://example-bucket/deploy/app.tar',
      'aws:s3',
      ['s3://example-bucket/deploy/app.tar'],
    ],
    ['systemctl restart nginx.service php-fpm', 'unit', ['nginx', 'php-fpm']],
    ['service nginx status', 'unit', ['nginx']],
    ['git push origin HEAD:refs/heads/main', 'ref', ['main']],
    ['git log -1 origin/main', 'ref', ['main']],
    // No ref named: `git log` reads HEAD, not every ref.
    ['git log -1', 'ref', ['HEAD']],
    ['git rev-parse --verify HEAD', 'ref', ['HEAD']],
    ["sed -i 's/a/b/' /etc/app.conf", 'path', ['/etc/app.conf']],
    ["sed -i -e 's/a/b/' /etc/app.conf", 'path', ['/etc/app.conf']],
    ['chmod 600 /etc/app.key', 'path', ['/etc/app.key']],
    ['grep -q workers /etc/app.conf', 'path', ['/etc/app.conf']],
    ['head -n 5 /etc/app.conf', 'path', ['/etc/app.conf']],
  ];
  for (const [text, kind, names] of cases) {
    it(text, () => {
      const key = keyOf(text);
      assert.ok(key, 'no key');
      assert.strictEqual(key.kind, kind);
      assert.deepStrictEqual(key.names, names);
    });
  }

  it('is unknown when the text does not name the resource', () => {
    assert.strictEqual(keyOf('kubectl apply -f web.yaml'), undefined);
    assert.strictEqual(keyOf('kubectl get -f web.yaml'), undefined);
    assert.strictEqual(keyOf('kubectl get deploy,svc web'), undefined);
    assert.strictEqual(keyOf('git commit -m x'), undefined);
  });

  it('records the scope options', () => {
    assert.deepStrictEqual(
      keyOf('kubectl --context prod -n web get deploy/web-server')?.scope,
      { '-n': 'web', '--context': 'prod' },
    );
    assert.deepStrictEqual(
      keyOf('aws ssm get-parameter --name /web/x --region us-east-1')?.scope,
      { '--region': 'us-east-1' },
    );
  });
});

describe('resource keys: same, different or unknown', () => {
  const cases: [string, string, KeyMatch][] = [
    [
      'kubectl create deployment web-server',
      'kubectl get deploy/web-server',
      'same',
    ],
    ['kubectl create deployment web-server', 'kubectl get deploy', 'same'],
    ['kubectl create deployment web-server', 'kubectl get pods', 'different'],
    [
      'kubectl create deployment web-server',
      'kubectl get deploy api-gateway',
      'different',
    ],
    ['kubectl create deployment web-server', 'kubectl get all', 'unknown'],
    [
      'kubectl -n a create deployment web-server',
      'kubectl -n b get deploy/web-server',
      'different',
    ],
    [
      'kubectl -n a create deployment web-server',
      'kubectl get deploy/web-server',
      'unknown',
    ],
    [
      'kubectl scale deploy/${APP} --replicas=2',
      'kubectl get deploy/${APP}',
      'same',
    ],
    [
      'kubectl scale deploy/${APP} --replicas=2',
      'kubectl get deploy/web-server',
      'unknown',
    ],
    [
      'aws secretsmanager create-secret --name web-server/db',
      'aws secretsmanager describe-secret --secret-id web-server/db',
      'same',
    ],
    [
      'aws secretsmanager create-secret --name web-server/db',
      'aws ssm get-parameter --name web-server/db',
      'different',
    ],
    [
      'aws s3 cp a s3://example-bucket/deploy/app.tar',
      'aws s3 ls s3://example-bucket/deploy/',
      'same',
    ],
    ["sed -i 's/a/b/' /etc/web/app.conf", 'ls -l /etc/web', 'same'],
    [
      "sed -i 's/a/b/' /etc/web/app.conf",
      'cat /etc/web/other.conf',
      'different',
    ],
    ['systemctl restart nginx', 'systemctl is-active nginx.service', 'same'],
    ['git push origin HEAD:main', 'git ls-remote origin main', 'same'],
    ['git push origin HEAD:main', 'git log -1', 'different'],
    ['git push origin HEAD:main', 'git log -1 origin/main', 'same'],
    // `ls-remote origin` names no ref: it lists them all.
    ['git push origin HEAD:main', 'git ls-remote origin', 'same'],
  ];
  for (const [changed, read, expected] of cases) {
    it(`${changed}  vs  ${read} → ${expected}`, () => {
      const a = keyOf(changed);
      const b = keyOf(read);
      assert.ok(a && b);
      assert.strictEqual(compareKeys(a, b), expected);
    });
  }
});

describe('flow/read-back', () => {
  it('fires when only the change itself is checked (expect on its output)', () => {
    const [hit] = readBackHits([
      {
        command: 'kubectl create deployment web-server --image=nginx',
        expect: { contains: 'created' },
      },
      { command: 'kubectl get pods', expect: { contains: 'Running' } },
    ]);
    assert.ok(hit);
    assert.match(
      hit.message,
      /`kubectl create` changes deployment web-server, and nothing in this step or the next reads it back/,
    );
  });

  it('is silent when the same or the next step reads the resource back', () => {
    assert.deepStrictEqual(
      readBackHits([
        {
          command:
            'kubectl create deployment web-server --image=nginx && kubectl rollout status deploy/web-server',
        },
      ]),
      [],
    );
    assert.deepStrictEqual(
      readBackHits([
        { command: 'aws secretsmanager create-secret --name web-server/db' },
        {
          command:
            'aws secretsmanager describe-secret --secret-id web-server/db',
        },
      ]),
      [],
    );
  });

  it('a read must come after the change, and no later than the next step', () => {
    assert.strictEqual(
      readBackHits([
        {
          command:
            'kubectl get deploy/web-server && kubectl delete deploy/web-server',
        },
      ]).length,
      1,
    );
    assert.strictEqual(
      readBackHits([
        { command: 'systemctl restart nginx' },
        { command: 'echo waiting' },
        { command: 'systemctl status nginx' },
      ]).length,
      1,
    );
  });

  it('deletes are read back like creates', () => {
    assert.strictEqual(
      readBackHits([{ command: 'kubectl -n web delete deploy web-server' }])
        .length,
      1,
    );
    assert.deepStrictEqual(
      readBackHits([
        { command: 'kubectl -n web delete deploy web-server' },
        { command: 'kubectl -n web get deploy web-server', expect: 'NotFound' },
      ]),
      [],
    );
  });

  it('a read in another namespace or region does not count', () => {
    assert.strictEqual(
      readBackHits([
        {
          command:
            'kubectl -n staging create configmap web-cfg --from-literal=a=b',
        },
        { command: 'kubectl -n production get cm web-cfg' },
      ]).length,
      1,
    );
  });

  it('is checked per environment (`when:` and variants)', () => {
    const [hit] = readBackHits([
      { command: 'systemctl restart nginx' },
      { command: 'systemctl is-active nginx', when: ['staging'] },
    ]);
    assert.ok(hit);
    assert.match(hit.message, /reads it back in 'production'/);

    assert.deepStrictEqual(
      readBackHits([
        { command: 'systemctl restart nginx' },
        {
          command: 'systemctl is-active nginx',
          variants: { production: { command: 'systemctl status nginx' } },
        },
      ]),
      [],
    );
  });

  it('leaves what the text cannot tell alone', () => {
    // The change names no resource.
    assert.deepStrictEqual(
      readBackHits([{ command: 'kubectl apply -f web.yaml' }]),
      [],
    );
    // A variable on one side only.
    assert.deepStrictEqual(
      readBackHits([
        { command: 'kubectl scale deploy/${APP} --replicas=3' },
        { command: 'kubectl get deploy/web-server' },
      ]),
      [],
    );
    // A read of the same program the profile cannot place.
    assert.deepStrictEqual(
      readBackHits([
        { command: 'kubectl delete deploy web-server' },
        { command: 'kubectl get -f web.yaml' },
      ]),
      [],
    );
    // Removing a file needs no read-back.
    assert.deepStrictEqual(
      readBackHits([{ command: 'rm -f /tmp/web.tar' }]),
      [],
    );
  });

  it('is off by default', () => {
    const findings = lint(
      [{ command: 'kubectl create deployment web-server --image=nginx' }],
      {},
      defaultLintConfig(),
    );
    assert.ok(!findings.some((f) => f.ruleId === 'flow/read-back'));
  });
});

describe('flow/read-back: rollback entries', () => {
  const UNDO = 'kubectl rollout undo deployment/web-server';
  const STATUS = 'kubectl rollout status deployment/web-server';

  it('a step rollback entry with no read-back fires', () => {
    const [hit, extra] = readBackHits([
      {
        command: 'kubectl set image deployment/web-server web=web:2',
        rollback: [{ command: UNDO }],
      },
      { command: STATUS },
    ]);
    assert.strictEqual(extra, undefined);
    assert.ok(hit);
    assert.match(
      hit.message,
      /`kubectl rollout` changes deployment web-server, and nothing in this rollback entry or the next reads it back/,
    );
  });

  it('a read in the same entry or the next entry counts', () => {
    const steps = (rollback: unknown[]) => [
      {
        command: `kubectl set image deployment/web-server web=web:2\n${STATUS}`,
        rollback,
      },
    ];
    assert.deepStrictEqual(
      readBackHits(steps([{ command: `${UNDO}\n${STATUS}` }])),
      [],
    );
    assert.deepStrictEqual(
      readBackHits(steps([{ command: UNDO }, { command: STATUS }])),
      [],
    );
  });

  it('the operation-level plan is checked as its own sequence', () => {
    const plan = (steps: unknown[]) => ({ rollback: { steps } });
    const forward = [
      {
        command: `kubectl scale deployment web-server --replicas=0\nkubectl get deployment web-server`,
      },
    ];
    assert.strictEqual(
      readBackHits(
        forward,
        plan([{ command: 'kubectl scale deployment web-server --replicas=3' }]),
      ).length,
      1,
    );
    assert.deepStrictEqual(
      readBackHits(
        forward,
        plan([
          { command: 'kubectl scale deployment web-server --replicas=3' },
          { command: 'kubectl get deployment web-server' },
        ]),
      ),
      [],
    );
  });

  it('a read in another step rollback does not count', () => {
    assert.strictEqual(
      readBackHits([
        {
          command: `kubectl set image deployment/web-server web=web:2\n${STATUS}`,
          rollback: [{ command: UNDO }],
        },
        {
          command: `kubectl set image deployment/api web=api:2\nkubectl rollout status deployment/api`,
          rollback: [{ command: STATUS }],
        },
      ]).length,
      1,
    );
  });
});

describe('shell/secret-printed', () => {
  for (const command of [
    'aws secretsmanager get-secret-value --secret-id web-server/db',
    'aws ssm get-parameter --name /web/db --with-decryption',
    'kubectl get secret web-db -o yaml',
    "kubectl get secret/web-db -o jsonpath='{.data.password}' | base64 -d",
  ]) {
    it(`fires: ${command}`, () => {
      assert.strictEqual(secretHits(command).length, 1);
    });
  }
  for (const command of [
    'aws secretsmanager get-secret-value --secret-id web-server/db --query SecretString --output text | sha256sum',
    "kubectl get secret web-db -o jsonpath='{.data.password}' | base64 -d | grep -q expected",
    'PW=$(aws secretsmanager get-secret-value --secret-id web-server/db --query SecretString --output text)',
    'aws secretsmanager get-secret-value --secret-id web-server/db > /tmp/db.json',
    'aws secretsmanager describe-secret --secret-id web-server/db',
    'aws ssm get-parameter --name /web/db',
    'kubectl get secret web-db',
    'kubectl get secret web-db -o name',
  ]) {
    it(`silent: ${command}`, () => {
      assert.deepStrictEqual(secretHits(command), []);
    });
  }
});

describe('lint.tools: read-back data for a team tool', () => {
  function configured(yaml: string) {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-read-back-'));
    writeFileSync(join(dir, 'samaritan.config.yaml'), yaml);
    const op = join(dir, 'op.yaml');
    writeFileSync(op, 'name: x\n');
    return loadLintConfig(op, LINT_REGISTRY);
  }

  const TEAM = `lint:
  rules:
    flow/read-back: warning
    shell/secret-printed: warning
  tools:
    - binaries: [web-ctl]
      value_options: [--cluster]
      mutating: [release]
      reads: [status]
      resources:
        - kind: app
          name_options: [--app]
      scope_options: [[--cluster]]
      secret_reads: ['token show']
    - binaries: [kubectl]
      kind_aliases: { dep: deployment }
`;

  it('a team tool is checked like a built-in one', () => {
    const config = configured(TEAM);
    const missed = readBackHits(
      [
        { command: 'web-ctl --cluster c1 release --app web-server' },
        { command: 'web-ctl --cluster c1 status --app api-gateway' },
      ],
      {},
      config,
    );
    assert.strictEqual(missed.length, 1);
    assert.match(missed[0].message, /changes app web-server/);
    assert.deepStrictEqual(
      readBackHits(
        [
          { command: 'web-ctl --cluster c1 release --app web-server' },
          { command: 'web-ctl --cluster c1 status --app web-server' },
        ],
        {},
        config,
      ),
      [],
    );
    const printed = lint([{ command: 'web-ctl token show' }], {}, config);
    assert.ok(printed.some((f) => f.ruleId === 'shell/secret-printed'));
  });

  it('default_name: a read that names nothing means that name', () => {
    const config = configured(`lint:
  rules:
    flow/read-back: warning
  tools:
    - binaries: [site-ctl]
      mutating: [publish]
      reads: [show]
      resources:
        - kind: site
          name_at: 1
          default_name: live
`);
    const run = (published: string) =>
      readBackHits(
        [
          { command: `site-ctl publish ${published}` },
          { command: 'site-ctl show' },
        ],
        {},
        config,
      );
    assert.deepStrictEqual(run('live'), []);
    assert.strictEqual(run('preview').length, 1);
  });

  it('extends a built-in profile (kind aliases add up)', () => {
    const config = configured(TEAM);
    assert.deepStrictEqual(
      readBackHits(
        [
          { command: 'kubectl create deployment web-server --image=nginx' },
          { command: 'kubectl get dep web-server' },
        ],
        {},
        config,
      ),
      [],
    );
  });

  it('rejects a bad regex and an unknown key', () => {
    assert.throws(
      () =>
        configured(
          "lint:\n  tools:\n    - binaries: [x]\n      resources: [{ name_pattern: '(' }]\n",
        ),
      (e: unknown) =>
        e instanceof LintConfigError &&
        /name_pattern: \(` is not a valid regex/.test(e.message),
    );
    assert.throws(
      () =>
        configured(
          'lint:\n  tools:\n    - binaries: [x]\n      resources: [{ names: [a] }]\n',
        ),
      LintConfigError,
    );
  });
});
