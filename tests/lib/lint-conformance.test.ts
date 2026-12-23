import assert from 'node:assert';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { defaultLintConfig, type LintConfig } from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { BUILTIN_PRESETS, RULES } from '../../src/lib/lint/rules';
import { isShellcheckAvailable } from '../../src/lib/shell-lint';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';

/** Every rule on, at its samaritan:all level. */
const ALL: LintConfig = {
  ...defaultLintConfig(),
  rules: { ...BUILTIN_PRESETS['samaritan:all'] },
  banned: [{ pattern: 'git add -A', message: 'stage explicit paths' }],
  required: [{ pattern: 'kubectl *', flags: ['--context'] }],
  identities: ['alice'],
  glossary: { revert: 'rollback' },
  ruleOptions: {
    'step/restricted': [
      {
        command: 'kubectl delete *',
        message: 'deletes go through the pipeline',
      },
    ],
  },
};

type Sample = { steps: unknown[]; extra?: Record<string, unknown> };
const cmd = (command: string, more: Record<string, unknown> = {}): Sample => ({
  steps: [{ name: 'S', type: 'manual', command, ...more }],
});
const steps = (list: unknown[], extra?: Record<string, unknown>): Sample => ({
  steps: list,
  extra,
});

/** One operation per rule that must make that rule fire. */
const SAMPLES: Record<string, Sample> = {
  'shell/exit-verbs': cmd('exit 1'),
  'compat/unused-field': cmd('echo ok', {
    retry: { attempts: 3, delay: 5 },
  }),
  'shell/errexit': cmd('set -e'),
  'shell/password-on-cmdline': cmd('mysql -psecret'),
  'shell/env-echo': cmd('env | sort'),
  'shell/secret-printed': cmd(
    'aws secretsmanager get-secret-value --secret-id web-server/db',
  ),
  'shell/unguarded-rm-rf': cmd('rm -rf "$DIR/cache"'),
  'tmux/kill-commands': cmd('tmux killp'),
  'tmux/input-injection': cmd('tmux send-keys -t ops ls Enter'),
  'ssh/one-shot': cmd("ssh web.example.com 'uptime'"),
  'curl/require-fail': cmd('curl https://example.com/health'),
  'git/protected-push': cmd('git push origin HEAD:main'),
  'git/explicit-staging': cmd('git add .'),
  'git/no-verify': cmd('git commit --no-verify -m x'),
  'aws/no-pager': cmd('aws s3 ls'),
  'aws/max-results': cmd('aws ec2 describe-instances --max-results 5'),
  'aws/region-required': cmd('aws s3 ls --no-cli-pager'),
  'aws/cli-create-managed': cmd(
    'aws ec2 create-security-group --group-name web',
  ),
  'kubectl/delete-ns': cmd('kubectl delete ns web'),
  'var/colon-unresolved': cmd('echo "${CLUSTER:?}"'),
  'cmd/unknown-binary': cmd('kubeclt get pods'),
  'style/full-width-space': cmd('echo　hi'),
  'cmd/banned': cmd('git add -Av'),
  'cmd/unknown-option': cmd(
    'aws ec2 describe-instances --filter Name=tag:app,Values=web',
  ),
  'step/restricted': cmd('kubectl delete pod web-0'),
  'flow/read-without-verify': cmd('kubectl get pods -n web'),
  'flow/duplicate-command': steps([
    { name: 'A', type: 'manual', command: 'kubectl get pods -n web' },
    { name: 'B', type: 'manual', command: 'kubectl get pods -n web' },
  ]),
  'expect/verb-token': cmd(
    'aws cloudformation create-stack --stack-name web --template-body file://t.yaml',
    { expect: { contains: 'UPDATE_COMPLETE' } },
  ),
  'cmd/required-flag': cmd('kubectl get pods'),
  'analysis/unsupported': cmd('echo `date`'),
  'flow/forward-var': steps([
    { name: 'A', type: 'manual', command: 'echo ${IMG}' },
    {
      name: 'B',
      type: 'manual',
      command: 'x',
      capture: { IMG: { line: 'last' } },
    },
  ]),
  'flow/unproduced-capture': cmd('x', { expect: { equals_captured: 'NOPE' } }),
  'flow/capture-group-oob': cmd('x', {
    capture: { V: { pattern: 'v(\\d+)', group: 2 } },
  }),
  'flow/session-undeclared': steps(
    [{ name: 'S', type: 'manual', command: 'x', session: 'db' }],
    { sessions: { app: {} } },
  ),
  'flow/when-undeclared': steps([
    { name: 'S', type: 'manual', command: 'x', when: ['dev'] },
  ]),
  'flow/read-back': steps([
    {
      name: 'A',
      type: 'manual',
      command: 'kubectl create deployment web-server --image=nginx',
      expect: { contains: 'created' },
    },
    { name: 'B', type: 'manual', command: 'kubectl get pods' },
  ]),
  'flow/cleanup': cmd('WORK=$(mktemp -d)'),
  'flow/hold-release': cmd('kubectl cordon node-1'),
  'flow/restore-original': steps([
    {
      name: 'A',
      type: 'manual',
      command: 'kubectl scale deploy/web-server --replicas=0',
    },
    {
      name: 'B',
      type: 'manual',
      command: 'kubectl scale deploy/web-server --replicas=3',
    },
  ]),
  'flow/mutate-without-verify': steps([
    { name: 'A', type: 'manual', command: 'kubectl apply -f web.yaml' },
    { name: 'B', type: 'manual', command: 'echo done' },
  ]),
  'flow/no-rollback-on-mutate': cmd('kubectl apply -f web.yaml'),
  'flow/sts-before-mutate': cmd(
    'aws ec2 terminate-instances --instance-ids i-1',
  ),
  'flow/wait-after-async': steps([
    {
      name: 'A',
      type: 'manual',
      command: 'aws cloudformation create-stack --stack-name web',
    },
    {
      name: 'B',
      type: 'manual',
      command: 'aws cloudformation describe-stacks --stack-name web',
    },
  ]),
  'flow/backup-before-delete': cmd(
    'aws rds delete-db-instance --db-instance-identifier db',
  ),
  'flow/destructive-without-gate': cmd(
    'aws s3api delete-bucket --bucket example-bucket',
  ),
  'shell/crontab-mutation': cmd('crontab -r'),
  'flow/restore-after-sed': cmd("sed -i 's/a/b/' config/app.conf"),
  'flow/chmod-600-credentials': cmd('echo "$T" > deploy-token'),
  'flow/checksum-before-exec': steps([
    {
      name: 'A',
      type: 'manual',
      command: 'curl -fsSL -o install.sh https://example.com/install.sh',
    },
    { name: 'B', type: 'manual', command: 'bash install.sh' },
  ]),
  'flow/cwd-lost': steps(
    [
      { name: 'A', type: 'manual', command: 'cd /srv/app', session: 'a' },
      { name: 'B', type: 'manual', command: './deploy.sh', session: 'b' },
    ],
    { sessions: { a: {}, b: {} } },
  ),
  'flow/aws-local-session': steps(
    [{ name: 'S', type: 'manual', command: 'aws s3 ls' }],
    { sessions: { ops: { host: 'bastion.example.com' } } },
  ),
  'compat/inherited-session': steps(
    [
      {
        name: 'P',
        type: 'manual',
        session: 'ops',
        sub_steps: [{ name: 'S', type: 'manual', command: 'uptime' }],
      },
    ],
    { sessions: { ops: {} } },
  ),
  'expect/contains-vs-matches': cmd('x', { expect: { contains: 'Running.*' } }),
  'expect/json-shape': cmd('kubectl get pod web -o json', {
    expect: { contains: '"phase": "Running"' },
  }),
  'expect/multiline-contains': cmd('x', { expect: { contains: 'a\nb' } }),
  'instruction/vague-decision': steps([
    { name: 'S', type: 'manual', instruction: 'Retry as needed.' },
  ]),
  'style/terminology': steps([
    { name: 'Revert traffic', type: 'manual', instruction: 'Watch.' },
  ]),
  'steps/duplicate-id': steps([
    { id: 'a', name: 'A', type: 'manual' },
    { id: 'a', name: 'B', type: 'manual' },
  ]),
  'expect/invalid-regex': cmd('x', { expect: { matches: '[' } }),
  'expect/redos-prone': cmd('x', { expect: { matches: '(a+)+$' } }),
  'expect/shell-var-never-resolves': cmd('x', {
    expect: { contains: '$SOME_HOST' },
  }),
  'expect/token-from-command': cmd('echo ready', {
    expect: { contains: 'ready' },
  }),
  'expect/bare-number': cmd('x', { expect: { contains: '2' } }),
  'expect/common-word': cmd('./check.sh', { expect: { contains: 'ready' } }),
  'deps/cycle': steps([
    { id: 'a', name: 'A', type: 'manual', needs: ['b'] },
    { id: 'b', name: 'B', type: 'manual', needs: ['a'] },
  ]),
  'deps/self-ref': steps([
    { id: 'a', name: 'A', type: 'manual', needs: ['a'] },
  ]),
  'deps/forward-ref': steps([
    { id: 'a', name: 'A', type: 'manual', needs: ['b'] },
    { id: 'b', name: 'B', type: 'manual' },
  ]),
  'deps/unknown-ref': steps([{ name: 'A', type: 'manual', needs: ['nope'] }]),
  'deps/env-excluded': steps([
    { name: 'A', type: 'manual', when: ['production'] },
    { name: 'B', type: 'manual', needs: ['A'] },
  ]),
  'deps/rollback-forward-ref': steps([
    { name: 'A', type: 'manual', command: 'echo a' },
    {
      name: 'B',
      type: 'manual',
      command: 'echo b',
      rollback: [{ name: 'Undo B', command: 'echo undo', needs: ['A'] }],
    },
  ]),
  'deps/ambiguous-ref': steps([
    { name: 'X', type: 'manual' },
    { name: 'X', type: 'manual' },
    { name: 'C', type: 'manual', needs: ['X'] },
  ]),
  'evidence/results': cmd('x', {
    evidence: { results: { nope: [{ type: 'text', content: 'x' }] } },
  }),
  'evidence/no-types': cmd('x', { evidence: { required: true } }),
  'vars/undefined': cmd('echo ${NOPE}'),
  'vars/shell-assigned': cmd('SNAP_ID=$(./snapshot.sh) && echo ${SNAP_ID}'),
  'shell/interactive-prompt': cmd('read -p "Continue? " answer'),
  'vars/shadows-builtin': steps([{ name: 'S', type: 'manual' }], {
    common_variables: { CURRENT_DATE: 'x' },
  }),
  'rollback/empty': cmd('x', { rollback: [{ name: 'Nothing' }] }),
  'style/hardcoded-env': cmd('kubectl -n staging get pods --context c'),
  'style/hardcoded-identity': cmd(
    'aws iam get-role --role-arn arn:aws:iam::123456789012:role/web',
  ),
  'shell/shellcheck': cmd('rm -rf $TARGET'),
  'env/foreign-reference': steps(
    [
      {
        name: 'S',
        type: 'manual',
        command: 'deploy s3://example-bucket/releases/shared/app.zip',
      },
    ],
    {
      environments: [
        {
          name: 'dev',
          variables: { URL: 's3://example-bucket/tickets/app.zip' },
        },
        {
          name: 'production',
          variables: { URL: 's3://example-bucket/releases/shared/app.zip' },
        },
      ],
      variables: {
        dev: { URL: 's3://example-bucket/tickets/app.zip' },
        production: { URL: 's3://example-bucket/releases/shared/app.zip' },
      },
    },
  ),
};

