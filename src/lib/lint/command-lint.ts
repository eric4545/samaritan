import type { Step } from '../../models/operation';
import {
  describeCommand,
  editDistance,
  globMatches,
  redirectsStdout,
  shellVarsIn,
  trapParts,
} from './classify';
import {
  compilePattern,
  hasOption,
  loopMatches,
  matchesPattern,
  type NormalizedCommand,
  normalizeCommand,
  parseCommands,
  patternError,
} from './command-model';
import { LOOP_SELECTOR, type LoopSelector, STRING_LIST } from './config';
import {
  type CommandRule,
  type CommandRuleContext,
  commandHit,
  OUTPUT_CHECKS,
  type RuleHit,
  stepAt,
  stepOrBase,
} from './rule-types';
import { parseShell } from './shell-lexer';
import { AWS_CREATE_ALLOWLIST, awsOperation } from './tools/aws';
import { MYSQL_FAMILY } from './tools/databases';
import { CLUSTER_SCOPED_KINDS } from './tools/kubernetes';
import type { ToolRegistry } from './tools/registry';
import { resolveTmuxCommand, TMUX_INPUT, TMUX_KILL } from './tools/tmux';

// ── shell ───────────────────────────────────────────────────────────────────

const exitVerbs: CommandRule = {
  kind: 'command',
  id: 'shell/exit-verbs',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    '`exit`, `logout` or `exec <cmd>` in an inline command ends the operation shell (the pane the operator works in). Scripts run in a child shell and are not checked.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      if (cmd.context !== 'top') continue;
      if (cmd.executable === 'exit' || cmd.executable === 'logout') {
        hits.push(
          commandHit(
            ctx,
            cmd,
            `\`${cmd.executable}\` ends the operation shell; fail with a non-zero command (\`false\`) or move the logic into a \`script:\``,
          ),
        );
      } else if (cmd.wrappers.includes('exec') && cmd.executable) {
        hits.push(
          commandHit(
            ctx,
            cmd,
            `\`exec ${cmd.executable}\` replaces the operation shell; when it ends, the pane's shell is gone`,
          ),
        );
      }
    }
    return hits;
  },
};

const errexit: CommandRule = {
  kind: 'command',
  id: 'shell/errexit',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    '`set -e` / `set -u` / `set -o errexit` / `set -o nounset` / `trap … EXIT` in an inline command stay on in the operation shell for every later step.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      if (cmd.context !== 'top') continue;
      if (cmd.executable === 'set') {
        const on = new Set<string>();
        for (const o of cmd.options) {
          if (o.name === '-e') on.add('-e');
          if (o.name === '-u') on.add('-u');
          if (
            o.name === '-o' &&
            (o.value === 'errexit' || o.value === 'nounset')
          )
            on.add(`-o ${o.value}`);
        }
        if (on.size > 0) {
          hits.push(
            commandHit(
              ctx,
              cmd,
              `\`set ${[...on].join(' ')}\` stays on in the operation shell; with errexit a failing command in a later step closes it. Check the status in the command (\`cmd || …\`) or use a \`script:\``,
            ),
          );
        }
      }
      if (
        trapParts(cmd)?.signals.some((s) =>
          ['EXIT', '0', 'SIGEXIT'].includes(s),
        )
      ) {
        hits.push(
          commandHit(
            ctx,
            cmd,
            '`trap … EXIT` stays set in the operation shell and runs when that shell exits, not when this step ends',
          ),
        );
      }
    }
    return hits;
  },
};

const argvValueExposure: CommandRule = {
  kind: 'command',
  id: 'shell/password-on-cmdline',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A password on the command line (`--password=<value>`, `mysql -p<value>`). A bare `-p` / `--password` prompts and does not fire.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      const shown = cmd.options.find(
        (o) =>
          (o.name === '--password' && o.value) ||
          (o.name === '-p' && o.value && MYSQL_FAMILY.has(cmd.executable)),
      );
      if (!shown) continue;
      const form = shown.name === '-p' ? '-p<value>' : '--password=<value>';
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`${cmd.executable} ${form}\` puts the password in the process list, shell history and the run's captured output; let the tool prompt or read it from a file`,
        ),
      );
    }
    return hits;
  },
};

const envEcho: CommandRule = {
  kind: 'command',
  id: 'shell/env-echo',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`env`, `printenv`, `set` or `export -p` printing every variable (secrets included) into the pane and the run evidence.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      const all =
        (cmd.executable === 'env' &&
          cmd.operands.length === 0 &&
          cmd.assignments.length === 0) ||
        (cmd.executable === 'printenv' && cmd.operands.length === 0) ||
        (cmd.executable === 'set' &&
          cmd.options.length === 0 &&
          cmd.operands.length === 0) ||
        (cmd.executable === 'export' && hasOption(cmd, '-p')) ||
        (cmd.executable === 'declare' && hasOption(cmd, '-x'));
      // `env` alone is unwrapped as a wrapper with nothing after it.
      const bareEnv =
        cmd.executable === '' &&
        cmd.wrappers[cmd.wrappers.length - 1] === 'env' &&
        cmd.assignments.length === 0;
      if (!all && !bareEnv) continue;
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`${cmd.executable || 'env'}${cmd.options[0] ? ` ${cmd.options[0].name}` : ''}\` prints every variable, secrets included, into the pane and the captured evidence; print the one you need`,
        ),
      );
    }
    return hits;
  },
};

