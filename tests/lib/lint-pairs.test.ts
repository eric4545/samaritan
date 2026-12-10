import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  defaultLintConfig,
  type LintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { LINT_REGISTRY } from '../../src/lib/lint/rules';
import type { Operation } from '../../src/models/operation';

const ON: LintConfig = {
  ...defaultLintConfig(),
  rules: {
    'flow/cleanup': 'error',
    'flow/hold-release': 'error',
    'flow/restore-original': 'warning',
  },
};

type StepSpec = { command?: string; [k: string]: unknown };
function lint(
  steps: StepSpec[],
  extra: Record<string, unknown> = {},
  config: LintConfig = ON,
) {
  const operation = {
    name: 'pairs',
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
    operationFile: join(tmpdir(), 'pairs.yaml'),
    config,
  });
}
const hits = (rule: string, steps: StepSpec[], extra = {}, config = ON) =>
  lint(steps, extra, config).filter((f) => f.ruleId === rule);

describe('flow/cleanup', () => {
  it('a trap handler cleans up (after or before the mktemp)', () => {
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        {
          command:
            'WORK=$(mktemp -d)\ntrap \'rm -rf "$WORK"\' EXIT\ntar -xf app.tar -C "$WORK"',
        },
      ]),
      [],
    );
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        {
          command: 'trap \'rm -f "$T"\' EXIT INT\nT=$(mktemp)\necho hi > "$T"',
        },
      ]),
      [],
    );
  });

  it('a trap that resets or names no signal does not clean up', () => {
    for (const trap of ['trap - EXIT', 'trap \'rm -rf "$WORK"\'']) {
      assert.strictEqual(
        hits('flow/cleanup', [{ command: `WORK=$(mktemp -d)\n${trap}` }])
          .length,
        1,
        trap,
      );
    }
  });

  it('a trap handler that removes another path does not clean it up', () => {
    assert.strictEqual(
      hits('flow/cleanup', [
        {
          command:
            "kubectl run debug --image=busybox\ntrap 'kubectl delete pod other' EXIT",
        },
      ]).length,
      1,
    );
  });

  it('a temporary path with no rm', () => {
    const [hit] = hits('flow/cleanup', [
      { command: 'WORK=$(mktemp -d) && tar -xf app.tar -C "$WORK"' },
    ]);
    assert.ok(hit);
    assert.strictEqual(hit.severity, 'error');
    assert.match(
      hit.message,
      /`mktemp` sets up path \$WORK, and nothing undoes it \(`rm`\) later in the run or in a rollback/,
    );
  });

  it('a close on another resource does not count; one it cannot compare does', () => {
    assert.strictEqual(
      hits('flow/cleanup', [
        {
          command:
            'aws ec2 authorize-security-group-ingress --group-id sg-0123abcd --port 22',
        },
        {
          command:
            'aws ec2 revoke-security-group-ingress --group-id sg-4567ef01 --port 22',
        },
      ]).length,
      1,
    );
    // `$WORK` against a written path: the text cannot tell, so it passes.
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        { command: 'WORK=$(mktemp -d)' },
        { command: 'rm -rf /tmp/other' },
      ]),
      [],
    );
  });

  it('a temporary security-group rule needs its revoke', () => {
    const open =
      'aws ec2 authorize-security-group-ingress --group-id sg-0123abcd --protocol tcp --port 22 --cidr 192.0.2.10/32';
    const [hit] = hits('flow/cleanup', [{ command: open }]);
    assert.match(hit.message, /`aws ec2 revoke-security-group-ingress`/);
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        { command: open },
        {
          command:
            'aws ec2 revoke-security-group-ingress --group-id sg-0123abcd --protocol tcp --port 22 --cidr 192.0.2.10/32',
        },
      ]),
      [],
    );
  });

  it('a background port-forward needs a kill; a foreground one does not', () => {
    assert.strictEqual(
      hits('flow/cleanup', [
        { command: 'kubectl -n web port-forward svc/web-server 8080:80 &' },
      ]).length,
      1,
    );
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        { command: 'kubectl -n web port-forward svc/web-server 8080:80 &' },
        { command: 'kill %1' },
      ]),
      [],
    );
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        { command: 'kubectl -n web port-forward svc/web-server 8080:80' },
      ]),
      [],
    );
  });

  it('an Alertmanager silence is expired by the id it was given', () => {
    assert.strictEqual(
      hits('flow/cleanup', [
        { command: 'ID=$(amtool silence add alertname=WebDown -d 1h)' },
      ]).length,
      1,
    );
    assert.deepStrictEqual(
      hits('flow/cleanup', [
        { command: 'ID=$(amtool silence add alertname=WebDown -d 1h)' },
        { command: 'amtool silence expire "$ID"' },
      ]),
      [],
    );
  });
});

