import type { CaptureRule, Step } from '../../models/operation';
import { getUsesImports, type UsesImport } from '../../operations/import-scope';
import { authoredWhenOf } from '../../operations/step-source';
import { isSectionHeading, stepDisplayName } from '../step-walk';
import {
  baseName,
  describeCommand,
  isBackup,
  mentionsAny,
  redirectsStdout,
  trapParts,
} from './classify';
import {
  compilePattern,
  hasOption,
  matchesPattern,
  type NormalizedCommand,
  parseCommands,
  patternError,
} from './command-model';
import { STRING_LIST } from './config';
import { compareKeys, describeKey, type ResourceKey } from './resource-key';
import {
  type AnyStep,
  commandHit,
  envsOf,
  expectChecks,
  expectStrings,
  fieldIn,
  type OperationRule,
  type OperationRuleContext,
  OUTPUT_CHECKS,
  outputCommand,
  type RuleHit,
  runsIn,
  type StepInfo,
  sessionOf,
  stepAt,
  stepOrBase,
  templateRefs,
  topLevel,
} from './rule-types';
import { awsOperation } from './tools/aws';
import type { OpenedPair } from './tools/registry';

// ── helpers ─────────────────────────────────────────────────────────────────

/** Capture name → forward steps that capture it. */
function producers(ctx: OperationRuleContext): Map<string, StepInfo[]> {
  const map = new Map<string, StepInfo[]>();
  for (const info of ctx.all) {
    for (const name of Object.keys((info.step as Step).capture ?? {})) {
      map.set(name, [...(map.get(name) ?? []), info]);
    }
  }
  return map;
}

/** `${NAME}` references a step makes (command, instruction, expect). */
function referencedNames(step: AnyStep): Set<string> {
  return new Set([
    ...templateRefs(step.command),
    ...templateRefs(step.instruction),
    ...expectStrings(step.expect).flatMap(templateRefs),
  ]);
}

/** Names read through `expect.equals_captured`. */
function equalsCaptured(step: AnyStep): string[] {
  return expectChecks(step.expect)
    .map((c) => c.equals_captured)
    .filter((v): v is string => typeof v === 'string');
}

const hit = (info: StepInfo, message: string, field?: string): RuleHit => ({
  message: `${stepAt(info)}: ${message}`,
  step: info.step,
  field,
});

/** The order a rollback entry runs after: its owner's; global rollback: last. */
function effectiveOrder(info: StepInfo, ctx: OperationRuleContext): number {
  if (!info.rollback) return info.order;
  if (info.owner) {
    return ctx.forward.find((f) => f.step === info.owner)?.order ?? Infinity;
  }
  return Infinity;
}

// ── captures and variables ──────────────────────────────────────────────────

const forwardVar: OperationRule = {
  kind: 'operation',
  id: 'flow/forward-var',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A `${NAME}` used before the step that captures it (`capture:`) has run. At run time the reference fails: the value does not exist yet.',
  check(ctx) {
    const byName = producers(ctx);
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      const at = effectiveOrder(info, ctx);
      if (at === Infinity) continue;
      const expectRefs = new Set(
        expectStrings(info.step.expect).flatMap(templateRefs),
      );
      for (const name of referencedNames(info.step)) {
        if (info.declaredVariables.has(name)) continue;
        const from = (byName.get(name) ?? []).filter((p) => !p.rollback);
        if (from.length === 0) continue;
        const ready = from.some(
          (p) =>
            p.order < at ||
            (p.step === info.step && expectRefs.has(name)) ||
            (info.rollback && p.order === at),
        );
        if (ready) continue;
        hits.push(
          hit(
            info,
            `\`\${${name}}\` is used before step "${from[0].stepName}" captures it`,
          ),
        );
      }
    }
    return hits;
  },
};

const unproducedCapture: OperationRule = {
  kind: 'operation',
  id: 'flow/unproduced-capture',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A capture that is read but never produced: `expect.equals_captured` naming no `capture:`, or a `${NAME}` whose only capturing steps do not run in an environment where the reading step does ("producer may not execute").',
  check(ctx) {
    const byName = producers(ctx);
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      for (const name of equalsCaptured(info.step)) {
        if (!byName.has(name)) {
          hits.push(
            hit(
              info,
              `\`equals_captured: ${name}\` reads a capture no step produces`,
              'expect',
            ),
          );
        }
      }
      const names = new Set([
        ...equalsCaptured(info.step),
        ...[...referencedNames(info.step)].filter(
          (n) => !info.declaredVariables.has(n),
        ),
      ]);
      for (const name of names) {
        const from = byName.get(name);
        if (!from) continue;
        const missing = ctx.environments.filter(
          (env) =>
            runsIn(info, env) &&
            !from.some((p) => {
              const capture = fieldIn(p, 'capture', env) as
                | Record<string, unknown>
                | undefined;
              return capture !== undefined && name in capture;
            }),
        );
        if (missing.length === 0) continue;
        hits.push(
          hit(
            info,
            `\`${name}\` is captured only by step${from.length > 1 ? 's' : ''} ${from.map((p) => `"${p.stepName}"`).join(', ')}, which may not execute in ${missing.map((e) => `'${e}'`).join(', ')} (\`when:\`)`,
          ),
        );
      }
    }
    return hits;
  },
};

/** Number of capture groups in a pattern, or undefined if it does not compile. */
export function captureGroupCount(pattern: string): number | undefined {
  try {
    return (new RegExp(`(?:${pattern})|`).exec('')?.length ?? 1) - 1;
  } catch {
    return undefined;
  }
}

const captureGroupOob: OperationRule = {
  kind: 'operation',
  id: 'flow/capture-group-oob',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    "A `capture:` rule that can never set its variable: `group` beyond the pattern's groups, a pattern that does not compile, or neither `pattern` nor `line`.",
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      const capture = (info.step as Step).capture ?? {};
      for (const [name, rule] of Object.entries(capture) as [
        string,
        CaptureRule,
      ][]) {
        if (rule?.pattern === undefined) {
          if (rule?.line !== 'first' && rule?.line !== 'last') {
            hits.push(
              hit(
                info,
                `capture \`${name}\` has neither \`pattern\` nor \`line\`; it is never set`,
                'capture',
              ),
            );
          }
          continue;
        }
        const groups = captureGroupCount(rule.pattern);
        const group = rule.group ?? 1;
        if (groups === undefined) {
          hits.push(
            hit(
              info,
              `capture \`${name}\`: pattern \`${rule.pattern}\` does not compile; it is never set`,
              'capture',
            ),
          );
        } else if (group > groups) {
          hits.push(
            hit(
              info,
              `capture \`${name}\` takes group ${group}, but \`${rule.pattern}\` has ${groups} group${groups === 1 ? '' : 's'}; it is never set`,
              'capture',
            ),
          );
        }
      }
    }
    return hits;
  },
};

const sessionUndeclared: OperationRule = {
  kind: 'operation',
  id: 'flow/session-undeclared',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A step `session:` (after `${VAR}` resolution per environment) that names no entry under `sessions:`.',
  check(ctx) {
    const declared = new Set(Object.keys(ctx.operation.sessions ?? {}));
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      const bad = new Map<string, string[]>();
      for (const env of ctx.environments) {
        const raw = fieldIn(info, 'session', env);
        if (!raw) continue;
        const vars: Record<string, unknown> = {
          ...(ctx.operation.common_variables ?? {}),
          ...(ctx.operation.variables?.[env] ?? {}),
          ...((info.step as Step).variables ?? {}),
        };
        const value = raw.replace(/\$\{(\w+)\}/g, (m, n) =>
          vars[n] === undefined ? m : String(vars[n]),
        );
        if (value.includes('${') || declared.has(value)) continue;
        bad.set(value, [...(bad.get(value) ?? []), env]);
      }
      for (const [value, envs] of bad) {
        const where =
          envs.length === ctx.environments.length && info.onlyEnv === undefined
            ? ''
            : ` in ${envs.map((e) => `'${e}'`).join(', ')}`;
        hits.push(
          hit(
            info,
            `session \`${value}\`${where} is not declared under \`sessions:\`${declared.size ? ` (declared: ${[...declared].join(', ')})` : ''}`,
            'session',
          ),
        );
      }
    }
    return hits;
  },
};

