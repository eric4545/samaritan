import type { ToolProfile } from './types';

/** `nginx.service` and `nginx` are one unit. */
const UNIT_NAME = '^(.+?)(?:\\.service)?$';

export const SYSTEMCTL: ToolProfile = {
  id: 'systemctl',
  binaries: ['systemctl'],
  mutating: ['start|stop|restart|reload|enable|disable|mask|kill'],
  reads: ['status|is-active|is-enabled|is-failed|show|cat|list-units'],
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
  resources: [{ kind: 'unit', nameAt: 0, namePattern: UNIT_NAME }],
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