describe('flow/hold-release', () => {
  it('cordon with no uncordon, or an uncordon of another node', () => {
    const [hit] = hits('flow/hold-release', [
      { command: 'kubectl cordon node-1' },
      { command: 'kubectl uncordon node-2' },
    ]);
    assert.ok(hit);
    assert.match(
      hit.message,
      /`kubectl cordon` holds node node-1, and nothing releases it \(`kubectl uncordon`\)/,
    );
  });

  it('a release in any rollback counts (an abort runs it)', () => {
    assert.deepStrictEqual(
      hits('flow/hold-release', [
        {
          command:
            'aws autoscaling suspend-processes --auto-scaling-group-name web-asg',
          rollback: [
            {
              command:
                'aws autoscaling resume-processes --auto-scaling-group-name web-asg',
            },
          ],
        },
      ]),
      [],
    );
    assert.deepStrictEqual(
      hits(
        'flow/hold-release',
        [{ command: 'kubectl rollout pause deploy/web-server' }],
        {
          rollback: {
            steps: [{ command: 'kubectl rollout resume deploy/web-server' }],
          },
        },
      ),
      [],
    );
  });

  it('is checked per environment', () => {
    const [hit] = hits('flow/hold-release', [
      { command: 'sudo systemctl stop nginx' },
      { command: 'sudo systemctl start nginx', when: ['staging'] },
    ]);
    assert.match(hit.message, /in 'production'$/);
  });

  it('a server set read-only must be set writable again', () => {
    assert.strictEqual(
      hits('flow/hold-release', [
        { command: "mysql -h db.example.com -e 'SET GLOBAL read_only = ON'" },
      ]).length,
      1,
    );
    assert.deepStrictEqual(
      hits('flow/hold-release', [
        { command: "mysql -h db.example.com -e 'SET GLOBAL read_only = ON'" },
        { command: "mysql -h db.example.com -e 'SET GLOBAL read_only = OFF'" },
      ]),
      [],
    );
  });

  it('a release before the hold does not count', () => {
    assert.strictEqual(
      hits('flow/hold-release', [
        { command: 'kubectl uncordon node-1' },
        { command: 'kubectl cordon node-1' },
      ]).length,
      1,
    );
  });
});