/**
 * Files `shell/secret-printed` treats as secret when a program prints them.
 * Kept generic: no `*.pem` (public certificates are `.pem` too). A team adds
 * or drops patterns with the rule's options.
 */
export const DEFAULT_SECRET_PATHS = [
  '*credentials*',
  '*secret*',
  '.env',
  '*.env',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.jks',
  'id_rsa',
  'id_dsa',
  'id_ecdsa',
  'id_ed25519',
  '.netrc',
  '.pgpass',
  '.my.cnf',
  '/etc/shadow',
];

interface SecretPathOptions {
  paths?: string[];
  ignore_paths?: string[];
  default_paths?: boolean;
}

/** The first file `cmd` prints that matches a secret path pattern. */
function secretFilePrinted(
  cmd: NormalizedCommand,
  tools: ToolRegistry,
  options: SecretPathOptions,
): { file: string; pattern: string } | undefined {
  if (!tools.showsContent(cmd)) return undefined;
  const key = tools.resourceKey(cmd);
  const files = [
    ...(key?.kind === 'path' ? key.names : []),
    // `cat < creds.env`
    ...cmd.redirects.filter((r) => /^\d*<$/.test(r.op)).map((r) => r.target),
  ];
  if (files.length === 0) return undefined;
  const patterns = [
    ...(options.default_paths === false ? [] : DEFAULT_SECRET_PATHS),
    ...(options.paths ?? []),
  ];
  const ignored = options.ignore_paths ?? [];
  for (const file of files) {
    if (ignored.some((g) => globMatches(g, file))) continue;
    const pattern = patterns.find((g) => globMatches(g, file));
    if (pattern) return { file, pattern };
  }
  return undefined;
}

const secretPrinted: CommandRule = {
  kind: 'command',
  id: 'shell/secret-printed',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    "A command that prints a secret: it reads a secret's value (`aws secretsmanager get-secret-value`, `aws ssm get-parameter --with-decryption`, `kubectl get secret -o yaml`), or it prints a file whose path looks secret (`cat /etc/app/credentials.env`, `head id_rsa`; patterns in the rule's options). The value lands in the pane, the captured evidence and `report.md`. Pipe it into a digest (`sha256sum`) or `grep -q` to compare it, capture it with `$( … )`, or read the metadata instead (`describe-secret`, `ls -l`).",
  options: {
    schema: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: STRING_LIST,
          ignore_paths: STRING_LIST,
          default_paths: { type: 'boolean' },
        },
      },
    },
    description: `\`{ paths, ignore_paths, default_paths }\`. \`paths\`: more file globs that count as secret, added to the defaults (${DEFAULT_SECRET_PATHS.map((p) => `\`${p}\``).join(', ')}). \`ignore_paths\`: globs that never count (\`/etc/ssl/certs/*\`). \`default_paths: false\` drops the defaults. A glob without \`/\` matches the file name, \`**\` spans directories, case is ignored.`,
  },
  check(ctx) {
    const options = (ctx.options[0] ?? {}) as SecretPathOptions;
    const hits: RuleHit[] = [];
    ctx.commands.forEach((cmd, k) => {
      const secretRead = ctx.tools.isSecretRead(cmd);
      const file = secretRead
        ? undefined
        : secretFilePrinted(cmd, ctx.tools, options);
      if (!secretRead && !file) return;
      // `X=$(…)` keeps the value in a variable.
      if (cmd.context === 'substitution') return;
      const pipeline = [cmd];
      for (const next of ctx.commands.slice(k + 1)) {
        if (next.prefix !== '|' || next.context !== cmd.context) break;
        pipeline.push(next);
      }
      // Stage 0 hiding its own input (`grep -q`) is in `showsContent`.
      const hidden = pipeline.some(
        (stage, i) =>
          redirectsStdout(stage) || (i > 0 && ctx.tools.hidesInput(stage)),
      );
      if (hidden) return;
      hits.push(
        commandHit(
          ctx,
          cmd,
          file
            ? `\`${describeCommand(cmd, ctx.tools)}\` prints \`${file.file}\` (matches secret path \`${file.pattern}\`) into the pane, the evidence and report.md; compare a digest (\`sha256sum ${file.file}\`), test for a key without printing it (\`grep -q\`), or check the file's metadata (\`ls -l\`)`
            : `\`${describeCommand(cmd, ctx.tools)}\` prints the secret's value into the pane, the evidence and report.md; pipe it into a digest (\`| sha256sum\`) to compare it, or read its metadata instead`,
        ),
      );
    });
    return hits;
  },
};

