import { dirname, join, relative, resolve } from 'node:path';
import type { Operation, Step } from '../../models/operation';
import { getStepSource, setStepSource } from '../../operations/step-source';
import { BUILTIN_VARIABLE_NAMES } from '../builtin-variables';
import { substituteVariables } from '../step-resolution';
import { stepDisplayName } from '../step-walk';
import { parseCommands } from './command-model';
import {
  configFor,
  hasEnvironmentOverrides,
  type LintConfig,
  type RuleSetting,
} from './config';
import type {
  AnyStep,
  CommandRuleContext,
  OperationRuleContext,
  ResolvedCommand,
  Rule,
  RuleHit,
  Severity,
  StepInfo,
  Tier,
} from './rule-types';
import { runsIn, sessionOf } from './rule-types';
import { INVALID_DIRECTIVE_RULE, RULE_IDS, RULES } from './rules';
import { SourceIndex, type SourceLocation, suppresses } from './source-index';
import { BUILTIN_TOOLS, type ToolRegistry } from './tools/registry';

export type { Severity };

export interface LintLocation {
  /** The operation file as given, or another file (a `uses:` file) relative to it. */
  file: string;
  line: number;
  column: number;
}

export interface LintFinding {
  ruleId: string;
  severity: Severity;
  tier: Tier;
  message: string;
  location: LintLocation | null;
  /**
   * The environments the finding applies to, in the operation's order.
   * Absent when it applies to every environment (or none are declared).
   */
  environments?: string[];
}

export interface LintOptions {
  operationFile: string;
  config: LintConfig;
  /**
   * `all` for `samaritan lint`; `validate` for the rules `validate` prints as
   * warnings (the ones it does not already report another way).
   */
  scope?: 'all' | 'validate';
  /**
   * Lint one environment only (`lint --env`): its effective config, the
   * steps that run there, no environment tags. Must be one the operation
   * declares (else `LintEnvironmentError`).
   */
  env?: string;
}

/**
 * A rule crashed. The results are incomplete, so callers must say so: `lint`
 * exits 2 for the file, `validate` prints a warning (never an error).
 */
