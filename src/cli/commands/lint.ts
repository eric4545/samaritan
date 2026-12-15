import { relative } from 'node:path';
import { Command } from 'commander';
import yaml from 'js-yaml';
import { exitAfterFlush } from '../../lib/exit-after-flush';
import {
  DEFAULT_PROTECTED_BRANCHES,
  type LintConfig,
  LintConfigError,
  loadLintConfig,
} from '../../lib/lint/config';
import {
  countBySeverity,
  envGroups,
  formatLocation,
  LintEnvironmentError,
  type LintFinding,
  LintRuleError,
  lintOperation,
  ruleSetting,
} from '../../lib/lint/engine';
import { BUILTIN_PRESETS, LINT_REGISTRY, RULES } from '../../lib/lint/rules';
import { isShellcheckAvailable } from '../../lib/shell-lint';
import { parseOperation } from '../../operations/parser';

/** Exit codes: 0 clean (warnings allowed), 1 lint errors, 2 could not lint. */
export const LINT_EXIT = { ok: 0, problems: 1, fatal: 2 } as const;

export interface FileLintResult {
  file: string;
  config?: string;
  findings: LintFinding[];
  errorCount: number;
  warningCount: number;
  /** Set when the file could not be linted (missing, unparseable, bad config, a rule crashed). */
  fatal?: string;
  /** Things that did not run but do not fail the file (shellcheck missing). */
  notices?: string[];
}

export async function lintFile(
  file: string,
  explicitConfig?: string,
  profiles: string[] = [],
  env?: string,
): Promise<FileLintResult> {
  const empty = { file, findings: [], errorCount: 0, warningCount: 0 };

  let config: LintConfig;
  try {
    config = loadLintConfig(file, LINT_REGISTRY, explicitConfig, profiles);
  } catch (error) {
    if (error instanceof LintConfigError) {
      return { ...empty, fatal: `lint config: ${error.message}` };
    }
    throw error;
  }

  // The headline alone ("Operation validation failed") does not say what to
  // fix: name the first error too.
  const parseFailure = (error: unknown): string => {
    const headline = String((error as Error).message).split('\n')[0];
    const first = (error as { errors?: { message?: string }[] }).errors?.[0];
    return first?.message && !headline.includes(first.message)
      ? `${headline}: ${first.message}`
      : headline;
  };

  let operation: Awaited<ReturnType<typeof parseOperation>>;
  try {
    operation = await parseOperation(file);
  } catch (error) {
    // The parser reads the file; a missing one fails there (no check-then-read).
    const missing = /^Failed to read file/.test(
      String((error as Error).message),
    );
    return {
      ...empty,
      config: config.source,
      fatal: missing
        ? `file not found: ${file}`
        : `cannot parse: ${parseFailure(error)}`,
    };
  }

  const notices: string[] = [];
  const shellcheck = RULES.find((r) => r.id === 'shell/shellcheck');
  if (
    shellcheck &&
    ruleSetting(shellcheck, config) !== 'off' &&
    !isShellcheckAvailable()
  ) {
    notices.push(
      'shell/shellcheck is on but shellcheck is not on PATH; it was skipped',
    );
  }

  try {
    const findings = lintOperation(operation, {
      operationFile: file,
      config,
      env,
    });
    const { errors, warnings } = countBySeverity(findings);
    return {
      file,
      config: config.source,
      findings,
      errorCount: errors,
      warningCount: warnings,
      ...(notices.length > 0 ? { notices } : {}),
    };
  } catch (error) {
    if (
      !(error instanceof LintRuleError) &&
      !(error instanceof LintEnvironmentError)
    ) {
      throw error;
    }
    return { ...empty, config: config.source, fatal: error.message };
  }
}

/** One block of `--print-config`: environments and what applies there. */
export interface PrintedConfig {
  /** The environments the block applies to; `all` = every one (or none declared). */
  environments: string[] | 'all';
  /** What the config sets, as it would be written: ESLint-style rules first. */
  config: Record<string, unknown>;
}

