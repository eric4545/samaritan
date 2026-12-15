import type { ToolProfile } from './types';

/** `nginx.service` and `nginx` are one unit. */
const UNIT_NAME = '^(.+?)(?:\\.service)?$';

export const SYSTEMCTL: ToolProfile = {
  id: 'systemctl',
  binaries: ['systemctl'],
  mutating: ['start|stop|restart|reload|enable|disable|mask|kill'],
  reads: ['status|is-active|is-enabled|is-failed|show|cat|list-units'],
  pairs: [
    { family: 'hold', open: 'stop', close: 'start|restart' },
    { family: 'hold', open: 'disable', close: 'enable' },
    { family: 'hold', open: 'mask', close: 'unmask' },
  ],
  resources: [
    { verb: 'list-units', kind: 'unit' },
    { kind: 'unit', nameAt: 1, nameRest: true, namePattern: UNIT_NAME },
  ],
};

export const SERVICE: ToolProfile = {
  id: 'service',
  binaries: ['service'],
  mutating: ['* start|stop|restart|reload'],
  reads: ['* status'],
  pairs: [{ family: 'hold', open: '* stop', close: '* start|restart' }],
  resources: [{ kind: 'unit', nameAt: 0, namePattern: UNIT_NAME }],
};

/** `ID=$(amtool silence add …)` … `amtool silence expire $ID`. */
export const AMTOOL: ToolProfile = {
  id: 'amtool',
  binaries: ['amtool'],
  spec: {
    valueOptions: [
      '--alertmanager.url',
      '-c',
      '--comment',
      '-a',
      '--author',
      '-d',
      '--duration',
      '--end',
      '--start',
      '-o',
      '--output',
    ],
  },
  mutating: ['silence add|expire|import'],
  reads: ['silence query', 'alert query'],
  resources: [
    { verb: 'silence add', kind: 'silence', fromAssignment: true },
    { verb: 'silence expire', kind: 'silence', nameAt: 2, nameRest: true },
  ],
  pairs: [{ family: 'cleanup', open: 'silence add', close: 'silence expire' }],
};

export const TERRAFORM: ToolProfile = {
  id: 'terraform',
  binaries: ['terraform', 'tofu'],
  mutating: ['apply|destroy|import|taint'],
};

export const CONTAINERS: ToolProfile = {
  id: 'docker',
  binaries: ['docker', 'podman'],
  mutating: ['run|rm|stop|kill|restart|push|rmi'],
};