const unguardedRmRf: CommandRule = {
  kind: 'command',
  id: 'shell/unguarded-rm-rf',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`rm -rf` on a path built from a shell variable with no guard: no `${VAR:?}` and no `[ -n "$VAR" ] &&` (or `test -n`, `[ -d … ]`) right before it.',
  check(ctx) {
    const hits: RuleHit[] = [];
    ctx.commands.forEach((cmd, k) => {
      if (cmd.executable !== 'rm') return;
      const recursive =
        hasOption(cmd, '-r') ||
        hasOption(cmd, '-R') ||
        hasOption(cmd, '--recursive');
      const force = hasOption(cmd, '-f') || hasOption(cmd, '--force');
      if (!recursive || !force) return;
      const prev = ctx.commands[k - 1];
      for (const operand of cmd.operands) {
        if (/\$\{\w+:\?/.test(operand)) continue;
        for (const name of shellVarsIn(operand, ctx.declaredVariables)) {
          const guarded =
            cmd.prefix === '&&' &&
            prev !== undefined &&
            ['[', '[[', 'test'].includes(prev.executable) &&
            [...prev.operands, ...prev.options.map((o) => o.value ?? '')].some(
              (w) => w.includes(name),
            );
          if (guarded) continue;
          hits.push(
            commandHit(
              ctx,
              cmd,
              `\`rm -rf ${operand}\`: if \`${name}\` is empty or unset this deletes from the wrong place; guard it (\`\${${name}:?}\` or \`[ -n "$${name}" ] &&\`)`,
            ),
          );
        }
      }
    });
    return hits;
  },
};

// ── tmux ────────────────────────────────────────────────────────────────────

/** Every tmux command in one invocation (`tmux a \; b`). */
function tmuxCommands(
  cmd: NormalizedCommand,
): { written: string; resolved: string }[] {
  if (cmd.executable !== 'tmux') return [];
  const heads = [cmd.operands[0]];
  cmd.operands.forEach((w, k) => {
    if (w === ';' && cmd.operands[k + 1]) heads.push(cmd.operands[k + 1]);
  });
  return heads.flatMap((head) => {
    const resolved = head ? resolveTmuxCommand(head) : undefined;
    return resolved ? [{ written: head, resolved }] : [];
  });
}

const tmuxKill: CommandRule = {
  kind: 'command',
  id: 'tmux/kill-commands',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    "`tmux kill-server`, `kill-session`, `kill-window`, `kill-pane`, `detach-client`, their aliases (`killp`, `killw`, `detach`) and unique abbreviations can close the operator's own pane or session.",
  check(ctx) {
    return ctx.commands.flatMap((cmd) =>
      tmuxCommands(cmd)
        .filter((c) => TMUX_KILL.has(c.resolved))
        .map((c) =>
          commandHit(
            ctx,
            cmd,
            `\`tmux ${c.resolved}\`${c.written === c.resolved ? '' : ` (written \`${c.written}\`)`} can close the operator's own pane or session`,
          ),
        ),
    );
  },
};

const tmuxInput: CommandRule = {
  kind: 'command',
  id: 'tmux/input-injection',
  tier: 1,
  defaultSeverity: 'off',
  presetSeverity: 'error',
  inValidate: 'warning',
  description:
    '`tmux send-keys`, `set-buffer`, `paste-buffer`, `load-buffer` (and aliases): typing into panes from a step bypasses the sidecar, which is the only input path the run records.',
  check(ctx) {
    return ctx.commands.flatMap((cmd) =>
      tmuxCommands(cmd)
        .filter((c) => TMUX_INPUT.has(c.resolved))
        .map((c) =>
          commandHit(
            ctx,
            cmd,
            `\`tmux ${c.resolved}\` types into a pane outside the sidecar; the run does not record it. Let the operator paste with [p]`,
          ),
        ),
    );
  },
};

// ── interactive prompts ─────────────────────────────────────────────────────

/** Stdin comes from a pipe, a file or a here-doc, not from the terminal. */
const stdinNotTerminal = (cmd: NormalizedCommand): boolean =>
  cmd.prefix === '|' ||
  cmd.redirects.some((r) => /^0?<(?!>)/.test(r.op) || r.op === '<&');

/** The script a shell runs with `-c` (`bash -c 'read -p …'`), parsed. */
function shellScript(
  cmd: NormalizedCommand,
  tools: ToolRegistry,
): NormalizedCommand[] {
  if (tools.profile(cmd.executable)?.id !== 'shells') return [];
  const script = cmd.options.find((o) => o.name === '-c')?.value;
  return script ? parseCommands(script, tools.specOf).commands : [];
}

const interactivePrompt: CommandRule = {
  kind: 'command',
  id: 'shell/interactive-prompt',
  tier: 2,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A command that stops for an answer typed on the terminal (`read -p`, `read -s`, also inside `bash -c`), with stdin not redirected or piped. The sidecar cannot answer it, so the operator types into the pane and the run does not record the answer. A team lists its own prompting tools with `prompts` in `lint.tools`.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      const prompting = [cmd, ...shellScript(cmd, ctx.tools)].find(
        (c) => ctx.tools.holdsPrompt(c) && !stdinNotTerminal(c),
      );
      if (!prompting || stdinNotTerminal(cmd)) continue;
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`${describeCommand(prompting, ctx.tools)}\` waits for an answer typed on the terminal; the sidecar cannot answer it and the run does not record what is typed. Pass the answer as an argument or flag, or feed stdin (\`<<< yes\`)`,
        ),
      );
    }
    return hits;
  },
};

// ── ssh / curl ──────────────────────────────────────────────────────────────