/**
 * What a config sets, in `lint:` shape: `rules` as written in YAML
 * (`id: severity` or `[severity, ...options]`), then the other keys that
 * differ from the defaults. Tool profiles are listed by their programs.
 */
export function configView(config: LintConfig): Record<string, unknown> {
  const ids = [
    ...new Set([
      ...Object.keys(config.rules),
      ...Object.keys(config.ruleOptions),
    ]),
  ].sort();
  const rules = Object.fromEntries(
    ids.map((id) => {
      const severity = config.rules[id] ?? 'error';
      const options = config.ruleOptions[id] ?? [];
      return [id, options.length > 0 ? [severity, ...options] : severity];
    }),
  );
  const view: Record<string, unknown> = { rules };
  const lists = {
    banned: config.banned,
    required: config.required,
    identities: config.identities,
    known_binaries: config.known_binaries,
    aws_sessions: config.aws_sessions,
    aws_create_allowlist: config.aws_create_allowlist,
    vague_phrases: config.vague_phrases,
  };
  if (
    config.protected_branches.join('\0') !==
    DEFAULT_PROTECTED_BRANCHES.join('\0')
  ) {
    view.protected_branches = config.protected_branches;
  }
  for (const [key, list] of Object.entries(lists)) {
    if (list.length > 0) view[key] = list;
  }
  if (Object.keys(config.glossary).length > 0) view.glossary = config.glossary;
  if (config.tools.length > 0) {
    view.tools = config.tools.map((t) => ({ binaries: t.binaries }));
  }
  return view;
}

/**
 * `lint --print-config <file>` (ESLint's `--print-config`): the config that
 * applies to the operation, one block per group of environments that share
 * it (one block for every environment when no override selects by
 * environment), or for `env` alone.
 */
export async function printConfig(
  file: string,
  explicitConfig?: string,
  profiles: string[] = [],
  env?: string,
): Promise<{ source?: string; blocks: PrintedConfig[] }> {
  const config = loadLintConfig(file, LINT_REGISTRY, explicitConfig, profiles);
  const operation = await parseOperation(file);
  const environments = (operation.environments ?? []).map((e) => e.name);
  const groups = envGroups({ config, operationFile: file, env }, environments);
  return {
    source: config.source,
    blocks: groups.map((g) => ({
      environments: g.envs,
      config: configView(g.config),
    })),
  };
}

/** `--print-config` as text: a YAML document per block, headed by its environments. */
export function formatPrintedConfig(
  file: string,
  printed: { source?: string; blocks: PrintedConfig[] },
  format: string,
): string {
  if (format === 'json') {
    return JSON.stringify(
      { file, config: printed.source ?? null, ...printed },
      null,
      2,
    );
  }
  const head = [
    `# ${file}`,
    `# config: ${printed.source ? relative(process.cwd(), printed.source) || printed.source : '(built-in defaults)'}`,
  ];
  const blocks = printed.blocks.map((b) =>
    [
      '---',
      `# environments: ${b.environments === 'all' ? 'all' : b.environments.join(', ')}`,
      yaml.dump({ lint: b.config }, { lineWidth: -1, noRefs: true }).trimEnd(),
    ].join('\n'),
  );
  return [...head, ...blocks].join('\n');
}

export function lintExitCode(
  results: FileLintResult[],
  maxWarnings?: number,
): number {
  if (results.some((r) => r.fatal)) return LINT_EXIT.fatal;
  const errors = results.reduce((n, r) => n + r.errorCount, 0);
  const warnings = results.reduce((n, r) => n + r.warningCount, 0);
  if (errors > 0) return LINT_EXIT.problems;
  if (maxWarnings !== undefined && warnings > maxWarnings) {
    return LINT_EXIT.problems;
  }
  return LINT_EXIT.ok;
}

