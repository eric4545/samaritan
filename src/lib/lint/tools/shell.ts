import type { ToolProfile } from './types';

/** Programs that change state whatever their arguments. */
export const FILE_AND_PROCESS: ToolProfile = {
  id: 'coreutils',
  binaries: [
    'rm',
    'rmdir',
    'mv',
    'truncate',
    'chmod',
    'chown',
    'dd',
    'kill',
    'pkill',
    'killall',
    'reboot',
    'shutdown',
  ],
  mutating: [''],
};

/** `mv`, `chmod`, …: the paths they change can be read back. */
export const FILE_CHANGES: ToolProfile = {
  id: 'file-changes',
  binaries: ['mv', 'truncate'],
  resources: [{ kind: 'path', nameAt: 0, nameRest: true }],
};

/** `chmod 600 f`, `chown app:app f`: the first operand is the mode/owner. */
export const FILE_MODES: ToolProfile = {
  id: 'file-modes',
  binaries: ['chmod', 'chown'],
  spec: { combineShort: true },
  resources: [{ kind: 'path', nameAt: 1, nameRest: true }],
};

export const RM: ToolProfile = {
  id: 'rm',
  binaries: ['rm', 'rmdir'],
  spec: { combineShort: true },
  // Removing a file needs no read-back; it is what closes a cleanup pair.
  readBackExempt: [''],
  resources: [{ kind: 'path', nameAt: 0, nameRest: true }],
};

/** `TMP=$(mktemp -d)`: a temporary path the run must remove. */
export const MKTEMP: ToolProfile = {
  id: 'mktemp',
  binaries: ['mktemp'],
  resources: [{ kind: 'path', fromAssignment: true }],
  pairs: [
    {
      family: 'cleanup',
      open: '',
      close: '',
      closeBinaries: ['rm', 'rmdir'],
    },
  ],
};

/** Programs that read the files they are given. */
export const FILE_READS: ToolProfile = {
  id: 'file-reads',
  binaries: [
    'ls',
    'cat',
    'head',
    'tail',
    'less',
    'stat',
    'file',
    'diff',
    'cmp',
    'test',
    '[',
    'sha256sum',
    'sha1sum',
    'sha512sum',
    'md5sum',
    'shasum',
  ],
  reads: [''],
  resources: [{ kind: 'path', nameAt: 0, nameRest: true }],
};

/**
 * Programs that print the content of the files they name: a secret file
 * read with one lands in the pane, the evidence and report.md
 * (`shell/secret-printed`). `ls`, `stat`, `test` and the digests read a
 * file without printing it, so they are not here.
 */
export const FILE_PRINTERS: ToolProfile = {
  id: 'file-printers',
  binaries: [
    'cat',
    'tac',
    'head',
    'tail',
    'less',
    'more',
    'nl',
    'strings',
    'xxd',
    'od',
    'hexdump',
    'base64',
  ],
  showsContent: [''],
  resources: [{ kind: 'path', nameAt: 0, nameRest: true }],
};

/** `head -n 5 file`: the count is not a path. */
export const HEAD_TAIL: ToolProfile = {
  id: 'head-tail',
  binaries: ['head', 'tail'],
  spec: { valueOptions: ['-n', '-c', '--lines', '--bytes'] },
};

/** `grep pattern file`: the pattern is the first operand unless `-e` gives it. */
export const GREP: ToolProfile = {
  id: 'grep',
  binaries: ['grep', 'egrep', 'fgrep'],
  spec: {
    valueOptions: ['-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file'],
  },
  reads: [''],
  resources: [
    { verb: { option: '-e' }, kind: 'path', nameAt: 0, nameRest: true },
    { verb: { option: '--regexp' }, kind: 'path', nameAt: 0, nameRest: true },
    { kind: 'path', nameAt: 1, nameRest: true },
  ],
  // Prints the matching lines of the files it names.
  showsContent: [''],
  hidesInput: [
    { option: '-q' },
    { option: '--quiet' },
    { option: '-c' },
    { option: '--count' },
    { option: '-l' },
    { option: '--files-with-matches' },
    { option: '-L' },
    { option: '--files-without-match' },
  ],
};

/** Digests and counters: what is piped in is not printed. */
export const DIGESTS: ToolProfile = {
  id: 'digests',
  binaries: [
    'sha256sum',
    'sha1sum',
    'sha512sum',
    'md5sum',
    'shasum',
    'b2sum',
    'cksum',
    'wc',
  ],
  hidesInput: [''],
};