const sshOneShot: CommandRule = {
  kind: 'command',
  id: 'ssh/one-shot',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    "`ssh host 'cmd'`: the remote command runs outside the operation's sessions, so its pane, capture and evidence are not the session's. Declare a `sessions:` entry with `host:` instead.",
  check(ctx) {
    return ctx.commands
      .filter((cmd) => cmd.executable === 'ssh' && cmd.operands.length > 1)
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          `\`ssh ${cmd.operands[0]} '…'\` runs a one-shot remote command outside the declared sessions; use a \`sessions:\` entry with \`host:\` and \`session:\` on the step`,
        ),
      );
  },
};

const curlFail: CommandRule = {
  kind: 'command',
  id: 'curl/require-fail',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`curl` without `-f` / `--fail` / `--fail-with-body` exits 0 on an HTTP 4xx/5xx, so the step looks fine.',
  check(ctx) {
    return ctx.commands
      .filter(
        (cmd) =>
          cmd.executable === 'curl' &&
          !['-f', '--fail', '--fail-with-body'].some((f) => hasOption(cmd, f)),
      )
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          '`curl` without `--fail` exits 0 on HTTP errors (404, 500); the step passes on an error page',
        ),
      );
  },
};

// ── git ─────────────────────────────────────────────────────────────────────

function nestedCommandText(cmd: NormalizedCommand): string | undefined {
  if (['bash', 'sh', 'zsh', 'dash'].includes(cmd.executable)) {
    return cmd.options.find((o) => o.name === '-c')?.value;
  }
  if (cmd.executable === 'ssh' && cmd.operands.length > 1) {
    return cmd.operands.slice(1).join(' ');
  }
  if (cmd.executable === 'eval') return cmd.operands.join(' ');
  return undefined;
}

/** Protected branches a `git push` would update, or [] when none. */
export function protectedPushTargets(
  cmd: NormalizedCommand,
  protectedBranches: readonly string[],
): string[] {
  if (cmd.executable !== 'git' || cmd.operands[0] !== 'push') return [];
  if (hasOption(cmd, '--all') || hasOption(cmd, '--mirror')) {
    return [...protectedBranches];
  }
  // push <remote> <refspec>…; one operand alone is the remote.
  const hits: string[] = [];
  for (const raw of cmd.operands.slice(2)) {
    const spec = raw.startsWith('+') ? raw.slice(1) : raw;
    const colon = spec.lastIndexOf(':');
    let dst = colon === -1 ? spec : spec.slice(colon + 1);
    if (dst.includes('$')) continue; // interpolated: not resolved, by design
    if (dst.startsWith('refs/heads/')) dst = dst.slice('refs/heads/'.length);
    else if (dst.startsWith('refs/')) continue;
    if (protectedBranches.includes(dst)) hits.push(dst);
  }
  return hits;
}

const protectedPush: CommandRule = {
  kind: 'command',
  id: 'git/protected-push',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A `git push` whose refspec destination is a protected branch (`lint.protected_branches`, default main/master), or `--all` / `--mirror`. Also checked one level inside `bash -c`, `ssh host …` and `eval`. Interpolated destinations (`HEAD:${TARGET}`) are not resolved.',
  check(ctx) {
    const hits: RuleHit[] = [];
    const branches = ctx.config.protected_branches;
    const visit = (cmd: NormalizedCommand, line: number, via?: string) => {
      const targets = protectedPushTargets(cmd, branches);
      if (targets.length === 0) return;
      const flag = hasOption(cmd, '--all')
        ? '--all'
        : hasOption(cmd, '--mirror')
          ? '--mirror'
          : undefined;
      const how = flag
        ? `\`git push ${flag}\` also pushes protected branches (${targets.join(', ')})`
        : `\`git push\` targets protected branch${targets.length > 1 ? 'es' : ''} ${targets.map((t) => `'${t}'`).join(', ')}`;
      hits.push(
        commandHit(ctx, { line }, `${how}${via ? ` (inside \`${via}\`)` : ''}`),
      );
    };
    for (const cmd of ctx.commands) {
      visit(cmd, cmd.line);
      const inner = nestedCommandText(cmd);
      if (!inner) continue;
      for (const nested of parseShell(inner).commands) {
        visit(
          normalizeCommand(nested, ctx.tools.specOf),
          cmd.line,
          cmd.executable,
        );
      }
    }
    return hits;
  },
};

const explicitStaging: CommandRule = {
  kind: 'command',
  id: 'git/explicit-staging',
  tier: 1,
  defaultSeverity: 'off',
  presetSeverity: 'error',
  inValidate: 'warning',
  description:
    '`git add -A` / `--all` / `.` / `<dir>/`: stages everything under it, including files nobody meant to commit.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      if (cmd.executable !== 'git' || cmd.operands[0] !== 'add') continue;
      const broad = [
        ...(hasOption(cmd, '-A') ? ['-A'] : []),
        ...(hasOption(cmd, '--all') ? ['--all'] : []),
        ...cmd.operands
          .slice(1)
          .filter((w) => w === '.' || w === '*' || w.endsWith('/')),
      ];
      if (broad.length === 0) continue;
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`git add ${broad.join(' ')}\` stages everything under it; name the files`,
        ),
      );
    }
    return hits;
  },
};