describe('flow/restore-original', () => {
  it('scale to 0, then back to a written count', () => {
    const [hit] = hits('flow/restore-original', [
      { command: 'kubectl -n web scale deploy/web-server --replicas=0' },
      { command: 'kubectl -n web scale deploy/web-server --replicas=3' },
    ]);
    assert.ok(hit);
    assert.match(
      hit.message,
      /`kubectl scale` puts deployment web-server back to a written value \(`--replicas 3`\), but nothing recorded the value before step "S1" changed it/,
    );
  });

  it('a rollback that sets a written image tag', () => {
    const [hit] = hits('flow/restore-original', [
      {
        command: 'kubectl set image deploy/web-server web=nginx:1.27',
        rollback: [
          { command: 'kubectl set image deploy/web-server web=nginx:1.26' },
        ],
      },
    ]);
    assert.ok(hit);
    assert.match(hit.message, /`web=nginx:1\.26`/);
  });

  it('recorded first: saved to a file, or required evidence', () => {
    for (const record of [
      { command: 'kubectl get deploy/web-server -o yaml > /tmp/before.yaml' },
      {
        command: 'kubectl get deploy/web-server',
        evidence: { required: true, types: ['command_output'] },
      },
    ]) {
      assert.deepStrictEqual(
        hits('flow/restore-original', [
          record,
          { command: 'kubectl scale deploy/web-server --replicas=0' },
          { command: 'kubectl scale deploy/web-server --replicas=3' },
        ]),
        [],
        JSON.stringify(record),
      );
    }
  });

  it('a capture counts by being put back; one left unused is named', () => {
    const record = {
      command: "kubectl get deploy/web-server -o jsonpath='{.spec.replicas}'",
      capture: { ORIG: { line: 'last' } },
    };
    assert.deepStrictEqual(
      hits('flow/restore-original', [
        record,
        { command: 'kubectl scale deploy/web-server --replicas=0' },
        { command: 'kubectl scale deploy/web-server --replicas=${ORIG}' },
      ]),
      [],
    );
    const [hit] = hits('flow/restore-original', [
      record,
      { command: 'kubectl scale deploy/web-server --replicas=0' },
      { command: 'kubectl scale deploy/web-server --replicas=3' },
    ]);
    assert.ok(hit);
    assert.match(
      hit.message,
      /step "S1" captured it as `\$\{ORIG\}`: put that back instead/,
    );
  });

  it('a read of another resource, or after the change, does not record it', () => {
    assert.strictEqual(
      hits('flow/restore-original', [
        {
          command: 'kubectl get deploy/api-gateway -o yaml > /tmp/before.yaml',
        },
        { command: 'kubectl scale deploy/web-server --replicas=0' },
        { command: 'kubectl scale deploy/web-server --replicas=3' },
      ]).length,
      1,
    );
    assert.strictEqual(
      hits('flow/restore-original', [
        { command: 'kubectl scale deploy/web-server --replicas=0' },
        { command: 'kubectl get deploy/web-server -o yaml > /tmp/before.yaml' },
        { command: 'kubectl scale deploy/web-server --replicas=3' },
      ]).length,
      1,
    );
  });

  it('a rollout (3 → 6) and another deployment are not restores', () => {
    assert.deepStrictEqual(
      hits('flow/restore-original', [
        { command: 'kubectl scale deploy/web-server --replicas=3' },
        { command: 'kubectl scale deploy/web-server --replicas=6' },
        { command: 'kubectl scale deploy/api-gateway --replicas=0' },
        { command: 'kubectl scale deploy/worker --replicas=2' },
      ]),
      [],
    );
  });
});

describe('lint.tools: team pairs and settings', () => {
  function configured(yaml: string) {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-pairs-'));
    writeFileSync(join(dir, 'samaritan.config.yaml'), yaml);
    const op = join(dir, 'op.yaml');
    writeFileSync(op, 'name: x\n');
    return loadLintConfig(op, LINT_REGISTRY);
  }

  const TEAM = `lint:
  rules:
    flow/cleanup: error
    flow/hold-release: error
    flow/restore-original: warning
  tools:
    - binaries: [web-ctl]
      mutating: ['freeze|unfreeze|scale']
      resources:
        - kind: app
          name_options: [--app]
      pairs:
        - family: hold
          open: freeze
          close: unfreeze
      settings:
        - verb: scale
          options: [--count]
    - binaries: [kubectl]
      pairs:
        - family: cleanup
          open: run
          keep: true
`;

  it('a team pair and setting are checked like built-in ones', () => {
    const config = configured(TEAM);
    assert.strictEqual(
      hits(
        'flow/hold-release',
        [
          { command: 'web-ctl freeze --app web-server' },
          { command: 'web-ctl unfreeze --app api-gateway' },
        ],
        {},
        config,
      ).length,
      1,
    );
    assert.strictEqual(
      hits(
        'flow/restore-original',
        [
          { command: 'web-ctl scale --app web-server --count 0' },
          { command: 'web-ctl scale --app web-server --count 4' },
        ],
        {},
        config,
      ).length,
      1,
    );
  });

  it('keep: true leaves a built-in open alone', () => {
    const config = configured(TEAM);
    assert.deepStrictEqual(
      hits(
        'flow/cleanup',
        [{ command: 'kubectl run debug --image=busybox' }],
        {},
        config,
      ),
      [],
    );
    assert.strictEqual(
      hits('flow/cleanup', [{ command: 'kubectl run debug --image=busybox' }])
        .length,
      1,
    );
  });

  it('rejects a pair with no close and no keep', () => {
    assert.throws(
      () =>
        configured(
          'lint:\n  tools:\n    - binaries: [x]\n      pairs: [{ family: hold, open: freeze }]\n',
        ),
      (e: unknown) =>
        e instanceof LintConfigError && /needs `close`/.test(e.message),
    );
    assert.throws(
      () =>
        configured(
          'lint:\n  tools:\n    - binaries: [x]\n      pairs: [{ family: undo, open: a, close: b }]\n',
        ),
      LintConfigError,
    );
  });
});
