import type { ToolProfile } from './types';

/** Kinds whose deletion takes everything under them along. */
export const CLUSTER_SCOPED_KINDS = new Set([
  'ns',
  'namespace',
  'namespaces',
  'pv',
  'persistentvolume',
  'persistentvolumes',
  'no',
  'node',
  'nodes',
  'clusterrole',
  'clusterroles',
  'clusterrolebinding',
  'clusterrolebindings',
  'crd',
  'crds',
  'customresourcedefinition',
  'customresourcedefinitions',
  'sc',
  'storageclass',
  'storageclasses',
]);

/** kubectl kind spellings folded to one (`deploy`, `deployments` → `deployment`). */
const KUBECTL_KIND_ALIASES: Record<string, string> = {
  all: '*',
  deploy: 'deployment',
  deployments: 'deployment',
  svc: 'service',
  services: 'service',
  po: 'pod',
  pods: 'pod',
  cm: 'configmap',
  configmaps: 'configmap',
  secrets: 'secret',
  ns: 'namespace',
  namespaces: 'namespace',
  no: 'node',
  nodes: 'node',
  sts: 'statefulset',
  statefulsets: 'statefulset',
  ds: 'daemonset',
  daemonsets: 'daemonset',
  rs: 'replicaset',
  replicasets: 'replicaset',
  ing: 'ingress',
  ingresses: 'ingress',
  pvc: 'persistentvolumeclaim',
  persistentvolumeclaims: 'persistentvolumeclaim',
  pv: 'persistentvolume',
  persistentvolumes: 'persistentvolume',
  sa: 'serviceaccount',
  serviceaccounts: 'serviceaccount',
  jobs: 'job',
  cj: 'cronjob',
  cronjobs: 'cronjob',
  hpa: 'horizontalpodautoscaler',
  horizontalpodautoscalers: 'horizontalpodautoscaler',
};

export const KUBECTL: ToolProfile = {
  id: 'kubectl',
  binaries: ['kubectl', 'oc'],
  spec: {
    valueOptions: [
      '-n',
      '-o',
      '-l',
      '-f',
      '-c',
      '--context',
      '--namespace',
      '--kubeconfig',
      '--selector',
      '--output',
      '--filename',
      '--container',
    ],
  },
  mutating: [
    'apply|create|delete|patch|replace|edit|scale|annotate|label|taint|cordon|uncordon|drain|set|expose|autoscale',
    'rollout restart|undo|pause|resume',
  ],
  // `--dry-run=client|server` (and the old bare `--dry-run`) changes nothing;
  // `--dry-run=none` is a real run.
  dryRun: [{ option: '--dry-run', matches: '^(?!none$)' }],
  deletesData: [
    'delete pvc|pv|persistentvolumeclaim|persistentvolumeclaims|persistentvolume|persistentvolumes|statefulset|statefulsets|sts',
  ],
  resourceOperands: { index: 2 },
  output: { options: ['-o', '--output'] },
  reads: ['get|describe|wait', 'rollout status|history'],
  resources: [
    // `create secret generic web-db`, `create service clusterip web`.
    { verb: 'create secret|service *', kindAt: 1, nameAt: 3 },
    { verb: 'rollout|set *', kindAt: 2 },
    { verb: 'cordon|uncordon|drain', kind: 'node', nameAt: 1, nameRest: true },
    { verb: 'run', kind: 'pod', nameAt: 1 },
    {
      verb: 'get|describe|wait|create|delete|scale|patch|replace|edit|label|annotate|expose|autoscale',
      kindAt: 1,
    },
  ],
  scopeOptions: [['-n', '--namespace'], ['--context'], ['--kubeconfig']],
  kindAliases: KUBECTL_KIND_ALIASES,
  pairs: [
    { family: 'hold', open: 'cordon|drain', close: 'uncordon' },
    { family: 'hold', open: 'rollout pause', close: 'rollout resume' },
    // A debug pod started without `--rm` stays until someone deletes it.
    {
      family: 'cleanup',
      open: { verb: 'run', withoutOption: '--rm' },
      close: 'delete',
    },
    // A port-forward sent to the background keeps the port open.
    {
      family: 'cleanup',
      open: { verb: 'port-forward', background: true },
      close: '',
      closeBinaries: ['kill', 'pkill'],
    },
  ],
  settings: [
    { verb: 'scale', options: ['--replicas'] },
    { verb: 'set image|env', operandPattern: '^([A-Za-z_][\\w.-]*)=(.*)$' },
  ],
  // `-o yaml|json|jsonpath|go-template` prints the data; the table and
  // `-o name` / `-o wide` do not.
  secretReads: [
    {
      verb: 'get secret|secrets',
      option: '-o',
      matches: '^=?(json|yaml|jsonpath|go-template|template)',
    },
    {
      verb: 'get secret|secrets',
      option: '--output',
      matches: '^=?(json|yaml|jsonpath|go-template|template)',
    },
  ],
};

export const HELM: ToolProfile = {
  id: 'helm',
  binaries: ['helm'],
  spec: {
    valueOptions: [
      '-n',
      '--namespace',
      '-f',
      '--values',
      '--set',
      '--set-string',
      '--set-file',
      '--version',
      '--kube-context',
      '--kubeconfig',
      '--timeout',
      '--repo',
      '-o',
      '--output',
      '--revision',
    ],
  },
  mutating: ['install|upgrade|uninstall|delete|rollback'],
  reads: ['status|history|list|ls', 'get *'],
  resources: [
    { verb: 'get *', kind: 'release', nameAt: 2 },
    {
      verb: 'install|upgrade|uninstall|delete|rollback|status|history',
      kind: 'release',
      nameAt: 1,
    },
    { verb: 'list|ls', kind: 'release' },
  ],
  scopeOptions: [['-n', '--namespace'], ['--kube-context']],
};

export const VELERO: ToolProfile = {
  id: 'velero',
  binaries: ['velero'],
  backup: ['backup'],
};