const noVerify: CommandRule = {
  kind: 'command',
  id: 'git/no-verify',
  tier: 1,
  defaultSeverity: 'off',
  presetSeverity: 'error',
  inValidate: 'warning',
  description:
    '`git … --no-verify` (or `git commit -n`) skips the repository hooks (secret scanning, lint).',
  check(ctx) {
    return ctx.commands
      .filter(
        (cmd) =>
          cmd.executable === 'git' &&
          (hasOption(cmd, '--no-verify') ||
            (cmd.operands[0] === 'commit' && hasOption(cmd, '-n'))),
      )
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          `\`git ${cmd.operands[0]} --no-verify\` skips the repository's hooks`,
        ),
      );
  },
};

// ── aws / kubectl ───────────────────────────────────────────────────────────

const awsNoPager: CommandRule = {
  kind: 'command',
  id: 'aws/no-pager',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'An `aws` command without `--no-cli-pager` (and no `AWS_PAGER=""`) opens a pager in the pane and waits for a key.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      if (cmd.executable !== 'aws' || cmd.operands.length === 0) continue;
      if (['configure', 'help'].includes(cmd.operands[0])) continue;
      if (hasOption(cmd, '--no-cli-pager')) continue;
      if (cmd.assignments.some((a) => a.name === 'AWS_PAGER' && a.value === ''))
        continue;
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`aws ${cmd.operands.slice(0, 2).join(' ')}\` without \`--no-cli-pager\` opens a pager in the pane and waits for \`q\``,
        ),
      );
    }
    return hits;
  },
};

const awsMaxResults: CommandRule = {
  kind: 'command',
  id: 'aws/max-results',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    '`aws … --max-results` returns one page: the step sees only the first N items and the check passes on a partial list.',
  check(ctx) {
    return ctx.commands
      .filter(
        (cmd) => cmd.executable === 'aws' && hasOption(cmd, '--max-results'),
      )
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          '`--max-results` returns one page only; the step sees a partial list',
        ),
      );
  },
};

const awsRegion: CommandRule = {
  kind: 'command',
  id: 'aws/region-required',
  tier: 1,
  defaultSeverity: 'off',
  presetSeverity: 'error',
  inValidate: 'warning',
  description:
    'An `aws` command without `--region` (or an `AWS_REGION=` / `AWS_DEFAULT_REGION=` assignment) runs in whatever region the shell has configured.',
  check(ctx) {
    return ctx.commands
      .filter(
        (cmd) =>
          cmd.executable === 'aws' &&
          cmd.operands.length > 0 &&
          !['configure', 'help'].includes(cmd.operands[0]) &&
          !hasOption(cmd, '--region') &&
          !cmd.assignments.some((a) =>
            ['AWS_REGION', 'AWS_DEFAULT_REGION'].includes(a.name),
          ),
      )
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          `\`aws ${cmd.operands.slice(0, 2).join(' ')}\` without \`--region\` uses the shell's configured region`,
        ),
      );
  },
};

const awsCreateManaged: CommandRule = {
  kind: 'command',
  id: 'aws/cli-create-managed',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    '`aws <service> create-*` outside the operational-action allowlist (snapshots, tags, backups, application versions, human IAM users; `lint.aws_create_allowlist` adds more). CloudFormation itself is exempt. Whether the resource belongs in infrastructure code is a review call.',
  check(ctx) {
    const allow = new Set([
      ...AWS_CREATE_ALLOWLIST,
      ...ctx.config.aws_create_allowlist,
    ]);
    return ctx.commands
      .filter((cmd) => {
        const op = awsOperation(cmd);
        return (
          op.startsWith('create-') &&
          cmd.operands[0] !== 'cloudformation' &&
          !allow.has(op)
        );
      })
      .map((cmd) =>
        commandHit(
          ctx,
          cmd,
          `\`aws ${cmd.operands[0]} ${awsOperation(cmd)}\` creates a resource by hand, outside infrastructure code; allowlisted operational creates are listed in \`lint.aws_create_allowlist\``,
        ),
      );
  },
};

const kubectlDeleteClusterScoped: CommandRule = {
  kind: 'command',
  id: 'kubectl/delete-ns',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`kubectl delete` of a cluster-scoped kind (namespace, persistent volume, node, cluster role, CRD, storage class): it takes everything under it along.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      if (
        !['kubectl', 'oc'].includes(cmd.executable) ||
        cmd.operands[0] !== 'delete'
      )
        continue;
      const kinds = (cmd.operands[1] ?? '')
        .split(',')
        .map((k) => k.split('/')[0].split('.')[0].toLowerCase());
      const hit = kinds.find((k) => CLUSTER_SCOPED_KINDS.has(k));
      if (!hit) continue;
      hits.push(
        commandHit(
          ctx,
          cmd,
          `\`kubectl delete ${cmd.operands[1]}\` deletes a cluster-scoped object and everything that depends on it`,
        ),
      );
    }
    return hits;
  },
};

// ── variables, style, data lists ────────────────────────────────────────────