/** `[production, staging] ` for a finding about some environments only. */
export function envTag(finding: Pick<LintFinding, 'environments'>): string {
  return finding.environments ? `[${finding.environments.join(', ')}] ` : '';
}

export function formatText(
  results: FileLintResult[],
  maxWarnings?: number,
): string {
  const out: string[] = [];
  for (const r of results) {
    if (!r.fatal && r.findings.length === 0 && !r.notices) continue;
    out.push(r.file);
    if (r.fatal) out.push(`  fatal    ${r.fatal}`);
    for (const notice of r.notices ?? []) out.push(`  notice   ${notice}`);
    const where = r.findings.map((f) => formatLocation(f.location, r.file));
    const width = Math.max(0, ...r.findings.map((f) => f.ruleId.length));
    const whereWidth = Math.max(0, ...where.map((w) => w.length));
    r.findings.forEach((f, k) => {
      out.push(
        `  ${where[k].padEnd(whereWidth)}  ${f.severity.padEnd(7)}  ${f.ruleId.padEnd(width)}  ${envTag(f)}${f.message}`,
      );
    });
    out.push('');
  }
  const errors = results.reduce((n, r) => n + r.errorCount, 0);
  const warnings = results.reduce((n, r) => n + r.warningCount, 0);
  const fatal = results.filter((r) => r.fatal).length;
  const total = errors + warnings;
  if (total === 0 && fatal === 0) {
    out.push(`✔ No problems in ${results.length} file(s)`);
  } else {
    out.push(
      `✖ ${total} problem${total === 1 ? '' : 's'} (${errors} error${errors === 1 ? '' : 's'}, ${warnings} warning${warnings === 1 ? '' : 's'})${fatal ? `, ${fatal} file(s) not linted` : ''}`,
    );
  }
  if (maxWarnings !== undefined && warnings > maxWarnings) {
    out.push(`✖ ${warnings} warnings exceed --max-warnings ${maxWarnings}`);
  }
  return out.join('\n');
}

export function formatJson(results: FileLintResult[]): string {
  return JSON.stringify(
    {
      files: results,
      errorCount: results.reduce((n, r) => n + r.errorCount, 0),
      warningCount: results.reduce((n, r) => n + r.warningCount, 0),
    },
    null,
    2,
  );
}

const CELL_ENTITIES: Record<string, string> = {
  '|': '&#124;',
  '<': '&lt;',
  '>': '&gt;',
};

/**
 * Text for one Markdown table cell. Outside code spans `|` is written as an
 * entity (no backslash escaping, so nothing to double-escape), and for a page
 * rendered as HTML (`html`) `<` and `>` too: `in <env>` would otherwise open
 * a tag (VitePress fails the build on it). An entity is not decoded inside a
 * code span, so a `|` there cannot be written at all: rule descriptions never
 * contain one (tests/lib/lint-conformance.test.ts).
 */
export function tableCell(text: string, html = false): string {
  return text
    .split(/(`[^`]*`)/)
    .map((part) => {
      if (part.startsWith('`')) {
        if (part.includes('|')) {
          throw new Error(`a table cell cannot hold | in a code span: ${part}`);
        }
        return part;
      }
      return part.replace(html ? /[|<>]/g : /\|/g, (c) => CELL_ENTITIES[c]);
    })
    .join('');
}

/** The registry as a Markdown table, with the effective severity. */
export function formatRuleList(config?: LintConfig, html = false): string {
  const lines = [
    '| Rule | Default | `samaritan:strict` | `samaritan:all` | Tier | What it flags |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const rule of RULES) {
    const setting = config ? ruleSetting(rule, config) : rule.defaultSeverity;
    const strict = BUILTIN_PRESETS['samaritan:strict'][rule.id] ?? setting;
    const all = BUILTIN_PRESETS['samaritan:all'][rule.id] ?? setting;
    lines.push(
      `| \`${rule.id}\` | ${setting} | ${strict} | ${all} | ${rule.tier} | ${tableCell(rule.description, html)} |`,
    );
  }
  return lines.join('\n');
}

