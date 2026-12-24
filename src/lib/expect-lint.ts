import type {
  ExpectConfig,
  Operation,
  RollbackStep,
  Step,
} from '../models/operation';
import { EXPECT_STRING_FIELDS, substituteVariables } from './step-resolution';
import { isStepInScope } from './step-scope';

// A bare `$NAME` (not `${NAME}`): a shell variable reference.
const SHELL_VAR_RE = /\$([A-Za-z_][A-Za-z0-9_]*)/g;

/**
 * Names of bare `$NAME` shell-variable references in `text` (in order, unique).
 * `${NAME}` operation variables are not matched.
 */
export function findShellVarRefs(text: string): string[] {
  const names = new Set<string>();
  for (const match of text.matchAll(SHELL_VAR_RE)) names.add(match[1]);
  return [...names];
}

/**
 * One `$NAME` found in an `expect` field that nothing will resolve: `expect`
 * values are compared against the captured output as written, and the shell
 * that expanded `$NAME` in the command never sees `expect`.
 */
export interface ExpectShellVarFinding {
  stepName: string;
  field: string;
  name: string;
}

function lintExpect(
  expect: ExpectConfig | ExpectConfig[] | string | number | boolean | undefined,
  stepName: string,
  isDefined: (name: string) => boolean,
): ExpectShellVarFinding[] {
  if (expect === undefined || expect === null) return [];
  const pick = (field: string, value: unknown): ExpectShellVarFinding[] =>
    typeof value === 'string'
      ? findShellVarRefs(value)
          .filter((name) => !isDefined(name))
          .map((name) => ({ stepName, field, name }))
      : [];
  if (typeof expect === 'string') return pick('contains', expect);
  if (typeof expect !== 'object') return [];
  if (Array.isArray(expect))
    return expect.flatMap((e) => lintExpect(e, stepName, isDefined));
  return [
    ...EXPECT_STRING_FIELDS.flatMap((field) => pick(field, expect[field])),
    ...(expect.lines_match ?? []).flatMap((t) => pick('lines_match', t)),
  ];
}

/**
 * Find bare `$NAME` references in `expect` fields across every step (sub-steps
 * and rollback steps included). A `$NAME` that is an operation variable
 * (`common_variables`, any environment's `variables`, or the step's own
 * `variables`) IS resolved at verify time, so only undefined names are reported.
 */
export function lintExpectShellVars(
  operation: Operation,
): ExpectShellVarFinding[] {
  const operationVars = new Set<string>([
    ...Object.keys(operation.common_variables ?? {}),
    ...Object.values(operation.variables ?? {}).flatMap((vars) =>
      Object.keys(vars ?? {}),
    ),
  ]);
  const findings: ExpectShellVarFinding[] = [];

  const visit = (
    steps: (Step | RollbackStep)[] | undefined,
    inherited: Set<string>,
  ): void => {
    for (const step of steps ?? []) {
      const scope = new Set([
        ...inherited,
        ...Object.keys(step.variables ?? {}),
      ]);
      const name = step.name ?? '(rollback)';
      findings.push(...lintExpect(step.expect, name, (n) => scope.has(n)));
      visit(step.sub_steps, scope);
      if ('rollback' in step) visit(step.rollback, scope);
      for (const variant of Object.values(step.variants ?? {}))
        visit(
          variant?.rollback,
          new Set([...scope, ...Object.keys(variant?.variables ?? {})]),
        );
    }
  };

  visit(operation.steps, operationVars);
  visit(operation.rollback?.steps, operationVars);
  return findings;
}

export function formatExpectShellVarFinding(f: ExpectShellVarFinding): string {
  return `step "${f.stepName}" (expect.${f.field}): "$${f.name}" is compared literally — expect does not expand shell variables. Use \${${f.name}} with a variable defined under variables: (or --var ${f.name}=…), or a literal value.`;
}

/**
 * An `expect` value that can pass for the wrong reason:
 * - `self-match` — a substring check whose text also appears in the step's
 *   own command, so it can match the echoed command line instead of the
 *   output (seen in the field: `ls -la dist/main.js` + `contains: dist/main.js`).
 * - `bare-number` — `contains: 2` is a substring check, so it also matches
 *   `12`, `20` or a timestamp.
 * - `common-word` — `contains: active` also matches `inactive` or
 *   `not active` (only when the caller passes a word list).
 */
export interface ExpectMatchFinding {
  stepName: string;
  field: string;
  value: string;
  kind: 'self-match' | 'bare-number' | 'common-word';
  /**
   * Self-match only after `${VAR}` substitution: the environments whose
   * resolved command contains the (resolved) value. Absent when the authored
   * command already contains it.
   */
  environments?: string[];
}

/** A step's command with `${VAR}` resolved for one environment. */
interface ResolvedCommand {
  env: string;
  command: string;
  resolve: (text: string) => string;
}

// Positive substring checks: the only ones an echoed command can satisfy.
const SUBSTRING_FIELDS = ['contains', 'any_line_contains'] as const;
const BARE_NUMBER_RE = /^\d{1,3}$/;
const SINGLE_WORD_RE = /^[A-Za-z]+$/;

/**
 * Status words too common to prove a state by substring: each also appears
 * inside its opposite (`inactive`, `unavailable`) or in a line that says
 * the opposite (`not ready`). `expect/common-word` takes more with `words`.
 */