const COLON_EXPANSION = /\$\{([A-Za-z_][A-Za-z0-9_]*):[?\-=+]/g;

const colonUnresolved: CommandRule = {
  kind: 'command',
  id: 'var/colon-unresolved',
  tier: 2,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`${VAR:?}`, `${VAR:-x}`, `${VAR:=x}` or `${VAR:+x}` on a variable the operation declares. SAMARITAN only substitutes `${VAR}`, so the shell reads its own (usually unset) `VAR`.',
  check(ctx) {
    const seen = new Set<string>();
    const hits: RuleHit[] = [];
    for (const m of ctx.text.matchAll(COLON_EXPANSION)) {
      const name = m[1];
      if (!ctx.declaredVariables.has(name) || seen.has(name)) continue;
      seen.add(name);
      const line = ctx.text.slice(0, m.index).split('\n').length;
      hits.push(
        commandHit(
          ctx,
          { line },
          `\`${m[0]}…}\` is not substituted: ${name} is an operation variable, but SAMARITAN only replaces \`\${${name}}\`; the shell reads its own ${name}`,
        ),
      );
    }
    return hits;
  },
};

/** Shell builtins and common tools for `cmd/unknown-binary`. */
const KNOWN_BINARIES = new Set(
  `[ [[ . : alias bg cd command declare echo eval exec exit export false fg getopts hash jobs kill let local logout popd printf pushd pwd read readonly return set shift shopt source test time times trap true type typeset ulimit umask unalias unset wait
ls cat grep egrep fgrep sed awk cut tr sort uniq head tail wc tee xargs find mkdir rm rmdir cp mv ln chmod chown chgrp touch date env sudo doas ssh scp sftp rsync curl wget jq yq git kubectl oc helm docker podman aws gcloud gsutil az terraform tofu tmux psql pg_dump pg_dumpall pg_restore mysql mysqldump mariadb redis-cli mongosh mongodump nc ncat telnet ping traceroute dig nslookup host openssl tar gzip gunzip zip unzip bzip2 xz base64 sha256sum sha1sum shasum md5sum diff patch make python python3 pip pip3 node npm npx yarn pnpm java go cargo bash sh zsh dash systemctl journalctl service ps pgrep pkill killall top htop df du free uptime hostname whoami id stat file less more vi vim nano watch timeout nohup nice basename dirname realpath readlink seq yes printenv sleep tput clear crontab at logger lsof netstat ss ip ifconfig route iptables mount umount lsblk blkid fdisk mkfs dmesg uname which whereis tree column paste join comm split strings od xxd hexdump iconv envsubst gpg cosign velero kubectx kubens k9s stern eksctl kustomize skaffold argocd vault consul nomad packer ansible ansible-playbook samaritan`.split(
    /\s+/,
  ),
);

const unknownBinary: CommandRule = {
  kind: 'command',
  id: 'cmd/unknown-binary',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A program that is neither a shell builtin, a common tool, nor listed in `lint.known_binaries` (catches typos such as `kubeclt`). Paths and `$VAR` programs are skipped.',
  check(ctx) {
    const known = new Set([
      ...KNOWN_BINARIES,
      ...ctx.tools.binaries(),
      ...ctx.config.known_binaries,
    ]);
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      const exe = cmd.executable;
      if (!exe || known.has(exe) || exe.includes('$') || exe.includes('…'))
        continue;
      if (cmd.program.includes('/')) continue;
      const near = [...known].find(
        (k) => k.length > 2 && editDistance(k, exe) <= 2,
      );
      hits.push(
        commandHit(
          ctx,
          cmd,
          `unknown program \`${exe}\`${near ? ` (did you mean \`${near}\`?)` : ''}; add it to \`lint.known_binaries\` if it is right`,
        ),
      );
    }
    return hits;
  },
};

const fullWidthSpace: CommandRule = {
  kind: 'command',
  id: 'style/full-width-space',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A full-width space (U+3000) in a command: the shell reads it as part of a word, not as a separator.',
  check(ctx) {
    const hits: RuleHit[] = [];
    ctx.text.split('\n').forEach((line, k) => {
      if (line.includes('　')) {
        hits.push(
          commandHit(
            ctx,
            { line: k + 1 },
            'full-width space (U+3000) in the command; the shell does not split on it',
          ),
        );
      }
    });
    return hits;
  },
};

const banned: CommandRule = {
  kind: 'command',
  id: 'cmd/banned',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    "A command matching a `lint.banned` pattern (whole-token match over the parsed command; `*` is a whole-token wildcard). `loop: outside` bans it only outside a `while`/`until`/`for` loop (`sleep *`: a fixed wait, while a loop's `sleep` is its tick), `loop: inside` only in one.",
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const entry of ctx.config.banned) {
      const pattern = entryPattern(entry, entry.pattern, ctx.tools);
      for (const cmd of ctx.commands) {
        if (!loopMatches(entry.loop, cmd)) continue;
        if (!matchesPattern(pattern, cmd)) continue;
        hits.push(
          commandHit(
            ctx,
            cmd,
            `matches banned \`${entry.pattern}\`${entry.message ? `: ${entry.message}` : ''}`,
          ),
        );
      }
    }
    return hits;
  },
};

const requiredFlags: CommandRule = {
  kind: 'command',
  id: 'cmd/required-flag',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A command matching a `lint.required` pattern but missing one of its `flags`.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const entry of ctx.config.required) {
      const pattern = entryPattern(entry, entry.pattern, ctx.tools);
      for (const cmd of ctx.commands) {
        if (!matchesPattern(pattern, cmd)) continue;
        const missing = entry.flags.filter((f) => !hasOption(cmd, f));
        if (missing.length === 0) continue;
        hits.push(
          commandHit(
            ctx,
            cmd,
            `missing ${missing.join(', ')} (required for \`${entry.pattern}\`)${entry.message ? `: ${entry.message}` : ''}`,
          ),
        );
      }
    }
    return hits;
  },
};

