import type { NormalizedCommand } from '../command-model';
import type { ToolProfile } from './types';

/** `aws <service> <operation>` → the operation, else ''. */
export function awsOperation(cmd: NormalizedCommand): string {
  return cmd.executable === 'aws' ? (cmd.operands[1] ?? '') : '';
}

/** `aws <svc> create-*` operations that are operational actions, not resources. */
export const AWS_CREATE_ALLOWLIST = [
  'create-snapshot',
  'create-snapshots',
  'create-db-snapshot',
  'create-db-cluster-snapshot',
  'create-cluster-snapshot',
  'create-backup',
  'create-tags',
  'create-application-version',
  'create-user',
  'create-login-profile',
  'create-invalidation',
  'create-image',
];

export const AWS: ToolProfile = {
  id: 'aws',
  binaries: ['aws'],
  verbDepth: 2,
  spec: {
    longTakesValue: true,
    booleanOptions: [
      '--no-cli-pager',
      '--debug',
      '--no-verify-ssl',
      '--no-paginate',
      '--no-sign-request',
      '--dry-run',
      '--no-dry-run',
      '--cli-auto-prompt',
      '--no-cli-auto-prompt',
      '--recursive',
      '--quiet',
      '--only-show-errors',
      '--no-progress',
      '--human-readable',
      '--summarize',
      '--force',
      '--delete',
      '--with-decryption',
      '--no-with-decryption',
    ],
  },
  mutating: [
    's3 cp|mv|rm|sync|mb|rb',
    // `aws <service> <verb>-…` (s3 high-level commands are listed above).
    '* create-*|delete-*|update-*|put-*|modify-*|terminate-*|start-*|stop-*|reboot-*|run-*|attach-*|detach-*|associate-*|disassociate-*|register-*|deregister-*|enable-*|disable-*|import-*|restore-*|reset-*|set-*|tag-*|untag-*|add-*|remove-*|execute-*|deploy*|invoke*|publish*|send-*|cancel-*|authorize-*|revoke-*|replace-*|promote-*|failover-*',
  ],
  backup: ['* *snapshot*|*backup*'],
  deletesData: [
    '* delete-volume|delete-db-instance|delete-db-cluster|delete-stack|delete-table|delete-file-system|delete-bucket|delete-cache-cluster|delete-replication-group',
    's3 rb',
    { verb: 's3 rm', option: '--recursive' },
  ],
  resourceOperands: { matches: '^s3://' },
  output: { options: ['--output'] },
  reads: ['* describe-*|get-*|list-*|head-*|wait', 's3 ls'],
  resources: [
    {
      // `aws <service> …`: the service is the kind, every identifier option
      // a name (`create-secret --name x` and `describe-secret --secret-id x`
      // both name `x`), and `s3://…` operands.
      kindAt: 0,
      kindPrefix: 'aws:',
      nameOptions: [
        '--name',
        '--bucket',
        '--key',
        '--function-name',
        '--service',
        '--services',
      ],
      nameOptionsMatch: '^--[a-z-]*-(names?|ids?|identifiers?|arns?|urls?)$',
      nameMatches: '^s3://',
    },
  ],
  scopeOptions: [['--region'], ['--profile'], ['--cluster']],
  pairs: [
    {
      family: 'cleanup',
      open: 'ec2 authorize-security-group-ingress',
      close: 'ec2 revoke-security-group-ingress',
    },
    {
      family: 'cleanup',
      open: 'ec2 authorize-security-group-egress',
      close: 'ec2 revoke-security-group-egress',
    },
    {
      family: 'cleanup',
      open: 'iam create-access-key',
      close: 'iam delete-access-key',
    },
    {
      family: 'hold',
      open: 'autoscaling suspend-processes',
      close: 'autoscaling resume-processes',
    },
    {
      family: 'hold',
      open: 'autoscaling enter-standby',
      close: 'autoscaling exit-standby',
    },
    {
      family: 'hold',
      open: 'elbv2 deregister-targets',
      close: 'elbv2 register-targets',
    },
  ],
  settings: [
    {
      verb: 'autoscaling update-auto-scaling-group',
      options: ['--desired-capacity', '--min-size', '--max-size'],
    },
    { verb: 'ecs update-service', options: ['--desired-count'] },
  ],
  secretReads: [
    'secretsmanager get-secret-value',
    {
      verb: 'ssm get-parameter|get-parameters|get-parameters-by-path',
      option: '--with-decryption',
    },
  ],
};