const importLabel = (entry: UsesImport): string => `uses: ${entry.uses}`;

const whenUndeclared: OperationRule = {
  kind: 'operation',
  id: 'flow/when-undeclared',
  tier: 1,
  defaultSeverity: 'error',
  inValidate: 'warning',
  description:
    'A `when:` that names an environment the operation does not declare under `environments:`.',
  check(ctx) {
    // Every declared one: `ctx.environments` is only this config's group.
    const declared = new Set(
      (ctx.operation.environments ?? []).map((e) => e.name),
    );
    const problem = (when: string[] | undefined, what: string) => {
      const unknown = (when ?? []).filter((env) => !declared.has(env));
      if (unknown.length === 0) return undefined;
      const never = unknown.length === when?.length;
      return `\`when:\` names ${unknown.map((e) => `'${e}'`).join(', ')}, not declared under \`environments:\` (declared: ${[...declared].join(', ') || 'none'})${never ? `; the ${what} in no environment` : ''}`;
    };
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      // A variant repeats its base step's `when`: checked once, on the base.
      // Its rollback entries have their own.
      if (info.base !== undefined) continue;
      const message = problem(authoredWhenOf(info.step), 'step runs');
      if (message) hits.push(hit(info, message, 'when'));
    }
    // Only entries in a shared file get here: in the operation's own file an
    // undeclared name stops the parse (`importScopeErrors`).
    for (const entry of getUsesImports(ctx.operation)) {
      for (const when of entry.whens) {
        const message = problem(when, 'imported steps run');
        if (message)
          hits.push({
            message: `${importLabel(entry)}: ${message}`,
            source: entry.source,
            field: 'when',
          });
      }
      // Steps the import left out are not in `ctx.all`.
      for (const step of entry.leftOut) {
        const own = problem(step.when, 'step runs');
        if (own)
          hits.push({
            message: `step "${step.name ?? '(rollback)'}": ${own}`,
            source: step.source,
            field: 'when',
          });
      }
    }
    return hits;
  },
};

const usesLeavesOut: OperationRule = {
  kind: 'operation',
  id: 'flow/uses-leaves-out',
  tier: 1,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A `uses:` entry whose `when:` shares no environment with a step of the file: that step is not added (and takes no step number). Also an import none of whose steps run in a declared environment. Say it is meant with a disable comment, or split the file.',
  check: (ctx) => {
    const declared = new Set(
      (ctx.operation.environments ?? []).map((e) => e.name),
    );
    return getUsesImports(ctx.operation).flatMap((entry) => {
      const total = entry.kept.length + entry.leftOut.length;
      const runs = entry.kept.some((when) => when.some((e) => declared.has(e)));
      if (total === 0 || (runs && entry.leftOut.length === 0)) return [];
      const when = [...new Set(entry.whens.flat())].join(', ');
      const names = [
        ...new Set(
          entry.leftOut.map(
            (s) => `"${s.name ?? '(unnamed)'}" (${(s.when ?? []).join(', ')})`,
          ),
        ),
      ].join(', ');
      return [
        {
          message: runs
            ? `${importLabel(entry)}: \`when: [${when}]\` leaves out ${names}: no environment in common, so it is not added and later steps move up`
            : `${importLabel(entry)}: \`when: [${when}]\` leaves no step that runs in a declared environment${names ? ` (left out: ${names})` : ''}`,
          source: entry.source,
          field: 'when',
        },
      ];
    });
  },
};

// ── state changes ───────────────────────────────────────────────────────────

const verifies = (info: StepInfo | undefined): boolean =>
  !!info &&
  (info.step.expect !== undefined ||
    info.step.confirm !== undefined ||
    !!info.step.evidence?.required);

/** A `confirm` that makes the operator type what they saw (`result: required`). */
const confirmRecordsResult = (info: StepInfo): boolean => {
  const confirm = info.step.confirm as unknown;
  return (
    typeof confirm === 'object' &&
    confirm !== null &&
    (confirm as { result?: string }).result === 'required'
  );
};

/** `verifies`, where a `confirm` counts only when it records a result. */
const verifiesWithResult = (info: StepInfo | undefined): boolean =>
  !!info &&
  (info.step.expect !== undefined ||
    !!info.step.evidence?.required ||
    confirmRecordsResult(info));

type ConfirmMode = 'any' | 'with-result';

const mutateWithoutVerify: OperationRule = {
  kind: 'operation',
  id: 'flow/mutate-without-verify',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A step that changes state (kubectl apply, aws create-/delete-, git push, systemctl restart, …) with no `expect`, `confirm` or required evidence on it or on the next step. With the option `{ confirm: with-result }`, a `confirm` counts only when it has `result: required`: a bare confirm records that someone answered, not what the change did.',
  options: {
    schema: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          confirm: { type: 'string', enum: ['any', 'with-result'] },
        },
      },
    },
    description:
      '`{ confirm: with-result }` (default `{ confirm: any }`): `with-result` counts a `confirm` as the check only when it has `result: required`.',
  },
  check(ctx) {
    const mode: ConfirmMode =
      (ctx.options[0] as { confirm?: ConfirmMode } | undefined)?.confirm ??
      'any';
    const checked = mode === 'with-result' ? verifiesWithResult : verifies;
    const steps = ctx.forward.filter((f) => f.text || verifies(f));
    const hits: RuleHit[] = [];
    steps.forEach((info, k) => {
      const mutation = info.commands.find((c) => ctx.tools.isMutating(c));
      const next = steps[k + 1];
      if (!mutation || checked(info) || checked(next)) return;
      const what = describeCommand(mutation, ctx.tools);
      // Only a bare `confirm` (here or on the next step) stands for the check.
      const bareConfirm = verifies(info) || verifies(next);
      hits.push(
        commandHit(
          info,
          mutation,
          bareConfirm
            ? `\`${what}\` changes state, and the only check on this step or the next is a \`confirm\` that records no result; add an \`expect\`, required evidence, a read-back step, or \`result: required\` on the confirm`
            : `\`${what}\` changes state, and neither this step nor the next checks the result (\`expect\`, \`confirm\`, required evidence)`,
        ),
      );
    });
    return hits;
  },
};

// ── reads nobody checks, commands run twice ─────────────────────────────────

/**
 * Something looks at what the step printed: `expect`, `confirm`, `capture`
 * or required evidence (a variant's base step's count too).
 */
const checksOutput = (info: StepInfo): boolean =>
  Object.values(OUTPUT_CHECKS).some((check) => stepOrBase(info, check));

const readWithoutVerify: OperationRule = {
  kind: 'operation',
  id: 'flow/read-without-verify',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  strictSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A step whose commands only read state (`kubectl get`, `aws … describe-*`, `systemctl status`, `cat`) with nothing that checks what they print: no `expect`, `confirm`, `capture` or required evidence, so a wrong result passes unless someone reads it. A step that changes state is left to `flow/mutate-without-verify`: one finding per step, never two. Output redirected to a file and `type: approval` steps count as checked.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      if (!info.text) continue;
      if (info.commands.some((c) => ctx.tools.isMutating(c))) continue;
      const top = topLevel(info);
      const read = top.find((c) => ctx.tools.isRead(c));
      if (!read || checksOutput(info)) continue;
      if ((info.step as { type?: string }).type === 'approval') continue;
      const last = top[top.length - 1];
      if (last && redirectsStdout(last)) continue;
      hits.push(
        commandHit(
          info,
          read,
          `\`${describeCommand(read, ctx.tools)}\` reads state and nothing checks what it prints; add an \`expect\` (or \`confirm\`, \`capture\`, required evidence)`,
        ),
      );
    }
    return hits;
  },
};

