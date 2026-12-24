import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import yaml from 'js-yaml';
import type { Operation, Step } from '../../models/operation';
import { getUsesImports } from '../../operations/import-scope';
import {
  OPERATION_TOP_LEVEL_KEYS,
  STEP_KEYS,
} from '../../validation/schema-validator';
import { BUILTIN_VARIABLE_NAMES } from '../builtin-variables';
import {
  findDiscardedVerifyKeysInFile,
  formatDiscardedVerifyFinding,
} from '../deprecated-verify';
import { lintEvidenceResults } from '../evidence-lint';
import {
  COMMON_EXPECT_WORDS,
  formatExpectMatchFinding,
  formatExpectShellVarFinding,
  lintExpectMatches,
  lintExpectShellVars,
} from '../expect-lint';
import { formatRegexFinding, lintOperationRegex } from '../regex-lint';
import {
  formatFinding as formatShellcheckFinding,
  isShellcheckAvailable,
  lintOperationCommands,
} from '../shell-lint';
import { type DepIssue, operationNeedsIssues } from '../step-deps';
import {
  capturedVariableNames,
  duplicateStepIds,
  formatDuplicateStepId,
} from '../step-walk';
import { editDistance } from './classify';
import { type RuleSetting, STRING_LIST } from './config';
import {
  expectStrings,
  type OperationRule,
  type OperationRuleContext,
  type RuleHit,
  type StepInfo,
  stepAt,
  type Tier,
  templateRefs,
} from './rule-types';

/** The operation reduced to one step (no sub-steps, no rollback). */
function only(ctx: OperationRuleContext, info: StepInfo): Operation {
  const step = {
    ...info.step,
    sub_steps: undefined,
    rollback: undefined,
    variants: undefined,
  } as Step;
  return { ...ctx.operation, steps: [step], rollback: undefined };
}

/** Run an existing whole-operation check one step at a time, keeping the step. */
function perStep<T>(
  ctx: OperationRuleContext,
  run: (op: Operation) => T[],
  format: (finding: T) => string,
  field?: string,
): RuleHit[] {
  return ctx.all.flatMap((info) =>
    run(only(ctx, info)).map((f) => ({
      message: format(f),
      step: info.step,
      field,
    })),
  );
}

const existing = (
  id: string,
  tier: Tier,
  defaultSeverity: RuleSetting,
  description: string,
  check: OperationRule['check'],
  extra: Partial<OperationRule> = {},
): OperationRule => ({
  kind: 'operation',
  id,
  tier,
  defaultSeverity,
  description,
  inValidate: 'already',
  check,
  ...extra,
});

/** One `needs` analysis per operation, shared by every `deps/*` rule. */
const needsIssuesCache = new WeakMap<object, DepIssue[]>();
function needsIssuesOf(operation: Parameters<typeof operationNeedsIssues>[0]) {
  let issues = needsIssuesCache.get(operation);
  if (!issues) {
    issues = operationNeedsIssues(operation).filter((i) => !i.inVariant);
    needsIssuesCache.set(operation, issues);
  }
  return issues;
}

const depsRule = (
  kind: string,
  tier: Tier,
  severity: RuleSetting,
  what: string,
  extra: Partial<OperationRule> = {},
) =>
  existing(
    `deps/${kind}`,
    tier,
    severity,
    what,
    (ctx) =>
      needsIssuesOf(ctx.operation)
        .filter((i) => i.kind === kind)
        .map((i) => ({
          message: i.message,
          step: i.step,
          field: 'needs',
        })),
    extra,
  );