const unknownOption: CommandRule = {
  kind: 'command',
  id: 'cmd/unknown-option',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'An option the invocation does not take (`aws ec2 describe-instances --filter`, where the option is `--filters`), with the closest valid one. Checked only for invocations whose complete option list a tool profile gives: built in for a few stable `aws` reads, more with `lint.tools[].known_options`. No list, no finding.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const cmd of ctx.commands) {
      const known = ctx.tools.knownOptionsOf(cmd);
      if (!known) continue;
      for (const option of cmd.options) {
        const name = option.name;
        if (known.has(name) || name.includes('$')) continue;
        // `--no-x` switches off a boolean `--x`.
        if (name.startsWith('--no-') && known.has(`--${name.slice(5)}`)) {
          continue;
        }
        const near = [...known]
          .map((k) => ({ k, d: editDistance(k, name) }))
          .filter(({ d }) => d <= 2)
          .sort((a, b) => a.d - b.d || a.k.localeCompare(b.k))[0]?.k;
        hits.push(
          commandHit(
            ctx,
            cmd,
            `\`${describeCommand(cmd, ctx.tools)}\` does not take \`${name}\`${near ? `; did you mean \`${near}\`?` : ''}`,
          ),
        );
      }
    }
    return hits;
  },
};

/** What a `step/restricted` entry's `class` asks the tool profiles. */
const RESTRICTED_CLASSES: Record<
  string,
  (tools: ToolRegistry, cmd: NormalizedCommand) => boolean
> = {
  read: (t, c) => t.isRead(c),
  mutating: (t, c) => t.isMutating(c),
  backup: (t, c) => t.isBackup(c),
  'deletes-data': (t, c) => t.isDataDeletion(c),
  'secret-read': (t, c) => t.isSecretRead(c),
};

/**
 * Step fields a `step/restricted` entry's `unless` can name, checked on the
 * step or a variant's base step. A rollback entry is the rollback: it never
 * needs one of its own.
 */
const RESTRICTED_UNLESS: Record<string, (ctx: CommandRuleContext) => boolean> =
  {
    ...Object.fromEntries(
      Object.entries(OUTPUT_CHECKS).map(([field, check]) => [
        field,
        (ctx: CommandRuleContext) => stepOrBase(ctx, check),
      ]),
    ),
    rollback: (ctx) =>
      ctx.rollback ||
      stepOrBase(ctx, (s) => ((s as Step).rollback?.length ?? 0) > 0),
  };

interface Restriction {
  command?: string;
  class?: string;
  /** A regex tested against each environment's resolved command. */
  matches?: string;
  in?: 'forward' | 'rollback';
  loop?: LoopSelector;
  unless?: string[];
  message?: string;
}

/** Each entry's `matches`, compiled once. */
const compiledMatches = new WeakMap<object, RegExp>();

function entryRegex(entry: Restriction & object): RegExp {
  let re = compiledMatches.get(entry);
  if (!re) {
    re = new RegExp(entry.matches as string);
    compiledMatches.set(entry, re);
  }
  return re;
}

/**
 * What `matches` sees: the command's words, variables filled in, joined by
 * one space: wrappers, `NAME=value` assignments, the program, its operands,
 * then each option (`--name value`). Quoting and line breaks do not count.
 */
export function commandWords(cmd: NormalizedCommand): string {
  return [
    ...cmd.wrappers,
    ...cmd.assignments.map((a) => `${a.name}=${a.value}`),
    cmd.program,
    ...cmd.operands,
    ...cmd.options.flatMap((o) =>
      o.value === undefined ? [o.name] : [o.name, o.value],
    ),
  ].join(' ');
}

/** The first command of `commands` the entry picks (`matches` aside). */
function restrictedCommand(
  entry: Restriction & object,
  commands: NormalizedCommand[],
  tools: ToolRegistry,
  extra?: (cmd: NormalizedCommand) => boolean,
): NormalizedCommand | undefined {
  const pattern =
    entry.command === undefined
      ? undefined
      : entryPattern(entry, entry.command, tools);
  const isClass = entry.class ? RESTRICTED_CLASSES[entry.class] : undefined;
  return commands.find(
    (c) =>
      loopMatches(entry.loop, c) &&
      (!pattern || matchesPattern(pattern, c)) &&
      (!isClass || isClass(tools, c)) &&
      (!extra || extra(c)),
  );
}

/** Each config entry's pattern, parsed once per tool registry. */
const compiledPatterns = new WeakMap<
  ToolRegistry,
  WeakMap<object, NormalizedCommand>
>();

function entryPattern(
  entry: object,
  pattern: string,
  tools: ToolRegistry,
): NormalizedCommand {
  let byEntry = compiledPatterns.get(tools);
  if (!byEntry) {
    byEntry = new WeakMap();
    compiledPatterns.set(tools, byEntry);
  }
  let compiled = byEntry.get(entry);
  if (!compiled) {
    compiled = compilePattern(pattern, tools.specOf);
    byEntry.set(entry, compiled);
  }
  return compiled;
}

/** `(\`kubectl delete\`, a mutating command) without expect / confirm`. */
function restrictionReason(entry: Restriction): string {
  const what = [
    entry.command ? `\`${entry.command}\`` : '',
    entry.class ? `a ${entry.class} command` : '',
    entry.matches ? `matching /${entry.matches}/` : '',
    entry.loop ? `${entry.loop} a loop` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return `(${what})${entry.unless ? ` without ${entry.unless.join(' / ')}` : ''}`;
}

const restricted: CommandRule = {
  kind: 'command',
  id: 'step/restricted',
  tier: 2,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    "A team's own rules, written as data in the rule's options (like ESLint's `no-restricted-syntax`): each entry picks commands by a `cmd/banned`-style pattern, by a class the tool profiles know (read, mutating, backup, deletes-data, secret-read), by a regex on the command as it runs in each environment (`matches`), or a mix, and may name the step fields that make the command fine (`unless`). No entries, no findings.",
  options: {
    schema: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        anyOf: [
          { required: ['command'] },
          { required: ['class'] },
          { required: ['matches'] },
        ],
        properties: {
          command: { type: 'string', minLength: 1 },
          class: { enum: Object.keys(RESTRICTED_CLASSES) },
          matches: { type: 'string', minLength: 1 },
          in: { enum: ['forward', 'rollback'] },
          loop: LOOP_SELECTOR,
          unless: {
            type: 'array',
            minItems: 1,
            items: { enum: Object.keys(RESTRICTED_UNLESS) },
          },
          message: { type: 'string', minLength: 1 },
        },
      },
    },
    description:
      'One entry per restriction: `command` (a pattern, as in `cmd/banned`), `class` (`read`, `mutating`, `backup`, `deletes-data`, `secret-read`) and `matches` (a regex) pick the commands, and all that are given must hold. `matches` is tested against the command as it runs in each environment, `${VAR}` filled from that environment, as its words joined by one space (program, operands, then each option and its value); the finding names the environments it matched in. `in` (`forward` or `rollback`) and `loop` (`inside` or `outside` a `while`/`until`/`for` loop) limit where; `unless` lists step fields that make it fine (`expect`, `confirm`, `capture`, `evidence` = required evidence, `rollback`: a step-level rollback, and rollback entries themselves); `message` is what the finding says.',
    check: (options) => {
      for (const e of options as Restriction[]) {
        if (e.matches === undefined) continue;
        try {
          new RegExp(e.matches);
        } catch {
          return `\`matches: ${e.matches}\` is not a valid regex`;
        }
      }
      return patternError(
        (options as Restriction[]).flatMap((e) =>
          e.command === undefined ? [] : [e.command],
        ),
      );
    },
  },
  check(ctx) {
    const hits: RuleHit[] = [];
    const say = (entry: Restriction, cmd: NormalizedCommand) =>
      `\`${describeCommand(cmd, ctx.tools)}\`${entry.message ? `: ${entry.message}` : ` is restricted ${restrictionReason(entry)}`}`;
    for (const entry of ctx.options as Restriction[]) {
      if (entry.in === 'forward' && ctx.rollback) continue;
      if (entry.in === 'rollback' && !ctx.rollback) continue;
      if (entry.unless?.some((field) => RESTRICTED_UNLESS[field]?.(ctx))) {
        continue;
      }
      if (entry.matches === undefined) {
        const cmd = restrictedCommand(entry, ctx.commands, ctx.tools);
        if (cmd) hits.push(commandHit(ctx, cmd, say(entry, cmd)));
        continue;
      }
      // Per environment, on the command as it runs there.
      const re = entryRegex(entry);
      for (const r of ctx.resolved()) {
        const cmd = restrictedCommand(entry, r.commands, ctx.tools, (c) =>
          re.test(commandWords(c)),
        );
        if (!cmd) continue;
        hits.push({ ...commandHit(ctx, cmd, say(entry, cmd)), env: r.env });
      }
    }
    return hits;
  },
};

const unsupported: CommandRule = {
  kind: 'command',
  id: 'analysis/unsupported',
  tier: 2,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'The command uses syntax the lint parser does not analyse (heredoc, process substitution, backticks, `case`, function definitions). Never skipped silently: results for that command are incomplete.',
  check(ctx: CommandRuleContext) {
    if (ctx.unsupported.length === 0) return [];
    const notes = ctx.unsupported.map((u) =>
      u === 'heredoc' ? 'heredoc (lines after `<<` are skipped)' : u,
    );
    return [
      {
        message: `${stepAt(ctx)}: not fully analysed: ${notes.join(', ')}`,
        step: ctx.step,
        field: 'command',
      },
    ];
  },
};

export const COMMAND_RULES: CommandRule[] = [
  exitVerbs,
  errexit,
  interactivePrompt,
  argvValueExposure,
  envEcho,
  secretPrinted,
  unguardedRmRf,
  tmuxKill,
  tmuxInput,
  sshOneShot,
  curlFail,
  protectedPush,
  explicitStaging,
  noVerify,
  awsNoPager,
  awsMaxResults,
  awsRegion,
  awsCreateManaged,
  kubectlDeleteClusterScoped,
  colonUnresolved,
  unknownBinary,
  unknownOption,
  fullWidthSpace,
  banned,
  requiredFlags,
  restricted,
  unsupported,
];