/**
 * Variables a step sees from itself and the steps around it (`foreach`
 * items). A variant already carries its base step's.
 */
function stepVariables(info: StepInfo): Record<string, unknown> {
  const chain = [
    ...info.ancestors,
    ...(info.owner ? [info.owner] : []),
    info.step,
  ];
  return Object.assign(
    {},
    ...chain.map((s) => (s as Step).variables ?? {}),
  ) as Record<string, unknown>;
}

/** A command with the step's `${NAME}`s put in; option order does not count. */
function commandIdentity(
  cmd: NormalizedCommand,
  vars: Record<string, unknown>,
): string {
  const sub = (word: string) =>
    word.replace(/\$\{(\w+)\}/g, (whole, name: string) =>
      Object.hasOwn(vars, name) ? String(vars[name]) : whole,
    );
  return JSON.stringify([
    cmd.executable,
    cmd.assignments.map((a) => `${a.name}=${sub(a.value)}`).sort(),
    cmd.options.map((o) => `${o.name}=${sub(o.value ?? '')}`).sort(),
    cmd.operands.map(sub),
    cmd.redirects.map((r) => `${r.op}${sub(r.target)}`),
  ]);
}

/** A parent that only groups sub-steps: not something the operator does. */
const groupsOnly = (info: StepInfo): boolean => isSectionHeading(info.step);

/** `NAME=$(read …)` in one step: the read that sets a shell variable. */
interface Derivation {
  name: string;
  /** The commands inside the substitution, in parse order. */
  cmds: NormalizedCommand[];
  /** Its reads (`isRead`), and what each looks at (undefined: unknown). */
  reads: NormalizedCommand[];
  keys: (ResourceKey | undefined)[];
  identity: string;
}

/**
 * The step's derivations: a variable set from a command substitution whose
 * commands only read (some `isRead`, the rest `isInert`, such as `jq`).
 */
function derivationsOf(
  info: StepInfo,
  tools: OperationRuleContext['tools'],
): Derivation[] {
  const byName = new Map<string, NormalizedCommand[]>();
  for (const cmd of info.commands) {
    if (!cmd.assignedTo) continue;
    const list = byName.get(cmd.assignedTo);
    if (list) list.push(cmd);
    else byName.set(cmd.assignedTo, [cmd]);
  }
  const vars = stepVariables(info);
  return [...byName].flatMap(([name, cmds]) => {
    const reads = cmds.filter((c) => tools.isRead(c));
    if (
      !reads.length ||
      cmds.some((c) => !tools.isRead(c) && !tools.isInert(c))
    )
      return [];
    return [
      {
        name,
        cmds,
        reads,
        keys: reads.map((c) => tools.resourceKey(c)),
        identity: JSON.stringify([
          name,
          ...cmds.map((c) => commandIdentity(c, vars)),
        ]),
      },
    ];
  });
}

/** A command that may change state: not a read, not inert, not `NAME=…`. */
const mayChange = (
  cmd: NormalizedCommand,
  tools: OperationRuleContext['tools'],
): boolean =>
  cmd.executable !== '' && !tools.isRead(cmd) && !tools.isInert(cmd);

/**
 * Could `change` alter what `d` reads? Only a change, by the same tool, of
 * another resource of the same kind cannot (`kubectl scale deployment/b`
 * between two reads of `deployment/a`). Kinds are related (a deployment
 * owns pods, `helm` changes services), so anything else counts.
 */
function mayAffect(
  change: NormalizedCommand,
  d: Derivation,
  tools: OperationRuleContext['tools'],
): boolean {
  if (!tools.isMutating(change)) return true;
  const changed = tools.resourceKey(change);
  if (!changed) return true;
  return d.reads.some((read, i) => {
    const key = d.keys[i];
    return (
      !key ||
      !tools.sameTool(change, read) ||
      key.kind === undefined ||
      key.kind !== changed.kind ||
      compareKeys(changed, key) !== 'different'
    );
  });
}

/** The `uses:` expansion a step came from (innermost), if any. */
const usesScopeOf = (info: StepInfo): string | undefined =>
  (info.step as Step).usesScope?.at(-1);

/** How a step is named in `needs:`. */
const needsRef = (info: StepInfo): string => {
  const step = (info.base ?? info).step as Step;
  return step.id ?? step.name ?? '';
};

/**
 * Can `later` list `earlier` in `needs:`? Forward: `earlier` sits on
 * `later`'s level or an enclosing one (its ancestors are a prefix of
 * `later`'s, as `nestedScopes` resolves a ref) and does not contain it.
 * Rollback: entries of one list with the same parent.
 */
const canNeed = (earlier: StepInfo, later: StepInfo): boolean =>
  earlier.rollback
    ? earlier.ancestors.at(-1) === later.ancestors.at(-1)
    : earlier.ancestors.every((a, k) => later.ancestors[k] === a) &&
      !later.ancestors.includes(earlier.step);

/**
 * Does `ref` on `later` name another step than `earlier`? The level nearest
 * `later` with a match wins, so a sibling of the same name hides `earlier`.
 */
const isShadowed = (
  ref: string,
  earlier: StepInfo,
  later: StepInfo,
  steps: StepInfo[],
): boolean =>
  steps.some((s) => {
    const { id, name } = (s.base ?? s).step as Step;
    return (
      (id === ref || name === ref) &&
      canNeed(s, later) &&
      s !== later &&
      s.ancestors.length > earlier.ancestors.length
    );
  });

/** The message for a derivation `later` repeats from `earlier`. */
function rederiveMessage(
  d: Derivation,
  earlier: StepInfo,
  later: StepInfo,
  steps: StepInfo[],
  tools: OperationRuleContext['tools'],
): string {
  const read = d.reads[0];
  const noun = later.rollback ? 'rollback entry' : 'step';
  const ref = needsRef(earlier);
  const head = `\`${d.name}=$(${describeCommand(read, tools)} …)\` derives \`${d.name}\` again, as ${noun} "${stepDisplayName(earlier.step)}" did, and nothing in between changes what it reads`;
  const needs = ((later.base ?? later).step as Step).needs ?? [];
  const names = !!ref && !isShadowed(ref, earlier, later, steps);
  if (names && needs.includes(ref)) {
    return `${head}; this ${noun} already \`needs\` it, so remove the copy`;
  }
  if (names && canNeed(earlier, later)) {
    return `${head}; derive it once and give this ${noun} \`needs: [${ref}]\` (the run walks that ${noun} first when it has not run), or list the command in the rule's \`allow\` option if the repeat is on purpose`;
  }
  return `${head}; derive it once and remove the copy, or list the command in the rule's \`allow\` option if the repeat is on purpose`;
}

/**
 * Repeated derivations in one walk: the same `NAME=$(read)` in an earlier
 * step of the same session and `uses:` expansion, when nothing between
 * them may change what it reads.
 */
function repeatedDerivations(
  steps: StepInfo[],
  tools: OperationRuleContext['tools'],
  allowed: (cmd: NormalizedCommand) => boolean,
  found: Map<NormalizedCommand, RuleHit>,
): void {
  let derived: { info: StepInfo; d: Derivation }[] = [];
  for (const info of steps) {
    if (!info.text) {
      if (!groupsOnly(info)) derived = [];
      continue;
    }
    const changes = info.commands.filter((c) => mayChange(c, tools));
    const ours = derivationsOf(info, tools).filter(
      (d) => !changes.some((c) => mayAffect(c, d, tools)),
    );
    for (const d of ours) {
      const earlier = derived.find(
        (e) =>
          e.info !== info &&
          e.d.identity === d.identity &&
          sessionOf(e.info) === sessionOf(info) &&
          usesScopeOf(e.info) === usesScopeOf(info),
      );
      const at = d.reads[0];
      if (!earlier || d.cmds.some(allowed) || found.has(at)) continue;
      found.set(
        at,
        commandHit(
          info,
          at,
          rederiveMessage(d, earlier.info, info, steps, tools),
        ),
      );
    }
    derived = derived.filter(
      (e) => !changes.some((c) => mayAffect(c, e.d, tools)),
    );
    derived.push(...ours.map((d) => ({ info, d })));
  }
}