export const CRONTAB: ToolProfile = {
  id: 'crontab',
  binaries: ['crontab'],
  // `crontab -r`, or `crontab <file>` / `crontab -` (replace).
  mutating: [{ option: '-r' }, '*'],
  backup: [{ option: '-l', redirect: true }],
  reads: [{ option: '-l' }],
  // The table as a whole: `crontab -l` shows what `crontab my.cron` set.
  resources: [{ kind: 'crontab' }],
  // `crontab -r` stops every job until a table is installed again.
  pairs: [{ family: 'hold', open: { option: '-r' }, close: '*' }],
};

export const SED: ToolProfile = {
  id: 'sed',
  binaries: ['sed'],
  spec: { valueOptions: ['-e', '-f'], attachedValueOnly: ['-i'] },
  mutating: [{ option: '-i' }, { option: '--in-place' }],
  resources: [
    // The script is the first operand unless `-e` / `-f` gives it.
    { verb: { option: '-e' }, kind: 'path', nameAt: 0, nameRest: true },
    { verb: { option: '-f' }, kind: 'path', nameAt: 0, nameRest: true },
    { kind: 'path', nameAt: 1, nameRest: true },
  ],
};

/**
 * Shell builtins that print, test or set a shell variable and change nothing
 * outside the shell: `flow/duplicate-command` looks past them (`echo
 * "${NAME:?}"` after a derivation). `sleep` is not here: time passing can
 * change what a read shows.
 */
export const SHELL_OUTPUT: ToolProfile = {
  id: 'shell-output',
  binaries: [
    'echo',
    'printf',
    'true',
    'false',
    ':',
    'export',
    'local',
    'declare',
    'readonly',
    'typeset',
  ],
  inert: [''],
};

export const SET: ToolProfile = {
  id: 'set',
  binaries: ['set'],
  spec: { valueOptions: ['-o'], combineShort: true },
};

/**
 * The `read` builtin. `-p` prints a prompt and `-s` reads without echo
 * (a password): both wait for a person at the terminal. A bare `read`
 * (`while read -r line`) usually reads a file or a pipe and is left out.
 */
export const READ: ToolProfile = {
  id: 'read',
  binaries: ['read'],
  verbDepth: 0,
  spec: {
    valueOptions: ['-p', '-a', '-d', '-i', '-n', '-N', '-t', '-u'],
    combineShort: true,
  },
  prompts: [{ option: '-p' }, { option: '-s' }],
};

export const SHELLS: ToolProfile = {
  id: 'shells',
  binaries: ['bash', 'sh', 'zsh', 'dash'],
  spec: { valueOptions: ['-c', '-o', '-O'], combineShort: false },
};

export const SSH: ToolProfile = {
  id: 'ssh',
  binaries: ['ssh'],
  spec: {
    valueOptions: [
      '-p',
      '-i',
      '-l',
      '-o',
      '-F',
      '-J',
      '-L',
      '-R',
      '-D',
      '-b',
      '-c',
      '-E',
      '-e',
      '-I',
      '-m',
      '-O',
      '-Q',
      '-S',
      '-W',
      '-w',
      '-B',
    ],
    combineShort: true,
  },
};

export const CURL: ToolProfile = {
  id: 'curl',
  binaries: ['curl'],
  spec: {
    combineShort: true,
    valueOptions: [
      '-o',
      '-X',
      '-H',
      '-d',
      '-u',
      '-A',
      '-e',
      '-w',
      '-m',
      '-T',
      '-F',
      '-b',
      '-c',
      '-x',
      '-K',
      '-E',
      '-r',
      '-C',
      '-y',
      '-Y',
      '-z',
      '--output',
      '--request',
      '--header',
      '--data',
      '--data-raw',
      '--data-binary',
      '--user',
      '--user-agent',
      '--write-out',
      '--max-time',
      '--connect-timeout',
      '--retry',
      '--upload-file',
      '--form',
      '--cookie',
      '--proxy',
      '--cacert',
      '--cert',
      '--key',
    ],
  },
};

export const WGET: ToolProfile = {
  id: 'wget',
  binaries: ['wget'],
  spec: { valueOptions: ['-O', '-o', '-P', '--output-document'] },
};

export const JQ: ToolProfile = {
  id: 'jq',
  binaries: ['jq'],
  // A filter: prints what it was given, changes nothing.
  inert: [''],
  output: { default: 'json', textOptions: ['-r', '--raw-output', '-j'] },
};
