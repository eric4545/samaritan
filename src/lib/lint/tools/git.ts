import type { ToolProfile } from './types';

export const GIT: ToolProfile = {
  id: 'git',
  binaries: ['git'],
  spec: {
    // Global options before the subcommand; their values are not operands.
    valueOptions: [
      '-C',
      '-c',
      '--git-dir',
      '--work-tree',
      '--namespace',
      '--super-prefix',
      '--config-env',
    ],
    subcommands: {
      push: {
        combineShort: true,
        valueOptions: [
          '-o',
          '--push-option',
          '--repo',
          '--receive-pack',
          '--exec',
        ],
      },
      add: { combineShort: true, valueOptions: ['--chmod'] },
      commit: {
        combineShort: true,
        valueOptions: [
          '-m',
          '-F',
          '-c',
          '-C',
          '-t',
          '--message',
          '--file',
          '--author',
          '--date',
        ],
      },
    },
    subcommandDefault: { combineShort: true },
  },
  mutating: ['push|commit|merge|rebase|reset|revert'],
  reads: ['ls-remote|log|show|rev-parse'],
  resources: [
    // `push origin HEAD:main`, `ls-remote origin main` → `main`.
    {
      verb: 'push|ls-remote',
      kind: 'ref',
      nameAt: 2,
      nameRest: true,
      namePattern: '^(?:.*:)?(?:refs/(?:heads|tags)/)?(.+)$',
    },
    // `log origin/main` → `main`; a bare `log` reads HEAD, not every ref.
    {
      verb: 'log|show|rev-parse',
      kind: 'ref',
      nameAt: 1,
      nameRest: true,
      namePattern: '^(?:[^/]+/)?(.+)$',
      defaultName: 'HEAD',
    },
  ],
};