/** `steps[2].rollback[0]` → ['steps', 2, 'rollback', 0]. */
/** Step fields that are parsed and then read by nothing, with the fix. */
function unusedFields(step: {
  retry?: unknown;
  env?: Record<string, unknown>;
  manual_override?: unknown;
  manual_instructions?: unknown;
  approval?: object;
  type?: string;
}): Array<[field: string, message: string]> {
  const found: Array<[string, string]> = [];
  if (step.retry !== undefined) {
    found.push([
      'retry',
      '`retry:` on a step does nothing: samaritan never re-runs a command. To poll until a check passes, use `expect.retry`.',
    ]);
  }
  if (step.env !== undefined && Object.keys(step.env).length > 0) {
    found.push([
      'env',
      '`env` on a step is not passed to the command (samaritan never runs it) and is not shown anywhere. Say it in the `instruction:`, or set it in `sessions.<name>.env`.',
    ]);
  }
  if (step.manual_override === true) {
    found.push([
      'manual_override',
      '`manual_override` does nothing: no manual or run reads it. Remove it.',
    ]);
  }
  if (step.manual_instructions !== undefined) {
    found.push([
      'manual_instructions',
      '`manual_instructions` is not shown anywhere. Put the text in `instruction:`.',
    ]);
  }
  for (const key of Object.keys(step.approval ?? {})) {
    if (key === 'required') continue;
    // Read by the run's approval bar, which only a `type: approval` step has.
    if (key === 'allow_skip' && step.type === 'approval') continue;
    found.push([
      'approval',
      key === 'approvers'
        ? '`approval.approvers` is not shown or enforced. Name the approver in `reviewer:` or the `instruction:`.'
        : key === 'timeout'
          ? '`approval.timeout` is not enforced. Remove it, or say the deadline in the `instruction:`.'
          : key === 'allow_skip'
            ? '`approval.allow_skip` is read only on a `type: approval` step (it lets `s` skip the approval). Remove it here.'
            : `\`approval.${key}\` is not read: only \`approval.required\` is (and \`allow_skip\` on a \`type: approval\` step). Remove it, or say it in the \`instruction:\`.`,
    ]);
  }
  return found;
}

/** Why a key on a `uses:` entry changes nothing, and what to write instead. */
function ignoredImportKeyMessage(key: string): string {
  const does = `\`${key}:\` on a \`uses:\` entry does nothing`;
  if (key === 'variables') return `${does}. Pass the values with \`with:\`.`;
  if (!STEP_KEYS.includes(key)) {
    const near = ['when', 'with', 'groups', 'uses']
      .map((k) => ({ k, distance: editDistance(k, key) }))
      .sort((a, b) => a.distance - b.distance)[0];
    return near.distance <= 2
      ? `${does} (did you mean \`${near.k}\`?)`
      : `${does}: it is not a field samaritan knows`;
  }
  return `${does}. Set it on the steps in the file, or on a step that holds this import in its \`sub_steps:\`.`;
}