const duplicateCommand: OperationRule = {
  kind: 'operation',
  id: 'flow/duplicate-command',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    "A command that an earlier step already ran, with the same `expect`, when nothing in between could change what it shows: every command between them only reads, and no step between is done by hand. Usually a copy-paste leftover. Compared after the step's own `${VAR}`s are put in (so `foreach` items differ), option order ignored, per environment and inside each rollback list. A read repeated after a change, a wait or a manual step is not reported. Also a variable derived again (`NAME=$(read)`) in the same session and `uses:` copy, with only reads or `inert` commands (`echo`, `jq`) in between: the message names the step to list in `needs:`. Checks repeated on purpose (an identity check at a phase boundary) go in the `allow` option.",
  options: {
    schema: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          allow: STRING_LIST,
        },
      },
    },
    description:
      '`{ allow: [<pattern>, …] }`: commands that may repeat, as `cmd/banned`-style patterns (`aws sts get-caller-identity`).',
    check: (options) =>
      patternError(
        (options[0] as { allow?: string[] } | undefined)?.allow ?? [],
      ),
  },
  check(ctx) {
    const allow = (
      (ctx.options[0] as { allow?: string[] } | undefined)?.allow ?? []
    ).map((p) => compilePattern(p, ctx.tools.specOf));
    // A step's commands keep their identity in every environment.
    const identities = new Map<NormalizedCommand, string>();
    const identityOf = (info: StepInfo, cmd: NormalizedCommand) => {
      let identity = identities.get(cmd);
      if (identity === undefined) {
        identity =
          commandIdentity(cmd, stepVariables(info)) +
          (cmd === outputCommand(info)
            ? JSON.stringify(info.step.expect ?? null)
            : '');
        identities.set(cmd, identity);
      }
      return identity;
    };
    const found = new Map<NormalizedCommand, RuleHit>();
    const allowed = (cmd: NormalizedCommand) =>
      allow.some((p) => matchesPattern(p, cmd));
    for (const env of envsOf(ctx)) {
      for (const steps of sequencesIn(ctx, env, true)) {
        repeatedDerivations(steps, ctx.tools, allowed, found);
        /** What ran since the last possible change, by identity. */
        let seen = new Map<string, StepInfo>();
        for (const info of steps) {
          if (!info.text) {
            if (!groupsOnly(info)) seen = new Map();
            continue;
          }
          for (const cmd of topLevel(info)) {
            const identity = identityOf(info, cmd);
            const earlier = seen.get(identity);
            if (
              earlier &&
              earlier !== info &&
              (ctx.tools.isRead(cmd) || ctx.tools.isMutating(cmd)) &&
              !allowed(cmd) &&
              !found.has(cmd)
            ) {
              found.set(
                cmd,
                commandHit(
                  info,
                  cmd,
                  `\`${describeCommand(cmd, ctx.tools)}\` repeats ${info.rollback ? 'rollback entry' : 'step'} "${stepDisplayName(earlier.step)}" with the same check, and nothing in between changes state; remove the copy, or list it in the rule's \`allow\` option if the repeat is on purpose`,
                ),
              );
            }
            // Anything but a read may change what a later command shows.
            if (!ctx.tools.isRead(cmd)) seen = new Map();
            seen.set(identity, info);
          }
        }
      }
    }
    return [...found.values()];
  },
};

// ── read-back: a change is followed by a read of the same resource ─────────

/** `variants.<env>` entries by the step (or rollback entry) they override. */
function variantsIn(
  ctx: Omit<OperationRuleContext, 'options'>,
  env: string | undefined,
  rollback: boolean,
): Map<StepInfo, StepInfo> {
  const variantOf = new Map<StepInfo, StepInfo>();
  if (env === undefined) return variantOf;
  for (const info of ctx.all) {
    if (
      info.base &&
      info.rollback === rollback &&
      info.onlyEnv === env &&
      info.text
    ) {
      variantOf.set(info.base, info);
    }
  }
  return variantOf;
}

/**
 * `infos` that run in `env`, variants applied: those with a command, or
 * every one with `withoutCommand` (a manual step between two commands).
 */
function effectiveIn(
  infos: StepInfo[],
  env: string | undefined,
  variantOf: Map<StepInfo, StepInfo>,
  withoutCommand = false,
): StepInfo[] {
  return infos.flatMap((info) => {
    if (env !== undefined && !runsIn(info, env)) return [];
    const effective = variantOf.get(info) ?? info;
    return effective.text || withoutCommand ? [effective] : [];
  });
}

/** The steps with a command that run in `env`, in run order, variants applied. */
function commandStepsIn(
  ctx: OperationRuleContext,
  env: string | undefined,
): StepInfo[] {
  return effectiveIn(ctx.forward, env, variantsIn(ctx, env, false));
}

/**
 * Every list that runs as one walk in `env`, in run order, variants applied:
 * the forward steps, then each rollback list (a step's `rollback:` entries
 * with their sub-steps; the operation-level `rollback.steps`).
 */
export function sequencesIn(
  ctx: Omit<OperationRuleContext, 'options'>,
  env: string | undefined,
  withoutCommand = false,
): StepInfo[][] {
  const byOwner = new Map<Step | undefined, StepInfo[]>();
  for (const info of ctx.all) {
    if (!info.rollback || info.base) continue;
    const list = byOwner.get(info.owner);
    if (list) list.push(info);
    else byOwner.set(info.owner, [info]);
  }
  const variantOf = variantsIn(ctx, env, true);
  return [
    effectiveIn(ctx.forward, env, variantsIn(ctx, env, false), withoutCommand),
    ...[...byOwner.values()].map((list) =>
      effectiveIn(list, env, variantOf, withoutCommand),
    ),
  ];
}

/** Each command of `steps` with its step and both positions. */
function* commandsOf(steps: StepInfo[]): Generator<{
  info: StepInfo;
  k: number;
  cmd: NormalizedCommand;
  c: number;
}> {
  for (const [k, info] of steps.entries()) {
    for (const [c, cmd] of info.commands.entries()) yield { info, k, cmd, c };
  }
}

/** Does any of `reads` look at what `cmd` changed (or might it)? */
function readsBack(
  ctx: OperationRuleContext,
  cmd: NormalizedCommand,
  key: ResourceKey,
  reads: NormalizedCommand[],
): boolean {
  return reads.some((read) => {
    if (!ctx.tools.isRead(read)) return false;
    const readKey = ctx.tools.resourceKey(read);
    // A read the profile cannot place: same program → it may show it.
    if (!readKey) return ctx.tools.sameTool(cmd, read);
    return compareKeys(key, readKey) !== 'different';
  });
}