export const COMMON_EXPECT_WORDS: readonly string[] = [
  'active',
  'available',
  'complete',
  'completed',
  'created',
  'deleted',
  'enabled',
  'error',
  'ok',
  'ready',
  'running',
  'success',
  'valid',
  'inactive',
  'unavailable',
  'incomplete',
  'disabled',
  'invalid',
  'failed',
  'failure',
];

export interface ExpectMatchOptions {
  /** Lower-case words `common-word` reports; none: the kind is not checked. */
  commonWords?: ReadonlySet<string>;
}

function lintExpectValues(
  expect: ExpectConfig | ExpectConfig[] | string | number | boolean | undefined,
  stepName: string,
  command: string | undefined,
  resolved: ResolvedCommand[] = [],
  options: ExpectMatchOptions = {},
): ExpectMatchFinding[] {
  if (expect === undefined || expect === null) return [];
  const check = (field: string, raw: unknown): ExpectMatchFinding[] => {
    if (typeof raw !== 'string' && typeof raw !== 'number') return [];
    const value = String(raw);
    if (!value.trim()) return [];
    if (command?.includes(value))
      return [{ stepName, field, value, kind: 'self-match' }];
    // The run verifies against the RESOLVED command's echo: `contains: web`
    // with `Values=${APP}` (APP=web) passes on the echoed filter alone.
    const environments = resolved
      .filter((r) => {
        const v = r.resolve(value);
        return v.trim() !== '' && r.command.includes(v);
      })
      .map((r) => r.env);
    if (environments.length > 0)
      return [{ stepName, field, value, kind: 'self-match', environments }];
    if (BARE_NUMBER_RE.test(value.trim()))
      return [{ stepName, field, value, kind: 'bare-number' }];
    const word = value.trim();
    if (
      SINGLE_WORD_RE.test(word) &&
      options.commonWords?.has(word.toLowerCase())
    )
      return [{ stepName, field, value: word, kind: 'common-word' }];
    return [];
  };
  if (typeof expect === 'string' || typeof expect === 'number')
    return check('contains', expect);
  if (typeof expect !== 'object') return [];
  if (Array.isArray(expect))
    return expect.flatMap((e) =>
      lintExpectValues(e, stepName, command, resolved, options),
    );
  return SUBSTRING_FIELDS.flatMap((field) => check(field, expect[field]));
}

/**
 * The step's command per environment it runs in, with `${VAR}` resolved the
 * way the run resolves it (common + environment + step variables). Only for
 * commands that reference a variable: otherwise it is the authored text.
 */
function resolvedCommands(
  operation: Operation,
  step: Step | RollbackStep,
): ResolvedCommand[] {
  const command = step.command;
  if (!command?.includes('${')) return [];
  return (operation.environments ?? [])
    .filter((env) => isStepInScope(step, [env.name]))
    .map((env) => {
      const vars = {
        ...(operation.common_variables ?? {}),
        ...(env.variables ?? {}),
      };
      const resolve = (text: string): string =>
        substituteVariables(text, vars, step.variables);
      return { env: env.name, command: resolve(command), resolve };
    });
}

/**
 * Find `expect` substring checks that can pass without the expected output:
 * text also present in the step's own command (self-match), or a bare short
 * number. Walks every step, sub-step and rollback entry.
 */
export function lintExpectMatches(
  operation: Operation,
  options: ExpectMatchOptions = {},
): ExpectMatchFinding[] {
  const findings: ExpectMatchFinding[] = [];
  const visit = (steps: (Step | RollbackStep)[] | undefined): void => {
    for (const step of steps ?? []) {
      findings.push(
        ...lintExpectValues(
          step.expect,
          step.name ?? '(rollback)',
          step.command,
          resolvedCommands(operation, step),
          options,
        ),
      );
      visit(step.sub_steps);
      if ('rollback' in step) visit(step.rollback);
      for (const variant of Object.values(step.variants ?? {}))
        visit(variant?.rollback);
    }
  };
  visit(operation.steps);
  visit(operation.rollback?.steps);
  return findings;
}

export function formatExpectMatchFinding(f: ExpectMatchFinding): string {
  if (f.kind === 'self-match' && f.environments)
    return `step "${f.stepName}" (expect.${f.field}): "${f.value}" appears in the step's command once \${VAR} is resolved (${f.environments.join(', ')}), so it can match the echoed command line instead of the output. Expect something only the output contains (lines_match with a placeholder checks the shape of a returned value).`;
  if (f.kind === 'self-match')
    return `step "${f.stepName}" (expect.${f.field}): "${f.value}" also appears in the step's command, so it can match the echoed command line instead of the output. Expect something only the output contains.`;
  if (f.kind === 'common-word')
    return `step "${f.stepName}" (expect.${f.field}): "${f.value}" is a common word, so the substring check also matches a line that says "not ${f.value}" or a word that contains it. Expect a token only the intended output prints (an id, a whole status line), or anchor it: equals: '${f.value}' or matches: '^${f.value}$'.`;
  return `step "${f.stepName}" (expect.${f.field}): ${f.value} is a substring check, so it also matches ${f.value}0, 1${f.value} or a timestamp. Use matches: '\\b${f.value}\\b' or equals: '${f.value}'.`;
}