/** Top-level keys of the operation file that nothing reads (`x-…` allowed). */
function unknownTopLevelKeys(file: string): string[] {
  try {
    const raw = yaml.load(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    return Object.keys(raw).filter(
      (k) => !k.startsWith('x-') && !OPERATION_TOP_LEVEL_KEYS.includes(k),
    );
  } catch {
    return [];
  }
}

/**
 * Top-level keys the parser stores on the operation and nothing reads, with
 * what to use instead. In file order.
 */
const UNUSED_TOP_LEVEL: Record<string, string> = {
  tags: '`tags`: not used by any manual, run or report. Remove it, or keep notes under an `x-` key.',
  matrix:
    '`matrix`: not used. To repeat steps per region or environment, use a step `foreach: { matrix: … }`.',
  reporting:
    '`reporting`: not used. Confluence, Slack and email integrations are not implemented (see ROADMAP.md); `samaritan run` writes report.md.',
  last_executed:
    '`last_executed`: not used and not updated by a run. Remove it.',
};

function unusedTopLevelKeys(file: string): Array<[string, string]> {
  try {
    const raw = yaml.load(readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
    return Object.keys(raw).flatMap((k) =>
      UNUSED_TOP_LEVEL[k] ? [[k, UNUSED_TOP_LEVEL[k]] as [string, string]] : [],
    );
  } catch {
    return [];
  }
}

/** Whether the operation file sets `key` at its top level (raw YAML). */
function hasTopLevelKey(file: string, key: string): boolean {
  try {
    const raw = yaml.load(readFileSync(file, 'utf8'));
    return !!raw && typeof raw === 'object' && key in raw;
  } catch {
    return false;
  }
}

function parsePath(text: string): (string | number)[] {
  return [...text.matchAll(/([A-Za-z_]+)|\[(\d+)\]/g)].map((m) =>
    m[2] !== undefined ? Number(m[2]) : m[1],
  );
}

const LEGACY_BUILTINS = ['DATE', 'TIME', 'USER', 'environment'];

/** Programs that set shell variables from `NAME=value` operands. */
const DECLARE_BUILTINS = new Set([
  'export',
  'declare',
  'typeset',
  'local',
  'readonly',
]);

/**
 * Shell variables a step's command sets for the shell itself: `NAME=…` on
 * its own (`NAME=$(…)`) and `export|declare|local|readonly NAME=…`. A prefix
 * assignment (`NAME=1 cmd`) only reaches that one command and is left out,
 * and so is `NAME=${NAME}`, which copies SAMARITAN's value into the shell.
 */
export function shellAssignedNames(info: StepInfo): Set<string> {
  const names = new Set<string>();
  const add = (name: string, value: string) => {
    if (value !== `\${${name}}`) names.add(name);
  };
  for (const cmd of info.commands) {
    if (cmd.executable === '')
      for (const a of cmd.assignments) add(a.name, a.value);
    if (DECLARE_BUILTINS.has(cmd.executable))
      for (const word of cmd.operands) {
        const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(word);
        if (m) add(m[1], m[2]);
      }
  }
  return names;
}

/** `${NAME}` references SAMARITAN fills in a step (command, instruction, expect). */
function stepTemplateRefs(info: StepInfo): Set<string> {
  return new Set([
    ...templateRefs(info.step.command),
    ...templateRefs(info.step.instruction),
    ...expectStrings(info.step.expect).flatMap(templateRefs),
  ]);
}

export const EXISTING_RULES: OperationRule[] = [
  existing(
    'steps/duplicate-id',
    1,
    'error',
    'Two steps (sub-steps included) share an `id`.',
    (ctx) =>
      duplicateStepIds(ctx.operation.steps).map((d) => ({
        message: formatDuplicateStepId(d),
        step: d.steps[1],
        field: 'id',
      })),
  ),
  existing(
    'expect/invalid-regex',
    1,
    'error',
    'An `expect` regex field that does not compile, so the check can never pass.',
    (ctx) =>
      perStep(
        ctx,
        (op) => lintOperationRegex(op).filter((f) => f.level === 'error'),
        formatRegexFinding,
        'expect',
      ),
  ),
  existing(
    'expect/redos-prone',
    2,
    'warning',
    'An `expect` regex with nested unbounded quantifiers (`(a+)+`).',
    (ctx) =>
      perStep(
        ctx,
        (op) => lintOperationRegex(op).filter((f) => f.level !== 'error'),
        formatRegexFinding,
        'expect',
      ),
    { strictSeverity: 'error' },
  ),
  existing(
    'expect/shell-var-never-resolves',
    2,
    'warning',
    'A bare `$NAME` in `expect` that is not an operation variable is compared literally.',
    (ctx) =>
      perStep(ctx, lintExpectShellVars, formatExpectShellVarFinding, 'expect'),
  ),
  existing(
    'expect/token-from-command',
    2,
    'warning',
    'An `expect` substring that also appears in the command can pass on the echoed command line.',
    (ctx) =>
      perStep(
        ctx,
        (op) => lintExpectMatches(op).filter((f) => f.kind === 'self-match'),
        formatExpectMatchFinding,
        'expect',
      ),
  ),
  existing(
    'expect/bare-number',
    2,
    'warning',
    'A bare number in `contains` also matches longer numbers (`2` matches `12`).',
    (ctx) =>
      perStep(
        ctx,
        (op) => lintExpectMatches(op).filter((f) => f.kind === 'bare-number'),
        formatExpectMatchFinding,
        'expect',
      ),
  ),
  existing(
    'expect/common-word',
    3,
    'off',
    'A `contains` / `any_line_contains` (or `expect: <word>`) that is one common status word (`active`, `ready`, `ok`, `error`, …): a substring check also matches `inactive` or `not ready`. Option `words` adds words, `allow` removes built-in ones.',
    (ctx) => {
      const opts =
        (ctx.options[0] as
          | { words?: string[]; allow?: string[] }
          | undefined) ?? {};
      const allow = new Set((opts.allow ?? []).map((w) => w.toLowerCase()));
      const commonWords = new Set(
        [...COMMON_EXPECT_WORDS, ...(opts.words ?? [])]
          .map((w) => w.toLowerCase())
          .filter((w) => !allow.has(w)),
      );
      return perStep(
        ctx,
        (op) =>
          lintExpectMatches(op, { commonWords }).filter(
            (f) => f.kind === 'common-word',
          ),
        formatExpectMatchFinding,
        'expect',
      );
    },
    {
      presetSeverity: 'warning',
      strictSeverity: 'warning',
      inValidate: undefined,
      options: {
        schema: {
          type: 'array',
          maxItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            properties: { words: STRING_LIST, allow: STRING_LIST },
          },
        },
        description:
          '`{ words: [<word>, …], allow: [<word>, …] }`: `words` adds to the built-in list, `allow` takes words out of it (case-insensitive).',
      },
    },
  ),
  depsRule('cycle', 1, 'error', 'Steps whose `needs` form a cycle.'),
  depsRule(
    'self-ref',
    1,
    'error',
    'A step that `needs` itself or a step that contains it.',
  ),
  depsRule('forward-ref', 1, 'error', 'A step that `needs` a later step.'),
  depsRule('unknown-ref', 1, 'error', 'A `needs` entry that names no step.'),
  depsRule(
    'env-excluded',
    1,
    'error',
    'A `needs` entry whose step `when:` leaves out of an environment the dependent step runs in.',
  ),
  depsRule(
    'rollback-forward-ref',
    1,
    'error',
    'A rollback entry that `needs` a step of the forward flow (a rollback list is its own scope).',
  ),
  depsRule(
    'ambiguous-ref',
    2,
    'warning',
    'A `needs` entry that matches several steps.',
  ),
  existing(
    'compat/discarded-verify',
    2,
    'warning',
    'Keys under a deprecated `verify:` that the parser discards.',
    (ctx) =>
      findDiscardedVerifyKeysInFile(ctx.operationFile).map((f) => ({
        message: formatDiscardedVerifyFinding(f),
        path: [...parsePath(f.path), 'verify'],
      })),
  ),
  existing(
    'evidence/results',
    2,
    'warning',
    '`evidence.results` entries for an unknown environment, a missing file or a mismatched type.',
    (ctx) =>
      perStep(
        ctx,
        (op) => lintEvidenceResults(op, dirname(resolve(ctx.operationFile))),
        (message) => message,
        'evidence',
      ),
  ),
  existing(
    'evidence/no-types',
    2,
    'warning',
    '`evidence.required` with no `evidence.types`: the operator is not told what to record.',
    (ctx) =>
      ctx.all
        .filter(
          (i) =>
            i.step.evidence?.required &&
            (i.step.evidence.types ?? []).length === 0,
        )
        .map((i) => ({
          message: `${stepAt(i)}: evidence required but no evidence types specified`,
          step: i.step,
          field: 'evidence',
        })),
  ),
  existing(
    'shell/shellcheck',
    2,
    'off',
    'shellcheck over every `command` and `script` (needs shellcheck on PATH; skipped otherwise).',
    (ctx) =>
      isShellcheckAvailable()
        ? ctx.all.flatMap((info) =>
            lintOperationCommands(only(ctx, info), ctx.operationFile).map(
              (f) => ({
                message: formatShellcheckFinding(f),
                step: info.step,
                field: f.source,
                commandLine: f.source === 'command' ? f.line : undefined,
              }),
            ),
          )
        : [],
    { presetSeverity: 'warning', strictSeverity: 'warning' },
  ),
  existing(
    'vars/undefined',
    2,
    'warning',
    'A `${NAME}` that no environment, `common_variables`, group, step `variables`, built-in or `capture:` defines.',
    (ctx) => {
      const captured = capturedVariableNames(ctx.all.map((i) => i.step));
      // A name a command assigns is `vars/shell-assigned`'s to report.
      const shellAssigned = new Set(
        ctx.all.flatMap((i) => [...shellAssignedNames(i)]),
      );
      const hits: RuleHit[] = [];
      for (const info of ctx.all) {
        for (const name of stepTemplateRefs(info)) {
          if (
            info.declaredVariables.has(name) ||
            captured.has(name) ||
            shellAssigned.has(name) ||
            LEGACY_BUILTINS.includes(name)
          )
            continue;
          hits.push({
            message: `${stepAt(info)}: \`\${${name}}\` is not defined in any environment and no step captures it`,
            step: info.step,
          });
        }
      }
      return hits;
    },
  ),
  existing(
    'vars/shell-assigned',
    2,
    'warning',
    "A `${NAME}` where a step's command sets `NAME` in the shell (`NAME=$(…)`, `export NAME=…`). SAMARITAN puts its own value in `${NAME}` (the declared one, or the one `run` asks for) before the shell sees the command, so the value the shell assigned is never used. `$NAME` reads the shell variable.",
    (ctx) => {
      const setBy = new Map<string, StepInfo>();
      for (const info of ctx.all)
        for (const name of shellAssignedNames(info))
          if (!setBy.has(name)) setBy.set(name, info);
      const hits: RuleHit[] = [];
      for (const info of ctx.all) {
        for (const name of stepTemplateRefs(info)) {
          const source = setBy.get(name);
          if (!source) continue;
          const where =
            source === info ? 'this step' : `step "${source.stepName}"`;
          const value = info.declaredVariables.has(name)
            ? 'its declared value'
            : 'the value `run` asks for at the start';
          hits.push({
            message: `${stepAt(info)}: \`\${${name}}\` is filled in by SAMARITAN (${value}) before the shell runs the command, so the \`${name}=…\` in ${where} never reaches it. Write \`$${name}\` to read the shell variable (it lives only in that shell: another pane or a \`resume\` in a new shell loses it), or drop the assignment and give the value as a variable (\`--var ${name}=…\`).`,
            step: info.step,
          });
        }
      }
      return hits;
    },
    { inValidate: 'warning' },
  ),
  existing(
    'vars/shadows-builtin',
    2,
    'warning',
    'A user variable named like a built-in run-time variable (`CURRENT_DATE`, …): the user value wins.',
    (ctx) => {
      const builtins = new Set<string>(BUILTIN_VARIABLE_NAMES);
      const scopes: Record<string, unknown>[] = [
        ctx.operation.common_variables ?? {},
        ...Object.values(ctx.operation.variables ?? {}),
        ...ctx.all.map((i) => (i.step as Step).variables ?? {}),
      ];
      const shadowed = new Set(
        scopes
          .flatMap((vars) => Object.keys(vars ?? {}))
          .filter((k) => builtins.has(k)),
      );
      return [...shadowed].map((name) => ({
        message: `Variable '${name}' shadows a built-in run-time variable; your value will be used instead of the built-in`,
      }));
    },
  ),
  existing(
    'rollback/empty',
    2,
    'warning',
    'A rollback entry with no `command`, `script`, `instruction` or `sub_steps`: choosing it does nothing.',
    (ctx) =>
      ctx.all
        .filter(
          (i) =>
            i.rollback &&
            !i.step.command &&
            !i.step.script &&
            !i.step.instruction &&
            // A gate is something to do.
            i.step.type !== 'approval' &&
            i.step.confirm === undefined &&
            !i.step.evidence?.required &&
            (i.step.sub_steps ?? []).length === 0,
        )
        .map((i) => ({
          message: `${stepAt(i)}: rollback entry has nothing to do (no command, script, instruction or sub-steps)`,
          step: i.step,
        })),
    { inValidate: 'warning' },
  ),
  existing(
    'style/hardcoded-env',
    3,
    'off',
    'An environment name written literally in a command or instruction (outside `${…}`): the step does the same thing in every environment.',
    (ctx) => {
      const envs = ctx.environments.filter((e) => e.length >= 3);
      const hits: RuleHit[] = [];
      for (const info of ctx.all) {
        for (const [field, text] of [
          ['command', info.step.command],
          ['instruction', info.step.instruction],
        ] as const) {
          if (!text) continue;
          const plain = text.replace(/\$\{[^}]*\}/g, '');
          const found = envs.find((e) =>
            new RegExp(
              `(^|[^A-Za-z0-9_-])${e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`,
            ).test(plain),
          );
          if (!found) continue;
          hits.push({
            message: `${stepAt(info)}: environment name '${found}' is hardcoded in the ${field}; use a variable`,
            step: info.step,
            field,
          });
        }
      }
      return hits;
    },
    { strictSeverity: 'warning', presetSeverity: 'warning' },
  ),
  existing(
    'style/hardcoded-identity',
    3,
    'warning',
    'An account id inside an ARN (`arn:…:123456789012:…`), a personal `admin.<name>` account, or a name from `lint.identities` written literally in a command or instruction. A bare 12-digit number (an image tag) is not flagged.',
    (ctx) => {
      const names = ctx.config.identities;
      const hits: RuleHit[] = [];
      for (const info of ctx.all) {
        for (const [field, text] of [
          ['command', info.step.command],
          ['instruction', info.step.instruction],
        ] as const) {
          if (!text) continue;
          const arn = /arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:(\d{12}):/.exec(
            text,
          );
          if (arn) {
            hits.push({
              message: `${stepAt(info)}: account id ${arn[1]} is hardcoded in an ARN; use a variable`,
              step: info.step,
              field,
            });
          }
          const who = names.find((n) =>
            new RegExp(
              `(^|[^A-Za-z0-9_.-])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^A-Za-z0-9_-])`,
            ).test(text),
          );
          if (who) {
            hits.push({
              message: `${stepAt(info)}: '${who}' (from lint.identities) is hardcoded in the ${field}`,
              step: info.step,
              field,
            });
          }
          // A personal admin account (`admin.alice`, `admin.alice@example.com`).
          // One label after `admin.` (not a dotted host like admin.example.com).
          const admin =
            /(^|[^A-Za-z0-9_./-])(admin\.[A-Za-z][\w-]*)(?=@|\s|$|["':])/.exec(
              text,
            );
          if (admin) {
            hits.push({
              message: `${stepAt(info)}: personal admin account '${admin[2]}' is hardcoded in the ${field}; use a variable`,
              step: info.step,
              field,
            });
          }
        }
      }
      return hits;
    },
    { inValidate: 'warning' },
  ),
  {
    kind: 'operation',
    id: 'compat/unused-field',
    tier: 2,
    defaultSeverity: 'warning',
    inValidate: 'warning',
    description:
      'A field the parser accepts but nothing reads: step `retry`, `env`, `manual_override`, `manual_instructions`, any `approval` key but `required` (and `allow_skip` on a `type: approval` step); a key on a `uses:` entry other than `with`, `when`, `groups` and its label (`if`, `needs`, `pic`, a typo); top-level `tags`, `matrix`, `reporting`, `last_executed`.',
    check: (ctx) => [
      ...ctx.all.flatMap((info) =>
        unusedFields(info.step).map(([field, message]) => ({
          message: `step "${info.stepName}": ${message}`,
          step: info.step,
          field,
        })),
      ),
      ...getUsesImports(ctx.operation).flatMap((entry) =>
        entry.ignoredKeys.map((key) => ({
          message: `uses: ${entry.uses}: ${ignoredImportKeyMessage(key)}`,
          source: entry.source,
          field: key,
        })),
      ),
      ...unusedTopLevelKeys(ctx.operationFile).map(([key, message]) => ({
        message,
        path: [],
        field: key,
      })),
    ],
  },
  {
    kind: 'operation',
    id: 'schema/unknown-key',
    tier: 1,
    defaultSeverity: 'warning',
    inValidate: 'warning',
    description:
      'A top-level key samaritan does not read (a typo such as `rolback:` silently drops the rollback plan). `x-` keys are allowed.',
    check: (ctx) =>
      unknownTopLevelKeys(ctx.operationFile).map((key) => {
        const near = OPERATION_TOP_LEVEL_KEYS.find(
          (k) => editDistance(k, key) <= 2,
        );
        return {
          message: near
            ? `unknown top-level key \`${key}\` (did you mean \`${near}\`?): samaritan ignores it`
            : `unknown top-level key \`${key}\`: samaritan ignores it. Prefix it with \`x-\` if it only holds YAML anchors or notes.`,
          path: [],
          field: key,
        };
      }),
  },
  {
    kind: 'operation',
    id: 'compat/common-variables',
    tier: 3,
    defaultSeverity: 'off',
    strictSeverity: 'warning',
    presetSeverity: 'warning',
    description:
      'Top-level `common_variables:`, the older name of `variables:`.',
    check: (ctx) =>
      hasTopLevelKey(ctx.operationFile, 'common_variables')
        ? [
            {
              message:
                '`common_variables:` is the older name of `variables:`. Rename it to `variables:` (when both set a name, `common_variables` wins).',
              path: ['common_variables'],
            },
          ]
        : [],
  },
];