const readBack: OperationRule = {
  kind: 'operation',
  id: 'flow/read-back',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    "A change to a named resource (`kubectl create deployment web`, `aws secretsmanager create-secret --name x`, `systemctl restart nginx`, `sed -i … app.conf`) that no later command in the same step or the next one reads back (`kubectl get deployment web`, `describe-secret --secret-id x`, `systemctl is-active nginx`, `cat app.conf`). An `expect` on the change itself does not count: it checks what the command printed, not the resource. Checked per environment. Rollback entries are checked inside their own list (a step's `rollback:`, or `rollback.steps`): the read must be in that entry or the next. Commands whose resource the text does not name (`kubectl apply -f`) are left to `flow/mutate-without-verify`.",
  check(ctx) {
    const envs = envsOf(ctx);
    /** Per changing command: the environments it runs in, and those not read back. */
    const seen = new Map<
      NormalizedCommand,
      { info: StepInfo; key: ResourceKey; runs: string[]; missed: string[] }
    >();
    for (const env of envs) {
      for (const steps of sequencesIn(ctx, env)) {
        for (const { info, k, cmd, c } of commandsOf(steps)) {
          if (!ctx.tools.needsReadBack(cmd)) continue;
          const key = ctx.tools.resourceKey(cmd);
          if (!key || (!key.whole && key.names.length === 0)) continue;
          const entry = seen.get(cmd) ?? { info, key, runs: [], missed: [] };
          seen.set(cmd, entry);
          if (env !== undefined) entry.runs.push(env);
          const later = [
            ...info.commands.slice(c + 1),
            ...(steps[k + 1]?.commands ?? []),
          ];
          if (!readsBack(ctx, cmd, key, later)) entry.missed.push(env ?? '');
        }
      }
    }
    const hits: RuleHit[] = [];
    for (const [cmd, { info, key, runs, missed }] of seen) {
      if (missed.length === 0) continue;
      const where =
        runs.length > 0 && missed.length < ctx.environments.length
          ? ` in ${missed.map((e) => `'${e}'`).join(', ')}`
          : '';
      hits.push(
        commandHit(
          info,
          cmd,
          `\`${describeCommand(cmd, ctx.tools)}\` changes ${describeKey(key)}, and nothing in this ${info.rollback ? 'rollback entry' : 'step'} or the next reads it back${where} (a get, describe, status or cat of the same resource)`,
        ),
      );
    }
    return hits;
  },
};

// ── set-up / undo pairs: what a run opens, it closes ────────────────────────

/** Rollback entries (step-level and the operation plan) that run in `env`. */
function rollbackStepsIn(
  ctx: OperationRuleContext,
  env: string | undefined,
): StepInfo[] {
  return ctx.all.filter(
    (info) =>
      info.rollback && info.text && (env === undefined || runsIn(info, env)),
  );
}

/** `kubectl uncordon`, `aws ec2 revoke-security-group-ingress`, `rm`. */
function closeHint(opened: OpenedPair): string {
  const close = opened.pair.close;
  const verb = typeof close === 'string' ? close : (close?.verb ?? '');
  const words = verb
    .split(/\s+/)
    .filter((w) => w !== '' && w !== '*')
    .map((w) => w.split('|')[0]);
  return [opened.closeBinaries[0], ...words].join(' ');
}

/** Environments named in a message when they are not all of them. */
function envSuffix(ctx: OperationRuleContext, missed: string[]): string {
  return missed.length > 0 &&
    missed[0] !== '' &&
    missed.length < ctx.environments.length
    ? ` in ${missed.map((e) => `'${e}'`).join(', ')}`
    : '';
}

/** Close keys that may name what the open set up (unknown counts). */
function sameResource(
  ctx: OperationRuleContext,
  key: ResourceKey | undefined,
  closer: NormalizedCommand,
): boolean {
  if (!key || (!key.whole && key.names.length === 0)) return true;
  const other = ctx.tools.resourceKey(closer);
  if (!other || (!other.whole && other.names.length === 0)) return true;
  return compareKeys(key, other) !== 'different';
}

function pairRule(
  family: 'cleanup' | 'hold',
  meta: Omit<OperationRule, 'kind' | 'check'>,
  verb: string,
): OperationRule {
  return {
    kind: 'operation',
    ...meta,
    check(ctx) {
      const envs = envsOf(ctx);
      const seen = new Map<
        NormalizedCommand,
        {
          info: StepInfo;
          opened: OpenedPair;
          key?: ResourceKey;
          missed: string[];
        }
      >();
      // What a `trap '<handler>' <signal>…` runs later (on EXIT, INT, …),
      // parsed once per trap: it can close what the step opened.
      const handlers = new Map<NormalizedCommand, NormalizedCommand[]>();
      const trapHandlers = (cmd: NormalizedCommand): NormalizedCommand[] => {
        let parsed = handlers.get(cmd);
        if (!parsed) {
          const trap = trapParts(cmd);
          parsed = trap
            ? parseCommands(trap.handler, ctx.tools.specOf).commands
            : [];
          handlers.set(cmd, parsed);
        }
        return parsed;
      };
      for (const env of envs) {
        const steps = commandStepsIn(ctx, env);
        const rollbacks = rollbackStepsIn(ctx, env).flatMap((r) => r.commands);
        for (const { info, k, cmd, c } of commandsOf(steps)) {
          const opened = ctx.tools
            .pairsOpenedBy(cmd)
            .find((o) => o.pair.family === family);
          if (!opened) continue;
          const key = ctx.tools.resourceKey(cmd);
          const entry = seen.get(cmd) ?? { info, opened, key, missed: [] };
          seen.set(cmd, entry);
          const later = [
            ...info.commands.slice(c + 1),
            ...steps.slice(k + 1).flatMap((s) => s.commands),
            // A trap set anywhere in this step (before the open too) or
            // later runs its handler after the open.
            ...steps.slice(k).flatMap((s) => s.commands.flatMap(trapHandlers)),
            ...rollbacks,
          ];
          const closed = later.some(
            (x) => ctx.tools.closes(opened, x) && sameResource(ctx, key, x),
          );
          if (!closed) entry.missed.push(env ?? '');
        }
      }
      const hits: RuleHit[] = [];
      for (const [cmd, { info, opened, key, missed }] of seen) {
        if (missed.length === 0) continue;
        const what =
          key && (key.whole || key.names.length > 0)
            ? ` ${describeKey(key)}`
            : ' something';
        hits.push(
          commandHit(
            info,
            cmd,
            `\`${describeCommand(cmd, ctx.tools)}\` ${verb}${what}, and nothing ${family === 'hold' ? 'releases' : 'undoes'} it (\`${closeHint(opened)}\`) later in the run or in a rollback${envSuffix(ctx, missed)}`,
          ),
        );
      }
      return hits;
    },
  };
}

const cleanup = pairRule(
  'cleanup',
  {
    id: 'flow/cleanup',
    tier: 2,
    defaultSeverity: 'off',
    presetSeverity: 'error',
    inValidate: 'warning',
    description:
      'Something set up for the run and never removed: a temporary path (`TMP=$(mktemp -d)` with no `rm -rf "$TMP"`), a debug pod (`kubectl run` without `--rm`), a background `kubectl port-forward … &`, a temporary security-group rule (`authorize-security-group-ingress` with no `revoke-…`), an access key, an Alertmanager silence. The undo may be a later step, any rollback, or the handler of a `trap \'…\' EXIT` set in the same step or later; checked per environment. A team marks a pair it keeps on purpose with `keep: true`.',
  },
  'sets up',
);

const holdRelease = pairRule(
  'hold',
  {
    id: 'flow/hold-release',
    tier: 2,
    defaultSeverity: 'off',
    presetSeverity: 'error',
    inValidate: 'warning',
    description:
      'Something paused and never resumed: `kubectl cordon`/`drain` with no `uncordon`, `rollout pause` with no `rollout resume`, `autoscaling suspend-processes` with no `resume-processes`, `elbv2 deregister-targets` with no `register-targets`, `systemctl stop`/`disable`/`mask` with no start/enable/unmask, a server set `read_only = ON`, `crontab -r`. The release may be a later step or any rollback (an abort after the hold runs it); checked per environment.',
  },
  'holds',
);

// ── restore the value that was there, not a written one ─────────────────────

/** A value that turns something off: a later set of it is a restore. */
const OFF_VALUE = /^(0|false|off|none|disabled?)$/i;

/**
 * The read kept what it printed where the operator can type it back from: a
 * file or required evidence. A `capture:` counts only by being used: the
 * restore then names `${NAME}` and is not a written value.
 */
function recordsValue(info: StepInfo, cmd: NormalizedCommand): boolean {
  return (
    redirectsStdout(cmd) || (info.step as Step).evidence?.required === true
  );
}

/** `capture:` names of a step. */
const capturedNames = (info: StepInfo): string[] =>
  Object.keys((info.step as Step).capture ?? {});