/** The rules that take options (`[severity, ...options]`), for the docs. */
export function formatRuleOptions(html = false): string {
  const lines = ['| Rule | Options |', '| --- | --- |'];
  for (const rule of RULES) {
    if (!rule.options) continue;
    lines.push(
      `| \`${rule.id}\` | ${tableCell(rule.options.description, html)} |`,
    );
  }
  return lines.join('\n');
}

interface LintCliOptions {
  format: string;
  maxWarnings?: string;
  listRules?: boolean;
  strict?: boolean;
  env?: string;
  printConfig?: string;
}

const lintCommand = new Command('lint')
  .description(
    'Lint operations with named rules: command shapes, team bans and required flags (see docs/linting.md)',
  )
  .argument('[files...]', 'Operation YAML files')
  .option('-f, --format <format>', 'Output format (text, json)', 'text')
  .option(
    '--max-warnings <n>',
    'Fail (exit 1) when there are more than <n> warnings',
  )
  .option(
    '--strict',
    'Apply the samaritan:strict profile (before the config file, which can still override it)',
  )
  .option('--list-rules', 'Print every rule with its default severity and tier')
  .option(
    '-e, --env <environment>',
    'Lint one environment: its config (lint.overrides) and the steps that run there',
  )
  .option(
    '--print-config <file>',
    'Print the lint config that applies to <file>, per group of environments (with --env, that one), then exit',
  )
  .action(async (files: string[], options: LintCliOptions, cmd: Command) => {
    // The global --config applies only when given on the command line;
    // otherwise each file uses its nearest samaritan.config.yaml.
    const root = cmd.parent;
    const explicitConfig =
      root?.getOptionValueSource('config') === 'cli'
        ? (root.opts().config as string)
        : undefined;

    if (options.listRules) {
      console.log(formatRuleList());
      return exitAfterFlush(LINT_EXIT.ok);
    }
    const profiles = options.strict ? ['samaritan:strict'] : [];
    if (options.printConfig !== undefined) {
      if (!['text', 'json'].includes(options.format)) {
        console.error(
          `error: unknown --format '${options.format}' (text, json)`,
        );
        return exitAfterFlush(LINT_EXIT.fatal);
      }
      try {
        const printed = await printConfig(
          options.printConfig,
          explicitConfig,
          profiles,
          options.env,
        );
        console.log(
          formatPrintedConfig(options.printConfig, printed, options.format),
        );
        return exitAfterFlush(LINT_EXIT.ok);
      } catch (error) {
        console.error(
          `error: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`,
        );
        return exitAfterFlush(LINT_EXIT.fatal);
      }
    }
    if (files.length === 0) {
      console.error('error: give at least one operation file');
      process.exit(LINT_EXIT.fatal);
    }
    if (!['text', 'json'].includes(options.format)) {
      console.error(`error: unknown --format '${options.format}' (text, json)`);
      process.exit(LINT_EXIT.fatal);
    }
    let maxWarnings: number | undefined;
    if (options.maxWarnings !== undefined) {
      maxWarnings = Number(options.maxWarnings);
      if (!Number.isInteger(maxWarnings) || maxWarnings < 0) {
        console.error('error: --max-warnings needs a whole number ≥ 0');
        process.exit(LINT_EXIT.fatal);
      }
    }

    const results: FileLintResult[] = [];
    for (const file of files) {
      results.push(await lintFile(file, explicitConfig, profiles, options.env));
    }
    console.log(
      options.format === 'json'
        ? formatJson(results)
        : formatText(results, maxWarnings),
    );
    return exitAfterFlush(lintExitCode(results, maxWarnings));
  });

export { lintCommand };