/** Rules whose sample needs a real file (positions, raw YAML). */
const FILE_SAMPLES: Record<string, string> = {
  'schema/unknown-key': `name: x
version: 1.0.0
description: x
environments: [{ name: staging, description: s }]
rolback:
  steps: [echo undo]
steps:
  - name: S
    type: manual
    command: echo ok
`,
  'flow/uses-never-runs': `name: x
version: 1.0.0
description: x
environments: [{ name: dev }, { name: staging }]
steps:
  - uses: ./fragment.yaml
    when: dev
`,
  'compat/common-variables': `name: x
version: 1.0.0
description: x
environments: [{ name: staging, description: s }]
common_variables:
  APP: web-server
steps:
  - name: S
    type: manual
    command: echo \${APP}
`,
  'compat/discarded-verify': `name: x
version: 1.0.0
description: x
environments: [{ name: staging, description: s }]
steps:
  - name: S
    type: manual
    command: echo ok
    verify:
      command: echo ok
      expect: { contains: ok }
`,
  'lint/invalid-directive': `name: x
version: 1.0.0
description: x
environments: [{ name: staging, description: s }]
steps:
  - name: S
    type: manual
    # samaritan-lint-disable-next-line no/such-rule
    command: echo ok
`,
};

function operationOf(sample: Sample): Operation {
  return {
    name: 'conformance',
    version: '1.0.0',
    description: 'x',
    environments: [
      {
        name: 'staging',
        description: 's',
        variables: { CLUSTER: 'web-staging' },
      },
    ],
    variables: { staging: { CLUSTER: 'web-staging' } },
    ...sample.extra,
    steps: sample.steps,
  } as unknown as Operation;
}