const restoreOriginal: OperationRule = {
  kind: 'operation',
  id: 'flow/restore-original',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A value put back by hand: `kubectl scale --replicas=0` … `--replicas=3`, `set image web=…:1.26` in a rollback, `update-auto-scaling-group --desired-capacity 4`, when nothing recorded the value before it was changed. Record it first with a read of the same resource: `capture:` it and put back `${NAME}` (a capture the restore does not use is named in the message), save it to a file (`> before.yaml`), or keep it as required evidence. A later set counts as a restore when it is in a rollback, or when the first set turned the thing off (`0`, `false`); scaling 3 → 5 → 10 is a rollout, not a restore.',
  check(ctx) {
    const envs = envsOf(ctx);
    const seen = new Map<
      NormalizedCommand,
      { info: StepInfo; message: string; missed: string[] }
    >();
    for (const env of envs) {
      type Entry = {
        info: StepInfo;
        cmd: NormalizedCommand;
        key: ResourceKey;
        rollback: boolean;
      };
      const ordered: Entry[] = [];
      const reads: { info: StepInfo; cmd: NormalizedCommand; at: number }[] =
        [];
      for (const info of commandStepsIn(ctx, env)) {
        for (const cmd of info.commands) {
          if (ctx.tools.isRead(cmd))
            reads.push({ info, cmd, at: ordered.length });
          const key = ctx.tools.resourceKey(cmd);
          if (key && key.names.length > 0 && ctx.tools.settingsOf(cmd).length)
            ordered.push({ info, cmd, key, rollback: false });
        }
      }
      const forwardCount = ordered.length;
      for (const info of rollbackStepsIn(ctx, env)) {
        for (const cmd of info.commands) {
          const key = ctx.tools.resourceKey(cmd);
          if (key && key.names.length > 0 && ctx.tools.settingsOf(cmd).length)
            ordered.push({ info, cmd, key, rollback: true });
        }
      }
      for (let b = 0; b < ordered.length; b++) {
        const restore = ordered[b];
        for (let a = 0; a < Math.min(b, forwardCount); a++) {
          const first = ordered[a];
          if (compareKeys(first.key, restore.key) !== 'same') continue;
          const before = ctx.tools.settingsOf(first.cmd);
          const put = ctx.tools
            .settingsOf(restore.cmd)
            .filter((v) => before.some((w) => w.setting === v.setting))
            .find(
              (v) =>
                restore.rollback ||
                before.some(
                  (w) => w.setting === v.setting && OFF_VALUE.test(w.value),
                ),
            );
          if (!put || put.value.includes('$')) continue;
          const earlier = reads.filter(
            (r) =>
              r.at <= a &&
              (r.info !== first.info ||
                first.info.commands.indexOf(r.cmd) <
                  first.info.commands.indexOf(first.cmd)) &&
              compareKeys(
                first.key,
                ctx.tools.resourceKey(r.cmd) ?? first.key,
              ) !== 'different',
          );
          if (earlier.some((r) => recordsValue(r.info, r.cmd))) continue;
          const captured = earlier.flatMap((r) => capturedNames(r.info));
          const advice =
            captured.length > 0
              ? `step "${earlier.find((r) => capturedNames(r.info).length > 0)?.info.stepName}" captured it as ${captured.map((n) => `\`\${${n}}\``).join(', ')}: put that back instead`
              : `nothing recorded the value before step "${first.info.stepName}" changed it; read it first and \`capture:\` it, save it to a file, or keep the read as required evidence`;
          const entry = seen.get(restore.cmd) ?? {
            info: restore.info,
            message: `\`${describeCommand(restore.cmd, ctx.tools)}\` puts ${describeKey(restore.key)} back to a written value (\`${put.setting.startsWith('-') ? `${put.setting} ${put.value}` : `${put.setting}=${put.value}`}\`), but ${advice}`,
            missed: [],
          };
          seen.set(restore.cmd, entry);
          if (!entry.missed.includes(env ?? '')) entry.missed.push(env ?? '');
          break;
        }
      }
    }
    return [...seen].map(([cmd, { info, message, missed }]) =>
      commandHit(info, cmd, `${message}${envSuffix(ctx, missed)}`),
    );
  },
};

const noRollbackOnMutate: OperationRule = {
  kind: 'operation',
  id: 'flow/no-rollback-on-mutate',
  tier: 3,
  defaultSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A step that changes state with no `rollback` on it or its parent, in an operation without a `rollback:` plan.',
  check(ctx) {
    if ((ctx.operation.rollback?.steps ?? []).length > 0) return [];
    const hits: RuleHit[] = [];
    for (const info of ctx.forward) {
      const mutation = info.commands.find((c) => ctx.tools.isMutating(c));
      if (!mutation) continue;
      const covered = [...info.ancestors, info.step].some(
        (s) => ((s as Step).rollback ?? []).length > 0,
      );
      if (covered) continue;
      hits.push(
        commandHit(
          info,
          mutation,
          `\`${describeCommand(mutation, ctx.tools)}\` changes state and there is no rollback for it (step \`rollback:\` or an operation \`rollback:\` plan)`,
        ),
      );
    }
    return hits;
  },
};

// ── ordering heuristics (opt-in) ────────────────────────────────────────────

/** Every command of the forward steps, in run order. */
function forwardCommands(
  ctx: OperationRuleContext,
): { info: StepInfo; cmd: NormalizedCommand }[] {
  return ctx.forward.flatMap((info) =>
    info.commands.map((cmd) => ({ info, cmd })),
  );
}

const isStsCheck = (cmd: NormalizedCommand) =>
  cmd.executable === 'aws' &&
  cmd.operands[0] === 'sts' &&
  cmd.operands[1] === 'get-caller-identity';

const stsBeforeMutate: OperationRule = {
  kind: 'operation',
  id: 'flow/sts-before-mutate',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A state-changing `aws` command with no earlier `aws sts get-caller-identity` (the account/role check). Reports "no check found" and "the check may not execute in <env>" separately.',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    const reported = new Set<AnyStep>();
    all.forEach(({ info, cmd }, k) => {
      if (
        cmd.executable !== 'aws' ||
        !ctx.tools.isMutating(cmd) ||
        reported.has(info.step)
      )
        return;
      const session = sessionOf(info) ?? '(default)';
      const anywhere = all.slice(0, k).filter((e) => isStsCheck(e.cmd));
      const checks = anywhere.filter(
        (e) => (sessionOf(e.info) ?? '(default)') === session,
      );
      if (anywhere.length > 0 && checks.length === 0) {
        reported.add(info.step);
        hits.push(
          commandHit(
            info,
            cmd,
            `the identity check in step "${anywhere[0].info.stepName}" ran in session \`${sessionOf(anywhere[0].info) ?? '(default)'}\`, not \`${session}\` where this state-changing aws command runs`,
          ),
        );
        return;
      }
      if (checks.length === 0) {
        reported.add(info.step);
        hits.push(
          commandHit(
            info,
            cmd,
            `\`aws ${awsOperation(cmd) ? `${cmd.operands[0]} ${awsOperation(cmd)}` : cmd.operands[0]}\` changes state with no earlier \`aws sts get-caller-identity\` (no relevant prerequisite found)`,
          ),
        );
        return;
      }
      const missing = ctx.environments.filter(
        (env) => runsIn(info, env) && !checks.some((c) => runsIn(c.info, env)),
      );
      if (missing.length > 0) {
        reported.add(info.step);
        hits.push(
          commandHit(
            info,
            cmd,
            `the identity check in step "${checks[0].info.stepName}" may not execute in ${missing.map((e) => `'${e}'`).join(', ')} (\`when:\`) before this state-changing aws command`,
          ),
        );
      }
    });
    return hits;
  },
};

const CFN_ASYNC = new Set(['create-stack', 'update-stack', 'delete-stack']);
const CFN_READ = /^describe-stack|^list-stack-resources$/;

