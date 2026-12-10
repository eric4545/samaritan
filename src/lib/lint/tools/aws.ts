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

/**
 * Options every `aws` operation accepts (AWS CLI v2 global options, and the
 * input/skeleton options every operation has). Used with `knownOptions`.
 */
export const AWS_GLOBAL_OPTIONS = [
  '--debug',
  '--endpoint-url',
  '--no-verify-ssl',
  '--no-paginate',
  '--output',
  '--query',
  '--profile',
  '--region',
  '--version',
  '--color',
  '--no-sign-request',
  '--ca-bundle',
  '--cli-read-timeout',
  '--cli-connect-timeout',
  '--cli-binary-format',
  '--no-cli-pager',
  '--cli-auto-prompt',
  '--no-cli-auto-prompt',
  '--cli-input-json',
  '--cli-input-yaml',
  '--generate-cli-skeleton',
];

/** What the CLI adds to a paginated operation. */
const PAGINATION = ['--starting-token', '--page-size', '--max-items'];

/**
 * Complete option lists, kept to read operations whose parameters have been
 * stable for years: a list that misses a new option reports a valid command,
 * so only add an operation you can check against `aws <svc> <op> help`.
 */
const AWS_KNOWN_OPTIONS = [
  { verb: 'sts get-caller-identity', options: [] },
  {
    verb: 'ec2 describe-instances',
    options: [
      '--filters',
      '--instance-ids',
      '--dry-run',
      '--no-dry-run',
      '--max-results',
      '--next-token',
      ...PAGINATION,
    ],
  },
  {
    verb: 'cloudformation describe-stacks',
    options: ['--stack-name', '--next-token', ...PAGINATION],
  },
  {
    verb: 'cloudformation describe-stack-events',
    options: ['--stack-name', '--next-token', ...PAGINATION],
  },
  {
    verb: 'ssm get-parameter',
    options: ['--name', '--with-decryption', '--no-with-decryption'],
  },
  { verb: 'secretsmanager describe-secret', options: ['--secret-id'] },
  {
    verb: 'secretsmanager get-secret-value',
    options: ['--secret-id', '--version-id', '--version-stage'],
  },
  {
    verb: 'ecs describe-services',
    options: ['--cluster', '--services', '--include'],
  },
  {
    verb: 'rds describe-db-instances',
    options: [
      '--db-instance-identifier',
      '--filters',
      '--max-records',
      '--marker',
      ...PAGINATION,
    ],
  },
];

/**
 * The status each change leaves its resource in, as `describe-*` prints it
 * (`expect/verb-token`). Entries of one family are compared.
 */
const AWS_OUTCOMES = [
  {
    family: 'cloudformation-stack',
    verb: 'cloudformation create-stack',
    tokens: ['CREATE_COMPLETE'],
  },
  {
    family: 'cloudformation-stack',
    verb: 'cloudformation update-stack',
    tokens: ['UPDATE_COMPLETE'],
  },
  {
    family: 'cloudformation-stack',
    verb: 'cloudformation delete-stack',
    tokens: ['DELETE_COMPLETE'],
  },
  {
    // Creates or updates: either status is right.
    family: 'cloudformation-stack',
    verb: 'cloudformation deploy',
    tokens: ['CREATE_COMPLETE', 'UPDATE_COMPLETE'],
  },
  {
    family: 'cloudformation-stack',
    verb: 'cloudformation rollback-stack|continue-update-rollback',
    tokens: ['ROLLBACK_COMPLETE', 'UPDATE_ROLLBACK_COMPLETE'],
  },
  {
    family: 'rds',
    verb: 'rds create-db-instance|create-db-cluster|start-db-instance|start-db-cluster|reboot-db-instance|modify-db-instance|modify-db-cluster',
    tokens: ['available'],
  },
  {
    family: 'rds',
    verb: 'rds stop-db-instance|stop-db-cluster',
    tokens: ['stopped', 'stopping'],
  },
  {
    family: 'rds',
    verb: 'rds delete-db-instance|delete-db-cluster',
    tokens: ['deleting', 'DBInstanceNotFound', 'DBClusterNotFoundFault'],
  },
  {
    family: 'elasticache',
    verb: 'elasticache create-cache-cluster|create-replication-group|modify-cache-cluster|modify-replication-group|reboot-cache-cluster',
    tokens: ['available'],
  },
  {
    family: 'elasticache',
    verb: 'elasticache delete-cache-cluster|delete-replication-group',
    tokens: [
      'deleting',
      'CacheClusterNotFound',
      'ReplicationGroupNotFoundFault',
    ],
  },
  {
    family: 'ecs-service',
    verb: 'ecs create-service|update-service',
    tokens: ['ACTIVE'],
  },
  {
    family: 'ecs-service',
    verb: 'ecs delete-service',
    tokens: ['DRAINING', 'INACTIVE'],
  },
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
  outcomes: AWS_OUTCOMES,
  knownOptions: AWS_KNOWN_OPTIONS,
  globalOptions: AWS_GLOBAL_OPTIONS,
  secretReads: [
    'secretsmanager get-secret-value',
    {
      verb: 'ssm get-parameter|get-parameters|get-parameters-by-path',
      option: '--with-decryption',
    },
  ],
};