describe('rule conformance: every registered rule has a sample that fires', () => {
  it('covers the whole registry', () => {
    const covered = new Set([
      ...Object.keys(SAMPLES),
      ...Object.keys(FILE_SAMPLES),
    ]);
    const missing = RULES.map((r) => r.id).filter((id) => !covered.has(id));
    assert.deepStrictEqual(missing, [], 'rules without a conformance sample');
  });

  for (const [ruleId, sample] of Object.entries(SAMPLES)) {
    const skip = ruleId === 'shell/shellcheck' && !isShellcheckAvailable();
    it(
      `${ruleId} fires`,
      { skip: skip ? 'shellcheck not installed' : false },
      () => {
        const findings = lintOperation(operationOf(sample), {
          operationFile: join(tmpdir(), 'conformance.yaml'),
          config: ALL,
        });
        assert.ok(
          findings.some((f) => f.ruleId === ruleId),
          `${ruleId} did not fire; got ${findings.map((f) => f.ruleId).join(', ')}`,
        );
        // ...at the severity the config gives it.
        for (const f of findings.filter((x) => x.ruleId === ruleId)) {
          assert.strictEqual(f.severity, ALL.rules[ruleId], ruleId);
        }
      },
    );
  }

  for (const [ruleId, yaml] of Object.entries(FILE_SAMPLES)) {
    it(`${ruleId} fires`, async () => {
      const file = join(
        mkdtempSync(join(tmpdir(), 'samaritan-conf-')),
        'op.yaml',
      );
      writeFileSync(file, yaml);
      // For a sample with a `uses:` entry.
      writeFileSync(
        join(dirname(file), 'fragment.yaml'),
        '- name: F\n  when: staging\n  command: echo f\n',
      );
      const findings = lintOperation(await parseOperation(file), {
        operationFile: file,
        config: ALL,
      });
      assert.ok(
        findings.some((f) => f.ruleId === ruleId),
        ruleId,
      );
    });
  }

  it('the default config keeps opt-in rules off and FR registry rules on', () => {
    const defaults = Object.fromEntries(
      RULES.map((r) => [r.id, r.defaultSeverity]),
    );
    for (const id of [
      'flow/forward-var',
      'flow/unproduced-capture',
      'flow/capture-group-oob',
      'flow/session-undeclared',
      'flow/when-undeclared',
      'aws/max-results',
      'aws/cli-create-managed',
    ]) {
      assert.strictEqual(defaults[id], 'error', id);
    }
    for (const id of [
      'cmd/unknown-binary',
      'shell/shellcheck',
      'style/hardcoded-env',
    ]) {
      assert.strictEqual(defaults[id], 'off', id);
    }
  });
});