const waitAfterAsync: OperationRule = {
  kind: 'operation',
  id: 'flow/wait-after-async',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`aws cloudformation create-stack` / `update-stack` / `delete-stack` followed by a `describe-stack…` with no `aws cloudformation wait stack-*-complete` in between: the read sees an in-progress stack.',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    all.forEach(({ info, cmd }, k) => {
      if (
        cmd.operands[0] !== 'cloudformation' ||
        !CFN_ASYNC.has(awsOperation(cmd))
      )
        return;
      const stack = ctx.tools.resourceIds(cmd);
      const sameStack = (c: NormalizedCommand) => {
        const other = ctx.tools.resourceIds(c);
        return (
          stack.length === 0 || other.length === 0 || mentionsAny(c, stack)
        );
      };
      for (const later of all.slice(k + 1)) {
        if (later.cmd.operands[0] !== 'cloudformation') continue;
        if (!sameStack(later.cmd)) continue;
        const op = awsOperation(later.cmd);
        if (op === 'wait') return;
        if (CFN_READ.test(op)) {
          hits.push(
            commandHit(
              later.info,
              later.cmd,
              `\`${op}\` reads the stack while \`${awsOperation(cmd)}\` (step "${info.stepName}") may still be in progress; wait with \`aws cloudformation wait stack-…-complete\` first`,
            ),
          );
          return;
        }
      }
    });
    return hits;
  },
};

const backupBeforeDelete: OperationRule = {
  kind: 'operation',
  id: 'flow/backup-before-delete',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A data deletion (volume, database, stack, table, PVC, `DROP`) with no earlier snapshot or backup command.',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    all.forEach(({ info, cmd }, k) => {
      if (!ctx.tools.isDataDeletion(cmd)) return;
      const ids = ctx.tools.resourceIds(cmd);
      const backups = all.slice(0, k).filter((e) => isBackup(e.cmd, ctx.tools));
      const forThis = backups.filter(
        (e) => ids.length === 0 || mentionsAny(e.cmd, ids),
      );
      if (forThis.length > 0) return;
      hits.push(
        commandHit(
          info,
          cmd,
          backups.length > 0
            ? `\`${describeCommand(cmd, ctx.tools)}\` deletes ${ids.map((i) => `\`${i}\``).join(', ')}; the earlier backup in step "${backups[0].info.stepName}" names another resource`
            : `\`${describeCommand(cmd, ctx.tools)}\` deletes data with no earlier snapshot or backup step`,
        ),
      );
    });
    return hits;
  },
};

/** Does the step (or the step a variant overrides) carry a run-time gate? */
const gated = (info: StepInfo): boolean =>
  [info.step, info.base?.step].some(
    (s) =>
      !!s &&
      (s.if !== undefined || s.ask_if !== undefined || s.confirm !== undefined),
  );

const destructiveWithoutGate: OperationRule = {
  kind: 'operation',
  id: 'flow/destructive-without-gate',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A data deletion (volume, database, stack, table, bucket, PVC, `DROP`) in a step or rollback entry with no `if:`, `ask_if:` or `confirm:` gate on it.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      if (gated(info)) continue;
      const deletion = info.commands.find((c) => ctx.tools.isDataDeletion(c));
      if (!deletion) continue;
      hits.push(
        commandHit(
          info,
          deletion,
          `\`${describeCommand(deletion, ctx.tools)}\` deletes data and nothing gates the step: add \`if:\` (a machine check), \`ask_if:\` (asked before the command is shown) or \`confirm:\``,
        ),
      );
    }
    return hits;
  },
};

const crontabMutation: OperationRule = {
  kind: 'operation',
  id: 'shell/crontab-mutation',
  tier: 2,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`crontab -r` or `crontab <file>` / `crontab -` (replace) with no earlier `crontab -l > <file>` backup.',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    all.forEach(({ info, cmd }, k) => {
      if (cmd.executable !== 'crontab') return;
      const replaces =
        hasOption(cmd, '-r') ||
        (cmd.operands.length > 0 &&
          !hasOption(cmd, '-l') &&
          !hasOption(cmd, '-e'));
      if (!replaces) return;
      const backedUp = all
        .slice(0, k)
        .some(
          (e) =>
            e.cmd.executable === 'crontab' &&
            hasOption(e.cmd, '-l') &&
            e.cmd.redirects.some((r) => /^\d*>>?$/.test(r.op)),
        );
      if (backedUp) return;
      hits.push(
        commandHit(
          info,
          cmd,
          `\`crontab ${hasOption(cmd, '-r') ? '-r' : cmd.operands[0]}\` replaces the crontab with no earlier \`crontab -l > <file>\` backup`,
        ),
      );
    });
    return hits;
  },
};

const sedTarget = (cmd: NormalizedCommand): string | undefined =>
  cmd.executable === 'sed' &&
  (hasOption(cmd, '-i') || hasOption(cmd, '--in-place'))
    ? cmd.operands[cmd.operands.length - 1]
    : undefined;

const restoreAfterSed: OperationRule = {
  kind: 'operation',
  id: 'flow/restore-after-sed',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    '`sed -i` on a repository-relative file with no later `git restore` / `git checkout --` / `git stash` (in a later step or the rollback).',
  check(ctx) {
    const hits: RuleHit[] = [];
    const all = [
      ...forwardCommands(ctx),
      ...ctx.all
        .filter((i) => i.rollback)
        .flatMap((info) => info.commands.map((cmd) => ({ info, cmd }))),
    ];
    all.forEach(({ info, cmd }, k) => {
      const file = sedTarget(cmd);
      if (!file || file.startsWith('/') || file.startsWith('$')) return;
      const restored = all
        .slice(k + 1)
        .some(
          ({ cmd: c }) =>
            c.executable === 'git' &&
            (c.operands[0] === 'stash' ||
              ((c.operands[0] === 'restore' || c.operands[0] === 'checkout') &&
                c.operands
                  .slice(1)
                  .some(
                    (w) =>
                      w === '.' || w === file || baseName(w) === baseName(file),
                  ))),
        );
      if (restored) return;
      hits.push(
        commandHit(
          info,
          cmd,
          `\`sed -i\` edits \`${file}\` and no later step restores it (\`git restore ${file}\`)`,
        ),
      );
    });
    return hits;
  },
};

const CREDENTIAL_FILE =
  /(\.pem|\.key|\.p12|\.pfx|\.jks|credentials|\.netrc|id_rsa|id_ed25519|id_ecdsa|kubeconfig|token|secret)/i;
const PRIVATE_MODE = /^(0?[46]00|go-rwx|og-rwx|u=rw?,go=|u=rw?,g=,o=)$/;

/** Files a command writes: redirects, tee, cp/mv/install destination, -o/--output. */
function writtenFiles(cmd: NormalizedCommand): string[] {
  const files = cmd.redirects
    .filter((r) => /^\d*>>?$|^&>>?$|^>\|$/.test(r.op) && r.target)
    .map((r) => r.target);
  if (cmd.executable === 'tee') files.push(...cmd.operands);
  if (
    ['cp', 'mv', 'install'].includes(cmd.executable) &&
    cmd.operands.length > 1
  ) {
    files.push(cmd.operands[cmd.operands.length - 1]);
  }
  for (const o of cmd.options) {
    if (
      ['-o', '--output', '-out', '-O', '--output-document'].includes(o.name) &&
      o.value
    ) {
      files.push(o.value);
    }
  }
  return files.filter((f) => !f.startsWith('/dev/'));
}

