import type { Step } from '../../models/operation';
import { inheritedVariableNames } from '../../operations/variable-inheritance';
import { resolveVariableChains } from '../variable-resolver';
import { STRING_LIST } from './config';
import type { OperationRule, RuleHit, StepInfo } from './rule-types';
import { stepAt } from './rule-types';

/** `env/foreign-reference` options. */
interface ForeignReferenceOptions {
  ignore_values?: string[];
  min_value_length?: number;
}

const DEFAULT_MIN_VALUE_LENGTH = 8;

/** A value one or more environments declare, and under which name. */
interface OwnedValue {
  value: string;
  /** The environments whose variables hold it. */
  owners: Set<string>;
  /** The variable name, per owning environment. */
  names: Map<string, string>;
}

/**
 * Every string value the environments declare (chains resolved), with the
 * environments that hold it. Values shared through `common_variables` belong
 * to every environment, so they are left out.
 */
function ownedValues(
  variables: Record<string, Record<string, unknown>>,
  common: Record<string, unknown>,
  minLength: number,
  ignore: Set<string>,
): OwnedValue[] {
  const shared = new Set(
    Object.values(resolveVariableChains(common)).map((v) => String(v)),
  );
  const byValue = new Map<string, OwnedValue>();
  for (const [env, vars] of Object.entries(variables)) {
    const resolved = resolveVariableChains({ ...common, ...(vars ?? {}) });
    for (const [name, raw] of Object.entries(resolved)) {
      if (typeof raw !== 'string') continue;
      const value = raw.trim();
      if (
        value.length < minLength ||
        value.includes('${') ||
        shared.has(value) ||
        ignore.has(value)
      ) {
        continue;
      }
      let owned = byValue.get(value);
      if (!owned) {
        owned = { value, owners: new Set(), names: new Map() };
        byValue.set(value, owned);
      }
      owned.owners.add(env);
      owned.names.set(env, name);
    }
  }
  // Longest first: report `…/releases/shared/app.zip`, not a shorter value inside it.
  return [...byValue.values()].sort((a, b) => b.value.length - a.value.length);
}

const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The 1-based line of the first place `value` stands alone in `text`: no
 * letter, digit, `.`, `_` or `-` right before or after it, so `example.com`
 * is not found inside `api.example.com`.
 */
function standaloneLine(text: string, value: string): number | undefined {
  const m = new RegExp(
    `(^|[^A-Za-z0-9._-])${escapeRegExp(value)}($|[^A-Za-z0-9._-])`,
    'm',
  ).exec(text);
  if (!m) return undefined;
  return text.slice(0, m.index).split('\n').length;
}

/** `${NAME}` references blanked out: what the author typed literally. */
const literalText = (text: string) => text.replace(/\$\{[^}]*\}/g, ' ');

/** The environments where this step's own command runs. */
const commandEnvs = (info: StepInfo): string[] =>
  info.resolved().flatMap((r) => (r.env === undefined ? [] : [r.env]));

const foreignReference: OperationRule = {
  kind: 'operation',
  id: 'env/foreign-reference',
  tier: 2,
  defaultSeverity: 'warning',
  description:
    "A step's command contains, typed literally, a value that only other environments declare (a production URL in a step that also runs in dev). It runs as written in every environment: use the `${VAR}` so each environment gets its own value. Values from `common_variables`, values shorter than 8 characters and values inside a longer word are not reported.",
  options: {
    schema: {
      type: 'array',
      maxItems: 1,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ignore_values: STRING_LIST,
          min_value_length: { type: 'integer', minimum: 1 },
        },
      },
    },
    description:
      '`{ ignore_values, min_value_length }`. `ignore_values`: values never reported, written exactly as an environment declares them. `min_value_length`: the shortest value that counts (default 8), so `true`, `1` or `web` are never reported.',
  },
  check(ctx) {
    const environments = (ctx.operation.environments ?? []).map((e) => e.name);
    if (environments.length < 2) return [];
    const options = (ctx.options[0] ?? {}) as ForeignReferenceOptions;
    const values = ownedValues(
      (ctx.operation.variables ?? {}) as Record<
        string,
        Record<string, unknown>
      >,
      ctx.operation.common_variables ?? {},
      options.min_value_length ?? DEFAULT_MIN_VALUE_LENGTH,
      new Set(options.ignore_values ?? []),
    );
    if (values.length === 0) return [];
    const hits: RuleHit[] = [];
    for (const info of ctx.all) {
      if (!info.text) continue;
      const text = literalText(info.text);
      // Step variables written literally run as written too: the ones
      // written on THIS step (a parent's are reported on the parent).
      const stepValues = Object.entries(ownVariables(info))
        .map(([, v]) => v)
        .filter((v): v is string => typeof v === 'string')
        .map(literalText)
        .join('\n');
      const envs = commandEnvs(info).filter((e) =>
        ctx.environments.includes(e),
      );
      for (const owned of values) {
        const foreignIn = envs.filter((e) => !owned.owners.has(e));
        if (foreignIn.length === 0) continue;
        const line = standaloneLine(text, owned.value);
        const inVariables =
          line === undefined &&
          standaloneLine(stepValues, owned.value) !== undefined;
        if (line === undefined && !inVariables) continue;
        const owners = environments.filter((e) => owned.owners.has(e));
        const names = [...new Set(owners.map((e) => owned.names.get(e)))];
        const message = `${stepAt(info, line)}: \`${owned.value}\` is ${names.map((n) => `\${${n}}`).join(' / ')} of ${owners.join(', ')} only, typed literally${inVariables ? ' in the step variables' : ''}; write ${names.map((n) => `\${${n}}`).join(' / ')} so each environment gets its own value`;
        for (const env of foreignIn) {
          hits.push({
            message,
            step: info.step,
            field: inVariables ? 'variables' : 'command',
            ...(line === undefined ? {} : { commandLine: line }),
            env,
          });
        }
        break; // One value per step: the longest.
      }
    }
    return hits;
  },
};

export const ENV_RULES: readonly OperationRule[] = [foreignReference];

/**
 * The variables written on this step: a sub-step's `variables` also hold its
 * parent's (parse time). A variant's info is built by spreading, so the
 * inherited names come from the base step and the variant entry; a name the
 * variant itself sets is its own.
 */
function ownVariables(info: StepInfo): Record<string, unknown> {
  const vars = (info.step as Step).variables ?? {};
  const base = info.base?.step as Step | undefined;
  const variant =
    base && info.onlyEnv ? base.variants?.[info.onlyEnv] : undefined;
  const fromVariant = variant ? inheritedVariableNames(variant) : new Set();
  const inherited = new Set([
    ...inheritedVariableNames(base ?? info.step),
    ...fromVariant,
  ]);
  const variantOwn = Object.keys(variant?.variables ?? {}).filter(
    (k) => !fromVariant.has(k),
  );
  return Object.fromEntries(
    Object.entries(vars).filter(
      ([k]) => !inherited.has(k) || variantOwn.includes(k),
    ),
  );
}