export class LintRuleError extends Error {
  constructor(
    readonly ruleId: string,
    cause: unknown,
  ) {
    super(
      `rule ${ruleId} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

export function ruleSetting(rule: Rule, config: LintConfig): RuleSetting {
  return config.rules[rule.id] ?? rule.defaultSeverity;
}

/** The options a config gives a rule (`[severity, ...options]`), else none. */
export function ruleOptions(
  rule: Rule,
  config: LintConfig,
): readonly unknown[] {
  return config.ruleOptions?.[rule.id] ?? [];
}

const LEGACY_BUILTINS = ['DATE', 'TIME', 'USER', 'environment'];

/** Names SAMARITAN substitutes as `${NAME}` anywhere in the operation. */
function operationVariableNames(operation: Operation): Set<string> {
  const names = new Set<string>([
    ...BUILTIN_VARIABLE_NAMES,
    ...LEGACY_BUILTINS,
  ]);
  const add = (vars: Record<string, unknown> | undefined) => {
    for (const name of Object.keys(vars ?? {})) names.add(name);
  };
  for (const vars of Object.values(operation.variables ?? {})) add(vars);
  add(operation.common_variables);
  for (const env of operation.environments ?? []) add(env.variables);
  for (const group of operation.groups ?? []) add(group.variables);
  return names;
}

/**
 * Give each step its per-environment commands (`StepInfo.resolved`): the
 * variables the run loop would use there (common variables, then the
 * environment's), then the step chain's own `variables` (a rollback's owner
 * step, the ancestors, the step), via the run loop's `substituteVariables`.
 * Lazy: only rules that ask pay for the extra parse.
 */
function attachResolution(
  infos: StepInfo[],
  operation: Operation,
  tools: ToolRegistry,
): void {
  const envNames = (operation.environments ?? []).map((e) => e.name);
  const common = operation.common_variables ?? {};
  for (const info of infos) {
    let cache: ResolvedCommand[] | undefined;
    info.resolved = () => {
      if (cache) return cache;
      if (!info.text) {
        cache = [];
        return cache;
      }
      const stepVariables: Record<string, unknown> = {};
      for (const s of [
        ...(info.owner ? [info.owner] : []),
        ...info.ancestors,
        info.step,
      ]) {
        Object.assign(stepVariables, (s as Step).variables ?? {});
      }
      // A base step's command does not run where a variant replaces it.
      const variants = (info.step as Step).variants;
      const envs =
        envNames.length > 0
          ? envNames.filter(
              (env) =>
                runsIn(info, env) &&
                (info.onlyEnv !== undefined ||
                  variants?.[env]?.command === undefined),
            )
          : [undefined];
      cache = envs.map((env) => {
        const envVariables = {
          ...common,
          ...(env === undefined ? {} : (operation.variables?.[env] ?? {})),
        };
        const text = substituteVariables(
          info.text,
          envVariables,
          stepVariables,
        );
        return {
          ...(env === undefined ? {} : { env }),
          text,
          commands:
            text === info.text
              ? info.commands
              : parseCommands(text, tools.specOf).commands,
        };
      });
      return cache;
    };
  }
}

/** Forward steps in run order, then every rollback, with parsed commands. */
export function buildStepInfos(
  operation: Operation,
  tools: ToolRegistry,
): {
  forward: StepInfo[];
  all: StepInfo[];
  declared: Set<string>;
} {
  const declared = operationVariableNames(operation);
  const forward: StepInfo[] = [];
  const rollbacks: StepInfo[] = [];

  const make = (
    step: AnyStep,
    ancestors: AnyStep[],
    rollback: boolean,
    order: number,
    owner?: Step,
  ): StepInfo => {
    const text = step.command ?? '';
    const parsed = text
      ? parseCommands(text, tools.specOf)
      : { commands: [], unsupported: [] as string[] };
    const scoped = new Set(declared);
    for (const s of [...ancestors, ...(owner ? [owner] : []), step]) {
      for (const name of Object.keys((s as Step).variables ?? {})) {
        scoped.add(name);
      }
    }
    return {
      step,
      stepName: stepDisplayName(step),
      text,
      commands: parsed.commands,
      unsupported: parsed.unsupported,
      declaredVariables: scoped,
      rollback,
      order,
      owner,
      ancestors,
      // Set by `attachResolution` once the step list is complete.
      resolved: () => [],
    };
  };

  const visitRollback = (
    steps: AnyStep[] | undefined,
    ancestors: AnyStep[],
    owner?: Step,
    onlyEnv?: string,
    /** The owner step's session, then the nearest rollback ancestor's. */
    inheritedSession?: string,
  ) => {
    for (const step of steps ?? []) {
      rollbacks.push({
        ...make(step, ancestors, true, -1, owner),
        onlyEnv,
        inheritedSession,
      });
      visitRollback(
        step.sub_steps,
        [...ancestors, step],
        owner,
        onlyEnv,
        step.session ?? inheritedSession,
      );
    }
  };
  /** Give a variant's rollback entries their paths, unless the parser did. */
  const stampRaw = (
    steps: AnyStep[] | undefined,
    file: string,
    path: (string | number)[],
  ) => {
    (steps ?? []).forEach((step, k) => {
      if (!step || typeof step !== 'object') return;
      if (!getStepSource(step))
        setStepSource(step, { file, path: [...path, k] });
      stampRaw(step.sub_steps, file, [...path, k, 'sub_steps']);
    });
  };
  const variants: StepInfo[] = [];
  /** One entry per `variants.<env>`: only the fields that variant sets. */
  const visitVariants = (base: StepInfo, ancestors: AnyStep[]) => {
    const step = base.step as Step;
    for (const [env, variant] of Object.entries(step.variants ?? {})) {
      const own = {
        ...variant,
        name: `${stepDisplayName(step)} [variants.${env}]`,
        variables: { ...(step.variables ?? {}), ...(variant?.variables ?? {}) },
        when: step.when,
      } as Step;
      const source = getStepSource(step);
      if (source) {
        setStepSource(own, {
          file: source.file,
          path: [...source.path, 'variants', env],
        });
      }
      variants.push({
        ...make(
          { ...own, rollback: undefined },
          ancestors,
          base.rollback,
          base.order,
          base.owner,
        ),
        step: own,
        onlyEnv: env,
        base,
        // A variant without `session:` runs where its base step runs.
        inheritedSession: sessionOf(base),
      });
      const variantRollback = Array.isArray(variant?.rollback)
        ? (variant.rollback as AnyStep[])
        : undefined;
      if (source && variantRollback) {
        stampRaw(variantRollback, source.file, [
          ...source.path,
          'variants',
          env,
          'rollback',
        ]);
      }
      visitRollback(variantRollback, [], step, env, sessionOf(base));
    }
  };
  const visit = (
    steps: Step[] | undefined,
    ancestors: Step[],
    inheritedSession?: string,
  ) => {
    for (const step of steps ?? []) {
      const info = {
        ...make(step, ancestors, false, forward.length),
        inheritedSession,
      };
      forward.push(info);
      visitVariants(info, ancestors);
      // Same rule as the run loop and the manuals (`withInheritedSessions`).
      visit(
        step.sub_steps,
        [...ancestors, step],
        step.session ?? inheritedSession,
      );
      visitRollback(step.rollback, [], step, undefined, sessionOf(info));
    }
  };
  visit(operation.steps, []);
  visitRollback(operation.rollback?.steps, []);
  const all = [...forward, ...variants, ...rollbacks];
  attachResolution(all, operation, tools);
  return { forward, all, declared };
}

/** Environments that share one effective config ('all': every one). */
export interface EnvGroup {
  envs: string[] | 'all';
  config: LintConfig;
}

/**
 * Group the environments to lint by their effective config: without
 * overrides that select by environment (and without `env`), one group over
 * every environment. Otherwise one group per distinct config, so a rule
 * runs once per config, not once per environment.
 */
export function envGroups(
  options: Pick<LintOptions, 'config' | 'operationFile' | 'env'>,
  environments: string[],
): EnvGroup[] {
  const { config, operationFile, env } = options;
  if (env !== undefined) {
    if (!environments.includes(env)) {
      throw new LintEnvironmentError(env, environments);
    }
    return [{ envs: [env], config: configFor(config, operationFile, env) }];
  }
  if (!hasEnvironmentOverrides(config) || environments.length === 0) {
    return [{ envs: 'all', config: configFor(config, operationFile) }];
  }
  const groups = new Map<string, { envs: string[]; config: LintConfig }>();
  for (const name of environments) {
    const effective = configFor(config, operationFile, name);
    const key = policyKey(effective);
    const group = groups.get(key);
    if (group) group.envs.push(name);
    else groups.set(key, { envs: [name], config: effective });
  }
  if (groups.size === 1) {
    return [{ envs: 'all', config: [...groups.values()][0].config }];
  }
  return [...groups.values()];
}

/** What can differ between two environments' configs (never `tools`). */
function policyKey(config: LintConfig): string {
  const {
    tools: _tools,
    overrides: _overrides,
    source: _source,
    ...policy
  } = config;
  return JSON.stringify(policy);
}

/** `env` names no environment of the operation. */
export class LintEnvironmentError extends Error {
  constructor(
    readonly env: string,
    readonly environments: string[],
  ) {
    super(
      environments.length === 0
        ? `--env ${env}: the operation declares no environments`
        : `--env ${env}: no such environment (${environments.join(', ')})`,
    );
  }
}

/**
 * Run the enabled rules over an operation, locate each finding in its source
 * file, and drop the ones a `# samaritan-lint-disable…` comment covers.
 * Deterministic: no host environment, no working directory, no network.
 */
export function lintOperation(
  operation: Operation,
  options: LintOptions,
): LintFinding[] {
  const scope = options.scope ?? 'all';
  const tools = BUILTIN_TOOLS.with(options.config.tools);
  const { forward, all, declared } = buildStepInfos(operation, tools);
  const environments = (operation.environments ?? []).map((e) => e.name);
  const opFile = resolve(options.operationFile);
  const index = new SourceIndex();
  const groups = envGroups(options, environments);
  // One group over every environment: the config is the same everywhere,
  // so rules run once over everything, exactly as without overrides.
  const split = groups.length > 1 || groups[0].envs !== 'all';
  const infoOf = new Map(all.map((info) => [info.step, info]));
  /** The environments the findings were checked in. */
  const checked = split
    ? groups.flatMap((g) => (g.envs === 'all' ? [] : g.envs))
    : environments;

  const hits: {
    rule: Rule;
    hit: RuleHit;
    severity: Severity;
    envs: string[] | 'all';
  }[] = [];
  for (const group of groups) {
    const config = group.config;
    const groupEnvs = group.envs === 'all' ? environments : group.envs;
    const inGroup = (info: StepInfo) =>
      !split || groupEnvs.some((env) => runsIn(info, env));
    /** The group's environments a hit applies to ('all' unsplit). */
    const envsOfHit = (hit: RuleHit): string[] | 'all' => {
      if (!split) return hit.env === undefined ? 'all' : [hit.env];
      if (hit.env !== undefined) {
        return groupEnvs.includes(hit.env) ? [hit.env] : [];
      }
      const info = hit.step ? infoOf.get(hit.step) : undefined;
      return info ? groupEnvs.filter((env) => runsIn(info, env)) : groupEnvs;
    };
    const enabled = RULES.filter(
      (rule) =>
        ruleSetting(rule, config) !== 'off' &&
        (scope === 'all' || rule.inValidate === 'warning'),
    );
    const opCtx: Omit<OperationRuleContext, 'options'> = {
      operation,
      operationFile: options.operationFile,
      config,
      forward,
      all,
      environments: groupEnvs,
      declaredVariables: declared,
      tools,
    };
    for (const rule of enabled) {
      const settings = ruleOptions(rule, config);
      const severity = ruleSetting(rule, config) as Severity;
      const add = (hit: RuleHit) => {
        const envs = envsOfHit(hit);
        if (envs !== 'all' && envs.length === 0) return;
        hits.push({ rule, hit, severity, envs });
      };
      try {
        if (rule.kind === 'command') {
          for (const info of all) {
            if (!info.text || !inGroup(info)) continue;
            const ctx: CommandRuleContext = {
              ...info,
              config,
              options: settings,
              tools,
            };
            for (const hit of rule.check(ctx)) add(hit);
          }
        } else {
          const ctx = { ...opCtx, options: settings };
          for (const hit of rule.check(ctx)) add(hit);
        }
      } catch (error) {
        throw new LintRuleError(rule.id, error);
      }
    }
  }
  /** The file's config outside any environment, for file-wide checks. */
  const fileConfig = configFor(options.config, options.operationFile);

  const displayFile = (file: string): string => {
    if (file === opFile) return options.operationFile;
    if (/^https?:\/\//.test(file)) return file;
    return join(
      dirname(options.operationFile),
      relative(dirname(opFile), file),
    );
  };

  const locate = (hit: RuleHit): SourceLocation | undefined => {
    const source =
      hit.source ?? (hit.step ? getStepSource(hit.step) : undefined);
    if (source) {
      return index.locate(source.file, source.path, hit.field, hit.commandLine);
    }
    if (hit.path) return index.locate(opFile, hit.path, hit.field);
    return undefined;
  };

  const findings: (LintFinding & { order: number; key?: string })[] = [];
  /** Per finding key: the environments seen so far (`all`: every one). */
  const seen = new Map<string, { envs: Set<string> | 'all' }>();
  hits.forEach(({ rule, hit, severity, envs }, order) => {
    const where = locate(hit);
    if (
      where &&
      index.directives(where.file).some((d) => suppresses(d, rule.id, where))
    ) {
      return;
    }
    const key = `${rule.id}\u0000${severity}\u0000${hit.message}\u0000${where?.file}:${where?.line}`;
    const known = seen.get(key);
    if (known) {
      if (known.envs !== 'all') {
        if (envs === 'all') known.envs = 'all';
        else for (const env of envs) known.envs.add(env);
      }
      return;
    }
    seen.set(key, { envs: envs === 'all' ? 'all' : new Set(envs) });
    findings.push({
      key,
      ruleId: rule.id,
      severity,
      tier: rule.tier,
      message: hit.message,
      location: where
        ? {
            file: displayFile(where.file),
            line: where.line,
            column: where.column,
          }
        : null,
      order,
    });
  });

  // Directives naming rules that do not exist.
  if (
    (scope === 'all' || INVALID_DIRECTIVE_RULE.inValidate === 'warning') &&
    ruleSetting(INVALID_DIRECTIVE_RULE, fileConfig) !== 'off'
  ) {
    const files = new Set([opFile]);
    for (const info of all) {
      const source = getStepSource(info.step);
      if (source) files.add(source.file);
    }
    for (const file of files) {
      for (const d of index.directives(file)) {
        const unknown = d.rules.filter((id) => !RULE_IDS.has(id));
        if (unknown.length === 0) continue;
        findings.push({
          ruleId: INVALID_DIRECTIVE_RULE.id,
          severity: ruleSetting(INVALID_DIRECTIVE_RULE, fileConfig) as Severity,
          tier: INVALID_DIRECTIVE_RULE.tier,
          message: `\`samaritan-lint-${d.kind}\` names unknown rule${unknown.length > 1 ? 's' : ''} ${unknown.map((u) => `'${u}'`).join(', ')}`,
          location: {
            file: displayFile(file),
            line: d.line,
            column: d.column,
          },
          order: hits.length,
        });
      }
    }
  }

  // Tag what applies to only some environments.
  for (const finding of findings) {
    const envs = finding.key ? seen.get(finding.key)?.envs : undefined;
    if (!envs || envs === 'all') continue;
    const named = checked.filter((e) => envs.has(e));
    if (named.length < checked.length) finding.environments = named;
  }

  findings.sort((a, b) => {
    const fa = a.location?.file ?? '￿';
    const fb = b.location?.file ?? '￿';
    const ownA = fa === options.operationFile ? 0 : 1;
    const ownB = fb === options.operationFile ? 0 : 1;
    return (
      ownA - ownB ||
      fa.localeCompare(fb) ||
      (a.location?.line ?? 0) - (b.location?.line ?? 0) ||
      (a.location?.column ?? 0) - (b.location?.column ?? 0) ||
      a.order - b.order
    );
  });
  return findings.map(({ order: _order, key: _key, ...f }) => f);
}

export function countBySeverity(findings: LintFinding[]): {
  errors: number;
  warnings: number;
} {
  return {
    errors: findings.filter((f) => f.severity === 'error').length,
    warnings: findings.filter((f) => f.severity === 'warning').length,
  };
}

/** `12:7` for the operation file, `common/x.yaml:12:7` for another. */
export function formatLocation(
  location: LintLocation | null,
  operationFile: string,
): string {
  if (!location) return '-';
  const lc = `${location.line}:${location.column}`;
  return location.file === operationFile ? lc : `${location.file}:${lc}`;
}