describe('opt-in rules (product decision: off by default, on through a preset)', () => {
  // Appendix-B team-policy rules and tier-3 ordering heuristics ship off and
  // take their level from `samaritan:all` (or a team preset). Promoting one
  // to a default is a deliberate change: edit this list with it.
  const OPT_IN: Record<string, 'error' | 'warning'> = {
    'shell/env-echo': 'warning',
    'shell/secret-printed': 'warning',
    'shell/unguarded-rm-rf': 'warning',
    'shell/crontab-mutation': 'warning',
    'tmux/input-injection': 'error',
    'ssh/one-shot': 'warning',
    'curl/require-fail': 'warning',
    'git/explicit-staging': 'error',
    'git/no-verify': 'error',
    'aws/region-required': 'error',
    'cmd/unknown-binary': 'warning',
    'style/full-width-space': 'warning',
    'expect/common-word': 'warning',
    'style/hardcoded-env': 'warning',
    'shell/shellcheck': 'warning',
    'flow/read-back': 'warning',
    'flow/read-without-verify': 'warning',
    'flow/cleanup': 'error',
    'flow/hold-release': 'error',
    'flow/restore-original': 'warning',
    'flow/sts-before-mutate': 'warning',
    'flow/wait-after-async': 'warning',
    'flow/backup-before-delete': 'warning',
    'flow/destructive-without-gate': 'warning',
    'flow/restore-after-sed': 'warning',
    'flow/chmod-600-credentials': 'warning',
    'flow/checksum-before-exec': 'warning',
    'flow/cwd-lost': 'warning',
    'flow/aws-local-session': 'warning',
    'compat/common-variables': 'warning',
    'compat/inherited-session': 'warning',
  };

  it('ships exactly these rules off', () => {
    const off = RULES.filter((r) => r.defaultSeverity === 'off').map(
      (r) => r.id,
    );
    assert.deepStrictEqual(off.sort(), Object.keys(OPT_IN).sort());
  });

  it('samaritan:all turns each on at its preset severity', () => {
    for (const [id, level] of Object.entries(OPT_IN)) {
      assert.strictEqual(BUILTIN_PRESETS['samaritan:all'][id], level, id);
    }
  });

  it('samaritan:recommended is the defaults', () => {
    assert.deepStrictEqual(BUILTIN_PRESETS['samaritan:recommended'], {});
  });
});

describe('rule descriptions render in a Markdown table', () => {
  it('never hold | inside a code span (an entity would show literally there)', () => {
    for (const rule of RULES) {
      for (const code of rule.description.match(/`[^`]*`/g) ?? []) {
        assert.ok(!code.includes('|'), `${rule.id}: ${code}`);
      }
    }
  });
});