const privateModeAfterWrite: OperationRule = {
  kind: 'operation',
  id: 'flow/chmod-600-credentials',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A credential-like file (key, `.pem`, kubeconfig, token, credentials, `.netrc`) written with no `chmod 600`/`400` on it afterwards (or `umask 077` before).',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    all.forEach(({ info, cmd }, k) => {
      for (const file of writtenFiles(cmd)) {
        if (!CREDENTIAL_FILE.test(baseName(file))) continue;
        const before = all
          .slice(0, k)
          .some(
            (e) =>
              e.cmd.executable === 'umask' &&
              /^0?077$/.test(e.cmd.operands[0] ?? ''),
          );
        const after = all
          .slice(k)
          .some(
            ({ cmd: c }) =>
              (c.executable === 'chmod' &&
                PRIVATE_MODE.test(c.operands[0] ?? '') &&
                c.operands
                  .slice(1)
                  .some((w) => baseName(w) === baseName(file))) ||
              (c.executable === 'install' &&
                c.options.some(
                  (o) => o.name === '-m' && /^0?[46]00$/.test(o.value ?? ''),
                )),
          );
        if (before || after) continue;
        hits.push(
          commandHit(
            info,
            cmd,
            `\`${file}\` looks like a credential and is written with the default mode; \`chmod 600 ${file}\` after writing it`,
          ),
        );
      }
    });
    return hits;
  },
};

/** Files a command downloads (curl -o/-O, wget -O/URL, curl … > file). */
function downloadedFiles(cmd: NormalizedCommand): string[] {
  const url = cmd.operands.find((w) => /^https?:\/\//.test(w));
  if (cmd.executable === 'curl') {
    const out = cmd.options.find(
      (o) => o.name === '-o' || o.name === '--output',
    );
    if (out?.value) return [out.value];
    if ((hasOption(cmd, '-O') || hasOption(cmd, '--remote-name')) && url)
      return [baseName(url)];
    return cmd.redirects.filter((r) => /^>>?$/.test(r.op)).map((r) => r.target);
  }
  if (cmd.executable === 'wget') {
    const out = cmd.options.find(
      (o) => o.name === '-O' || o.name === '--output-document',
    );
    if (out?.value && out.value !== '-') return [out.value];
    return url ? [baseName(url)] : [];
  }
  return [];
}

const INTERPRETERS = new Set([
  'bash',
  'sh',
  'zsh',
  'dash',
  'source',
  '.',
  'python',
  'python3',
]);
const VERIFIERS = new Set([
  'sha256sum',
  'sha512sum',
  'shasum',
  'gpg',
  'cosign',
  'sha256',
]);

function executes(cmd: NormalizedCommand, file: string): boolean {
  const name = baseName(file);
  if (cmd.executable === name && cmd.executable !== '') return true;
  return (
    INTERPRETERS.has(cmd.executable) &&
    cmd.operands.some((w) => baseName(w) === name)
  );
}

const checksumBeforeExec: OperationRule = {
  kind: 'operation',
  id: 'flow/checksum-before-exec',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A downloaded file (curl -o/-O, wget) executed with no checksum or signature check (`sha256sum`, `shasum -a 256`, `gpg --verify`, `cosign verify`) in between.',
  check(ctx) {
    const all = forwardCommands(ctx);
    const hits: RuleHit[] = [];
    all.forEach(({ cmd }, k) => {
      for (const file of downloadedFiles(cmd)) {
        const rest = all.slice(k + 1);
        const run = rest.findIndex((e) => executes(e.cmd, file));
        if (run === -1) continue;
        const verified = rest
          .slice(0, run)
          .some(
            ({ cmd: c }) =>
              VERIFIERS.has(c.executable) &&
              (hasOption(c, '-c') ||
                hasOption(c, '--check') ||
                c.operands.some(
                  (w) => baseName(w) === baseName(file) || w === 'verify',
                )),
          );
        if (verified) continue;
        const target = rest[run];
        hits.push(
          commandHit(
            target.info,
            target.cmd,
            `runs downloaded \`${baseName(file)}\` without a checksum or signature check after the download`,
          ),
        );
      }
    });
    return hits;
  },
};

const cwdLost: OperationRule = {
  kind: 'operation',
  id: 'flow/cwd-lost',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'A relative path (`./…`, `../…`) in a step running in a different `session:` from the step that `cd`-ed: the `cd` did not happen in this pane.',
  check(ctx) {
    const cdIn = new Map<string, StepInfo>();
    const hits: RuleHit[] = [];
    for (const info of ctx.forward) {
      const session = sessionOf(info) ?? '(default)';
      for (const cmd of info.commands) {
        if (cmd.context === 'top' && cmd.executable === 'cd') {
          cdIn.set(session, info);
          continue;
        }
        const relative = [cmd.program, ...cmd.operands].find(
          (w) => w.startsWith('./') || w.startsWith('../'),
        );
        if (!relative || cdIn.has(session)) continue;
        const other = [...cdIn.entries()].find(([s]) => s !== session);
        if (!other) continue;
        hits.push(
          commandHit(
            info,
            cmd,
            `\`${relative}\` is relative, but the \`cd\` in step "${other[1].stepName}" ran in session \`${other[0]}\`, not \`${session}\``,
          ),
        );
      }
    }
    return hits;
  },
};

const awsLocalSession: OperationRule = {
  kind: 'operation',
  id: 'flow/aws-local-session',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  inValidate: 'warning',
  description:
    'An `aws` command in a step whose session is not one of `lint.aws_sessions`; without that list, in a local session (no `host:`) while the operation declares a remote one.',
  check(ctx) {
    const sessions = ctx.operation.sessions ?? {};
    const allowed = ctx.config.aws_sessions;
    const remote = Object.entries(sessions)
      .filter(([, s]) => s?.host)
      .map(([n]) => n);
    if (allowed.length === 0 && remote.length === 0) return [];
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      const aws = info.commands.find((c) => c.executable === 'aws');
      if (!aws) continue;
      const session = sessionOf(info);
      const ok =
        allowed.length > 0
          ? session !== undefined && allowed.includes(session)
          : session !== undefined && !!sessions[session]?.host;
      if (ok) continue;
      hits.push(
        commandHit(
          info,
          aws,
          `\`aws\` runs in ${session ? `session \`${session}\`` : 'the default (local) session'}; expected ${allowed.length > 0 ? allowed.join(' or ') : `a remote session (${remote.join(', ')})`}`,
        ),
      );
    }
    return hits;
  },
};

const inheritedSession: OperationRule = {
  kind: 'operation',
  id: 'compat/inherited-session',
  tier: 3,
  defaultSeverity: 'off',
  presetSeverity: 'warning',
  description:
    'A step with a command and no `session:` that now runs in a session it inherits (a sub-step from its nearest ancestor, a rollback entry from the step it undoes). Before sessions were inherited it ran in the default pane. An opt-in migration check: turn it on once to review every such step.',
  check(ctx) {
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      if (info.onlyEnv !== undefined || info.step.session !== undefined) {
        continue;
      }
      const session = info.inheritedSession;
      if (session === undefined || !(info.text || info.step.script)) continue;
      const declaring = [...info.ancestors]
        .reverse()
        .find((a) => a.session !== undefined);
      const from = declaring
        ? `step "${stepDisplayName(declaring)}"`
        : info.owner
          ? `step "${stepDisplayName(info.owner)}", the step it rolls back`
          : 'an ancestor';
      hits.push(
        hit(
          info,
          `runs in session \`${session}\`, inherited from ${from}; before sessions were inherited it ran in the default pane. Check \`${session}\` is right, then write \`session: ${session}\` on it (or keep it inherited and turn this rule off)`,
        ),
      );
    }
    return hits;
  },
};

export const FLOW_RULES: OperationRule[] = [
  forwardVar,
  unproducedCapture,
  captureGroupOob,
  sessionUndeclared,
  whenUndeclared,
  usesLeavesOut,
  mutateWithoutVerify,
  readWithoutVerify,
  duplicateCommand,
  readBack,
  cleanup,
  holdRelease,
  restoreOriginal,
  noRollbackOnMutate,
  stsBeforeMutate,
  waitAfterAsync,
  backupBeforeDelete,
  destructiveWithoutGate,
  crontabMutation,
  restoreAfterSed,
  privateModeAfterWrite,
  checksumBeforeExec,
  cwdLost,
  awsLocalSession,
  inheritedSession,
];
