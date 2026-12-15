import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import Ajv from 'ajv';
import yaml from 'js-yaml';
import { globMatches } from './classify';
import { patternError } from './command-model';
import type {
  ActionPair,
  ResourceRule,
  SettingSpec,
  ToolProfile,
  Verb,
} from './tools/types';

export type RuleSetting = 'off' | 'warning' | 'error';

/** A severity as written: ours, or ESLint's spellings (`warn`, `0`/`1`/`2`). */
type RawSeverity = RuleSetting | 'warn' | 0 | 1 | 2;

/**
 * A `lint.rules` entry, as in ESLint: a severity, or `[severity, ...options]`.
 * Options are the rule's own: a rule without an options schema takes none.
 */
type RawRuleEntry = RawSeverity | [RawSeverity, ...unknown[]];

/** What a rule's options look like (ESLint's `meta.schema`). */
export interface RuleOptionsSpec {
  /** JSON Schema for the options array (everything after the severity). */
  schema: object;
  /** What the options mean, for the generated rule reference (Markdown). */
  description: string;
  /** Checks a schema cannot express (a pattern that must parse): a message. */
  check?(options: readonly unknown[]): string | undefined;
}

/** Where a command sits, for entries that pick commands (`loop: outside`). */
export type LoopSelector = (typeof LOOP_SELECTOR.enum)[number];

export interface BannedPattern {
  pattern: string;
  message?: string;
  /** Only commands inside (or outside) a `while`/`until`/`for` loop. */
  loop?: LoopSelector;
}

export interface RequiredFlags {
  pattern: string;
  flags: string[];
  message?: string;
}

/** The `lint:` section of `samaritan.config.yaml`, with presets applied. */
export interface LintConfig {
  rules: Record<string, RuleSetting>;
  /**
   * Options per rule id, from `rules: { id: [severity, ...options] }`. A
   * later layer that sets only a severity keeps the options (as ESLint does).
   */
  ruleOptions: Record<string, unknown[]>;
  banned: BannedPattern[];
  required: RequiredFlags[];
  protected_branches: string[];
  /** Personal names / usernames `style/hardcoded-identity` looks for. */
  identities: string[];
  /** Extra programs `cmd/unknown-binary` accepts. */
  known_binaries: string[];
  /** Sessions `aws` commands must run in (`flow/aws-local-session`). */
  aws_sessions: string[];
  /** Extra `aws … create-*` operations `aws/cli-create-managed` accepts. */
  aws_create_allowlist: string[];
  /** Team phrases `instruction/vague-decision` flags, besides its built-in ones. */
  vague_phrases: string[];
  /** Team terminology for `style/terminology`: wrong term → replacement. */
  glossary: Record<string, string>;
  /** Team tool profiles (`lint.tools`), merged over the built-in ones. */
  tools: ToolProfile[];
  /**
   * `lint.overrides`, ESLint-style, in the order they apply (those of
   * `extends` files first). Not merged in: `configFor` applies the ones that
   * match an operation file and an environment.
   */
  overrides: LintOverride[];
  /** File the config came from; undefined for built-in defaults. */
  source?: string;
}

/** One `lint.overrides` entry, its `extends` already resolved to layers. */
export interface LintOverride {
  files?: string[];
  excluded_files?: string[];
  environments?: string[];
  excluded_environments?: string[];
  /** The directory `files` globs are relative to: the declaring file's. */
  baseDir: string;
  /** What it sets, in order: its `extends`, then its own keys. */
  layers: LintSection[];
  /** The file that declares it, for messages. */
  label: string;
}

/** What the loader needs from the rule registry (avoids an import cycle). */
export interface LintRegistry {
  ids: ReadonlySet<string>;
  presets: Record<string, Record<string, RuleSetting>>;
  /** Rules that take options, and their schema. */
  options?: Readonly<Record<string, RuleOptionsSpec>>;
}

export const CONFIG_FILE_NAME = 'samaritan.config.yaml';
export const DEFAULT_PROTECTED_BRANCHES = ['main', 'master'];

export class LintConfigError extends Error {}

export function defaultLintConfig(): LintConfig {
  return {
    rules: {},
    ruleOptions: {},
    banned: [],
    required: [],
    protected_branches: [...DEFAULT_PROTECTED_BRANCHES],
    identities: [],
    known_binaries: [],
    aws_sessions: [],
    aws_create_allowlist: [],
    vague_phrases: [],
    glossary: {},
    tools: [],
    overrides: [],
  };
}

/** `loop: inside | outside` on an entry that picks commands. */
export const LOOP_SELECTOR = { enum: ['inside', 'outside'] } as const;

/** A list of non-empty strings (also used by rule option schemas). */
export const STRING_LIST = {
  type: 'array',
  items: { type: 'string', minLength: 1 },
} as const;

/** Literal phrases matched as words: one with no word in it matches every line. */
const PHRASE_LIST = {
  type: 'array',
  items: { type: 'string', pattern: '\\S' },
} as const;

const OPTION_LIST = {
  type: 'array',
  items: { type: 'string', pattern: '^-' },
} as const;

const VERB = {
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        verb: { type: 'string' },
        option: { type: 'string', pattern: '^-' },
        matches: { type: 'string' },
        any_operand: STRING_LIST,
        redirect: { type: 'boolean' },
        background: { type: 'boolean' },
        without_option: { type: 'string', pattern: '^-' },
      },
    },
  ],
} as const;

const VERB_LIST = { type: 'array', items: VERB } as const;

const INDEX = { type: 'integer', minimum: 0 } as const;

/** A `lint.tools[].resources` entry: how an invocation names its resource. */
const RESOURCE = {
  type: 'object',
  additionalProperties: false,
  properties: {
    verb: VERB,
    kind: { type: 'string', minLength: 1 },
    kind_at: INDEX,
    kind_prefix: { type: 'string' },
    name_at: INDEX,
    name_rest: { type: 'boolean' },
    name_options: OPTION_LIST,
    name_options_match: { type: 'string' },
    name_matches: { type: 'string' },
    name_pattern: { type: 'string' },
    from_assignment: { type: 'boolean' },
    default_name: { type: 'string', minLength: 1 },
  },
} as const;

/** A `lint.tools[].pairs` entry: set-up / undo. */
const PAIR = {
  type: 'object',
  additionalProperties: false,
  required: ['family', 'open'],
  properties: {
    family: { enum: ['cleanup', 'hold'] },
    open: VERB,
    close: VERB,
    close_binaries: STRING_LIST,
    keep: { type: 'boolean' },
  },
} as const;

/** A `lint.tools[].settings` entry: a value a later step may put back. */
const SETTING = {
  type: 'object',
  additionalProperties: false,
  required: ['verb'],
  properties: {
    verb: VERB,
    options: OPTION_LIST,
    operand_pattern: { type: 'string' },
  },
} as const;

/** A `lint.tools[].outcomes` entry: the status an invocation leads to. */
const OUTCOME = {
  type: 'object',
  additionalProperties: false,
  required: ['verb', 'tokens'],
  properties: {
    family: { type: 'string', minLength: 1 },
    verb: VERB,
    tokens: { ...STRING_LIST, minItems: 1 },
  },
} as const;

/** A `lint.tools[].known_options` entry: an invocation's complete options. */
const KNOWN_OPTIONS = {
  type: 'object',
  additionalProperties: false,
  required: ['verb', 'options'],
  properties: { verb: VERB, options: OPTION_LIST },
} as const;

/** A `lint.tools` entry: a tool profile in YAML (snake_case). */
const TOOL = {
  type: 'object',
  additionalProperties: false,
  required: ['binaries'],
  properties: {
    binaries: { ...STRING_LIST, minItems: 1 },
    value_options: OPTION_LIST,
    boolean_options: OPTION_LIST,
    long_options_take_value: { type: 'boolean' },
    combine_short: { type: 'boolean' },
    verb_depth: { type: 'integer', minimum: 1 },
    mutating: VERB_LIST,
    dry_run: VERB_LIST,
    backup: VERB_LIST,
    deletes_data: VERB_LIST,
    resource_options: OPTION_LIST,
    resource_operand: { type: 'integer', minimum: 0 },
    output_options: OPTION_LIST,
    reads: VERB_LIST,
    read_back_exempt: VERB_LIST,
    inert: VERB_LIST,
    resources: { type: 'array', items: RESOURCE },
    scope_options: { type: 'array', items: { ...OPTION_LIST, minItems: 1 } },
    kind_aliases: {
      type: 'object',
      additionalProperties: { type: 'string', minLength: 1 },
    },
    secret_reads: VERB_LIST,
    hides_input: VERB_LIST,
    prompts: VERB_LIST,
    shows_content: VERB_LIST,
    outcomes: { type: 'array', items: OUTCOME },
    known_options: { type: 'array', items: KNOWN_OPTIONS },
    global_options: OPTION_LIST,
    pairs: { type: 'array', items: PAIR },
    settings: { type: 'array', items: SETTING },
  },
} as const;

const SEVERITIES = ['off', 'warn', 'warning', 'error', 0, 1, 2];

/** What a `lint:` section and an override both may set (not `tools`). */
const POLICY_PROPERTIES = {
  extends: STRING_LIST,
  // `id: severity` or ESLint's `id: [severity, ...options]`; the severity
  // and the options are checked per rule in `normalizeRules`.
  rules: {
    type: 'object',
    additionalProperties: {
      oneOf: [{ enum: SEVERITIES }, { type: 'array', minItems: 1 }],
    },
  },
  banned: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern'],
      properties: {
        pattern: { type: 'string', minLength: 1 },
        message: { type: 'string' },
        loop: LOOP_SELECTOR,
      },
    },
  },
  required: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: false,
      required: ['pattern', 'flags'],
      properties: {
        pattern: { type: 'string', minLength: 1 },
        flags: {
          type: 'array',
          minItems: 1,
          items: { type: 'string', pattern: '^-' },
        },
        message: { type: 'string' },
      },
    },
  },
  protected_branches: STRING_LIST,
  identities: STRING_LIST,
  known_binaries: STRING_LIST,
  aws_sessions: STRING_LIST,
  aws_create_allowlist: STRING_LIST,
  vague_phrases: PHRASE_LIST,
  // A key with no word in it would match every line.
  glossary: {
    type: 'object',
    propertyNames: { pattern: '\\S' },
    additionalProperties: { type: 'string', minLength: 1 },
  },
} as const;

const NON_EMPTY_STRING_LIST = { ...STRING_LIST, minItems: 1 } as const;

/**
 * A `lint.overrides` entry (ESLint `.eslintrc` `overrides`): which operation
 * files and which environments it applies to, and what it sets. Tools
 * describe programs, not policy, so they are not set per override.
 */
const OVERRIDE = {
  type: 'object',
  additionalProperties: false,
  anyOf: [
    { required: ['files'] },
    { required: ['environments'] },
    { required: ['excluded_environments'] },
  ],
  properties: {
    files: NON_EMPTY_STRING_LIST,
    excluded_files: NON_EMPTY_STRING_LIST,
    environments: NON_EMPTY_STRING_LIST,
    excluded_environments: NON_EMPTY_STRING_LIST,
    ...POLICY_PROPERTIES,
  },
} as const;

const LINT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ...POLICY_PROPERTIES,
    tools: { type: 'array', items: TOOL },
    overrides: { type: 'array', items: OVERRIDE },
  },
} as const;

const ajv = new Ajv({ allErrors: true });
const validateLintSection = ajv.compile(LINT_SCHEMA);

/** `lint.tools` entries as written in YAML. */
interface RawVerb {
  verb?: string;
  option?: string;
  matches?: string;
  any_operand?: string[];
  redirect?: boolean;
  background?: boolean;
  without_option?: string;
}
interface RawResource {
  verb?: string | RawVerb;
  kind?: string;
  kind_at?: number;
  kind_prefix?: string;
  name_at?: number;
  name_rest?: boolean;
  name_options?: string[];
  name_options_match?: string;
  name_matches?: string;
  name_pattern?: string;
  from_assignment?: boolean;
  default_name?: string;
}
interface RawPair {
  family: 'cleanup' | 'hold';
  open: string | RawVerb;
  close?: string | RawVerb;
  close_binaries?: string[];
  keep?: boolean;
}
interface RawSetting {
  verb: string | RawVerb;
  options?: string[];
  operand_pattern?: string;
}
interface RawTool {
  binaries: string[];
  value_options?: string[];
  boolean_options?: string[];
  long_options_take_value?: boolean;
  combine_short?: boolean;
  verb_depth?: number;
  mutating?: (string | RawVerb)[];
  dry_run?: (string | RawVerb)[];
  backup?: (string | RawVerb)[];
  deletes_data?: (string | RawVerb)[];
  resource_options?: string[];
  resource_operand?: number;
  output_options?: string[];
  reads?: (string | RawVerb)[];
  read_back_exempt?: (string | RawVerb)[];
  inert?: (string | RawVerb)[];
  resources?: RawResource[];
  scope_options?: string[][];
  kind_aliases?: Record<string, string>;
  secret_reads?: (string | RawVerb)[];
  hides_input?: (string | RawVerb)[];
  prompts?: (string | RawVerb)[];
  shows_content?: (string | RawVerb)[];
  outcomes?: { family?: string; verb: string | RawVerb; tokens: string[] }[];
  known_options?: { verb: string | RawVerb; options: string[] }[];
  global_options?: string[];
  pairs?: RawPair[];
  settings?: RawSetting[];
}

type LintSection = Partial<
  Omit<LintConfig, 'source' | 'tools' | 'ruleOptions' | 'overrides'>
> & {
  extends?: string[];
  tools?: RawTool[];
  ruleOptions?: Record<string, unknown[]>;
  overrides?: RawOverride[];
};

/** A `lint.overrides` entry as written. */
type RawOverride = Omit<LintSection, 'tools' | 'overrides'> & {
  files?: string[];
  excluded_files?: string[];
  environments?: string[];
  excluded_environments?: string[];
};

const SELECTOR_KEYS = [
  'files',
  'excluded_files',
  'environments',
  'excluded_environments',
] as const;

const SEVERITY_OF: Record<string, RuleSetting> = {
  off: 'off',
  warn: 'warning',
  warning: 'warning',
  error: 'error',
  '0': 'off',
  '1': 'warning',
  '2': 'error',
};

/** Each rule's options schema, compiled once. */
const optionValidators = new WeakMap<
  RuleOptionsSpec,
  ReturnType<typeof ajv.compile>
>();

/** ajv errors as `lint.rules.<id>…: message`. */
function describeAjvErrors(
  errors: { instancePath: string; message?: string; params: object }[],
  prefix: string[],
): string[] {
  return errors.map((e) => {
    // JSON pointer → dotted path; `~1` is an escaped `/` (rule ids have one).
    const where = [...prefix, ...e.instancePath.split('/').slice(1)]
      .map((part) => part.replace(/~1/g, '/').replace(/~0/g, '~'))
      .join('.');
    const extra =
      'additionalProperty' in e.params
        ? ` '${e.params.additionalProperty}'`
        : 'allowedValues' in e.params
          ? ` (${(e.params.allowedValues as unknown[]).join(', ')})`
          : '';
    return `${where}: ${e.message}${extra}`;
  });
}

/**
 * `rules` entries → severities and options. Options are validated against
 * the rule's own schema; a rule without one takes no options.
 */
function normalizeRules(
  raw: Record<string, RawRuleEntry>,
  label: string,
  registry: LintRegistry,
): {
  rules: Record<string, RuleSetting>;
  ruleOptions: Record<string, unknown[]>;
} {
  const rules: Record<string, RuleSetting> = {};
  const ruleOptions: Record<string, unknown[]> = {};
  for (const [id, entry] of Object.entries(raw)) {
    const [severity, ...options] = Array.isArray(entry) ? entry : [entry];
    const setting = SEVERITY_OF[String(severity)];
    if (setting === undefined) {
      throw new LintConfigError(
        `${label}: lint.rules.${id}: severity must be off, warn, warning, error, 0, 1 or 2 (got ${JSON.stringify(severity)})`,
      );
    }
    rules[id] = setting;
    if (!Array.isArray(entry)) continue;
    const spec = registry.options?.[id];
    if (!spec) {
      if (options.length > 0) {
        throw new LintConfigError(
          `${label}: lint.rules.${id}: this rule takes no options`,
        );
      }
      continue;
    }
    let validate = optionValidators.get(spec);
    if (!validate) {
      validate = ajv.compile(spec.schema);
      optionValidators.set(spec, validate);
    }
    if (!validate(options)) {
      const problems = describeAjvErrors(validate.errors ?? [], [
        'lint',
        'rules',
        id,
        'options',
      ]);
      throw new LintConfigError(`${label}: ${problems.join('; ')}`);
    }
    const problem = spec.check?.(options);
    if (problem) {
      throw new LintConfigError(`${label}: lint.rules.${id}: ${problem}`);
    }
    ruleOptions[id] = options;
  }
  return { rules, ruleOptions };
}

function checkRegex(
  key: string,
  value: string | undefined,
  label: string,
): void {
  if (value === undefined) return;
  try {
    new RegExp(value);
  } catch {
    throw new LintConfigError(
      `${label}: lint.tools: \`${key}: ${value}\` is not a valid regex`,
    );
  }
}

function toVerb(raw: string | RawVerb, label: string): Verb {
  if (typeof raw === 'string') return raw;
  checkRegex('matches', raw.matches, label);
  return {
    verb: raw.verb,
    option: raw.option,
    matches: raw.matches,
    anyOperand: raw.any_operand,
    redirect: raw.redirect,
    background: raw.background,
    withoutOption: raw.without_option,
  };
}

function toResource(raw: RawResource, label: string): ResourceRule {
  checkRegex('name_options_match', raw.name_options_match, label);
  checkRegex('name_matches', raw.name_matches, label);
  checkRegex('name_pattern', raw.name_pattern, label);
  return {
    verb: raw.verb === undefined ? undefined : toVerb(raw.verb, label),
    kind: raw.kind,
    kindAt: raw.kind_at,
    kindPrefix: raw.kind_prefix,
    nameAt: raw.name_at,
    nameRest: raw.name_rest,
    nameOptions: raw.name_options,
    nameOptionsMatch: raw.name_options_match,
    nameMatches: raw.name_matches,
    namePattern: raw.name_pattern,
    fromAssignment: raw.from_assignment,
    defaultName: raw.default_name,
  };
}

function toPair(raw: RawPair, label: string): ActionPair {
  if (raw.close === undefined && !raw.keep) {
    throw new LintConfigError(
      `${label}: lint.tools: a \`pairs\` entry needs \`close\` (or \`keep: true\` for one left in place on purpose)`,
    );
  }
  return {
    family: raw.family,
    open: toVerb(raw.open, label),
    close: raw.close === undefined ? undefined : toVerb(raw.close, label),
    closeBinaries: raw.close_binaries,
    keep: raw.keep,
  };
}

function toSetting(raw: RawSetting, label: string): SettingSpec {
  checkRegex('operand_pattern', raw.operand_pattern, label);
  return {
    verb: toVerb(raw.verb, label),
    options: raw.options,
    operandPattern: raw.operand_pattern,
  };
}

/** A `lint.tools` entry → a tool profile (the same shape as the built-ins). */
export function toolProfile(raw: RawTool, label = 'lint'): ToolProfile {
  const verbs = (list?: (string | RawVerb)[]) =>
    list?.map((v) => toVerb(v, label));
  const valued = [
    ...(raw.value_options ?? []),
    ...(raw.resource_options ?? []),
    ...(raw.resources ?? []).flatMap((r) => r.name_options ?? []),
    ...(raw.scope_options ?? []).flat(),
    ...(raw.settings ?? []).flatMap((s) => s.options ?? []),
  ];
  return {
    id: raw.binaries.join(','),
    binaries: raw.binaries,
    spec: {
      // An option that names a resource or a scope takes a value.
      valueOptions: valued.length > 0 ? valued : undefined,
      booleanOptions: raw.boolean_options,
      longTakesValue: raw.long_options_take_value,
      combineShort: raw.combine_short,
    },
    verbDepth: raw.verb_depth,
    mutating: verbs(raw.mutating),
    dryRun: verbs(raw.dry_run),
    backup: verbs(raw.backup),
    deletesData: verbs(raw.deletes_data),
    resourceOptions: raw.resource_options,
    resourceOperands:
      raw.resource_operand !== undefined
        ? { index: raw.resource_operand }
        : undefined,
    output: raw.output_options ? { options: raw.output_options } : undefined,
    reads: verbs(raw.reads),
    readBackExempt: verbs(raw.read_back_exempt),
    inert: verbs(raw.inert),
    resources: raw.resources?.map((r) => toResource(r, label)),
    scopeOptions: raw.scope_options,
    kindAliases: raw.kind_aliases,
    secretReads: verbs(raw.secret_reads),
    hidesInput: verbs(raw.hides_input),
    prompts: verbs(raw.prompts),
    showsContent: verbs(raw.shows_content),
    outcomes: raw.outcomes?.map((o) => ({
      family: o.family,
      verb: toVerb(o.verb, label),
      tokens: o.tokens,
    })),
    knownOptions: raw.known_options?.map((k) => ({
      verb: toVerb(k.verb, label),
      options: k.options,
    })),
    globalOptions: raw.global_options,
    pairs: raw.pairs?.map((p) => toPair(p, label)),
    settings: raw.settings?.map((p) => toSetting(p, label)),
  };
}

const LIST_KEYS = [
  'protected_branches',
  'identities',
  'known_binaries',
  'aws_sessions',
  'aws_create_allowlist',
] as const;

/**
 * Nearest `samaritan.config.yaml` at or above the operation file's directory
 * (ESLint-style discovery), or undefined.
 */
export function findConfigFile(operationFile: string): string | undefined {
  return findConfig(operationFile)?.file;
}

/** The nearest config file and its text, read once (no check-then-read). */
function findConfig(
  operationFile: string,
): { file: string; text: string } | undefined {
  let dir = dirname(resolve(operationFile));
  for (;;) {
    const file = join(dir, CONFIG_FILE_NAME);
    const text = readIfPresent(file);
    if (text !== undefined) return { file, text };
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A file's text, or undefined when there is no such file. */
function readIfPresent(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      return undefined;
    }
    throw new LintConfigError(
      `${file}: cannot read config: ${(error as Error).message}`,
    );
  }
}

function parseYaml(text: string, label: string): unknown {
  try {
    return yaml.load(text);
  } catch (error) {
    throw new LintConfigError(
      `${label}: cannot read config: ${(error as Error).message.split('\n')[0]}`,
    );
  }
}

function checkSection(
  section: unknown,
  label: string,
  registry: LintRegistry,
): LintSection {
  if (!validateLintSection(section)) {
    const problems = describeAjvErrors(validateLintSection.errors ?? [], [
      'lint',
    ]);
    throw new LintConfigError(`${label}: ${problems.join('; ')}`);
  }
  const checked = checkPolicy(section as LintSection, label, registry);
  if (!checked.overrides) return checked;
  return {
    ...checked,
    overrides: checked.overrides.map(
      (o, k) =>
        checkPolicy(
          o as LintSection,
          `${label}: lint.overrides.${k}`,
          registry,
        ) as RawOverride,
    ),
  };
}

/** Rule ids, rule options and patterns of a section or an override. */
function checkPolicy<T extends LintSection>(
  section: T,
  label: string,
  registry: LintRegistry,
): T {
  const raw = section as Omit<T, 'rules'> & {
    rules?: Record<string, RawRuleEntry>;
  };
  for (const id of Object.keys(raw.rules ?? {})) {
    if (!registry.ids.has(id)) {
      throw new LintConfigError(`${label}: lint.rules: unknown rule '${id}'`);
    }
  }
  const badPattern = patternError(
    [...(raw.banned ?? []), ...(raw.required ?? [])].map((e) => e.pattern),
  );
  if (badPattern) throw new LintConfigError(`${label}: ${badPattern}`);
  if (raw.rules === undefined) return raw as unknown as T;
  return { ...raw, ...normalizeRules(raw.rules, label, registry) } as T;
}

/** A glossary key as matched: case and runs of whitespace do not count. */
const glossaryTerm = (key: string) =>
  key.trim().split(/\s+/).join(' ').toLowerCase();

/** `layer`'s glossary over `base`'s: a later key replaces the same term. */
function mergeGlossary(
  base: Record<string, string>,
  layer: Record<string, string> = {},
): Record<string, string> {
  const terms = new Set(Object.keys(layer).map(glossaryTerm));
  const kept = Object.entries(base).filter(
    ([key]) => !terms.has(glossaryTerm(key)),
  );
  return { ...Object.fromEntries(kept), ...layer };
}

/**
 * Apply `layer` over `base`: rules merge, lists of patterns, vague phrases,
 * the glossary and tools add up, other lists replace.
 */
function merge(
  base: LintConfig,
  layer: LintSection,
  label = 'lint',
): LintConfig {
  const next: LintConfig = {
    ...base,
    rules: { ...base.rules, ...(layer.rules ?? {}) },
    ruleOptions: { ...base.ruleOptions, ...(layer.ruleOptions ?? {}) },
    banned: [...base.banned, ...(layer.banned ?? [])],
    required: [...base.required, ...(layer.required ?? [])],
    vague_phrases: [...base.vague_phrases, ...(layer.vague_phrases ?? [])],
    glossary: mergeGlossary(base.glossary, layer.glossary),
    tools: [
      ...base.tools,
      ...(layer.tools ?? []).map((t) => toolProfile(t, label)),
    ],
  };
  for (const key of LIST_KEYS) {
    if (layer[key] !== undefined) next[key] = [...(layer[key] as string[])];
  }
  return next;
}

/**
 * A section and its `extends:` chain as layers to merge in order, plus the
 * overrides they declare. Each preset applies first, in order; the section's
 * own keys last. A preset is a built-in name (`samaritan:recommended|strict|
 * all`) or a path, relative to the file naming it, to a YAML file holding a
 * `lint:` section (or the section itself). Overrides come out in the same
 * order: an `extends` file's before the section's own.
 */
function sectionLayers(
  section: LintSection,
  label: string,
  baseDir: string,
  registry: LintRegistry,
  seen: Set<string>,
): { layers: LintSection[]; overrides: LintOverride[] } {
  const layers: LintSection[] = [];
  const overrides: LintOverride[] = [];
  for (const name of section.extends ?? []) {
    if (name.startsWith('samaritan:')) {
      const preset = registry.presets[name];
      if (!preset) {
        throw new LintConfigError(
          `${label}: lint.extends: unknown preset '${name}' (${Object.keys(registry.presets).join(', ')})`,
        );
      }
      layers.push({ rules: preset });
      continue;
    }
    const file = resolve(baseDir, name);
    if (seen.has(file)) {
      throw new LintConfigError(
        `${label}: lint.extends: cycle through ${name}`,
      );
    }
    const text = readIfPresent(file);
    if (text === undefined) {
      throw new LintConfigError(
        `${label}: lint.extends: file not found: ${name}`,
      );
    }
    const document = parseYaml(text, file) as { lint?: unknown } | null;
    const inner =
      document && typeof document === 'object' && 'lint' in document
        ? document.lint
        : document;
    const checked = checkSection(inner ?? {}, file, registry);
    const nested = sectionLayers(
      checked,
      file,
      dirname(file),
      registry,
      new Set([...seen, file]),
    );
    layers.push(...nested.layers);
    overrides.push(...nested.overrides);
  }
  layers.push({ ...section, extends: undefined, overrides: undefined });
  (section.overrides ?? []).forEach((raw, k) => {
    const where = `${label}: lint.overrides.${k}`;
    const own: LintSection = { ...raw, extends: undefined };
    for (const key of SELECTOR_KEYS) delete (own as RawOverride)[key];
    const nested = sectionLayers(
      { extends: raw.extends },
      where,
      baseDir,
      registry,
      seen,
    );
    if (nested.overrides.length > 0) {
      throw new LintConfigError(
        `${where}: lint.extends: a file an override extends cannot have overrides of its own`,
      );
    }
    if (nested.layers.some((l) => l.tools !== undefined)) {
      throw new LintConfigError(
        `${where}: lint.extends: a file an override extends cannot set tools (tools apply to every file and environment)`,
      );
    }
    overrides.push({
      ...Object.fromEntries(
        SELECTOR_KEYS.filter((key) => raw[key] !== undefined).map((key) => [
          key,
          raw[key],
        ]),
      ),
      baseDir,
      // The `{ extends }` shell layer sets nothing: drop it.
      layers: [...nested.layers.slice(0, -1), own],
      label: where,
    });
  });
  return { layers, overrides };
}

/** Merge a section, its `extends` and its overrides (kept as data) over `base`. */
function resolveSection(
  section: LintSection,
  label: string,
  baseDir: string,
  registry: LintRegistry,
  seen: Set<string>,
  base: LintConfig,
): LintConfig {
  const { layers, overrides } = sectionLayers(
    section,
    label,
    baseDir,
    registry,
    seen,
  );
  const merged = layers.reduce(
    (config, layer) => merge(config, layer, label),
    base,
  );
  return { ...merged, overrides: [...base.overrides, ...overrides] };
}

/** Does `override` apply to `operationFile` in `env`? Every key given must hold. */
export function overrideApplies(
  override: LintOverride,
  operationFile: string,
  env: string | undefined,
): boolean {
  if (override.files || override.excluded_files) {
    const rel = relative(override.baseDir, resolve(operationFile));
    // ESLint: `files` globs are relative to the config; outside it, no match.
    const inside = rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
    const path = rel.split('\\').join('/');
    if (
      override.files &&
      !(inside && override.files.some((g) => globMatches(g, path)))
    ) {
      return false;
    }
    if (
      override.excluded_files &&
      inside &&
      override.excluded_files.some((g) => globMatches(g, path))
    ) {
      return false;
    }
  }
  if (override.environments || override.excluded_environments) {
    // An operation without environments has nothing to select.
    if (env === undefined) return false;
    if (
      override.environments &&
      !override.environments.some((g) => globMatches(g, env))
    ) {
      return false;
    }
    if (override.excluded_environments?.some((g) => globMatches(g, env))) {
      return false;
    }
  }
  return true;
}

/** Does any override select by environment? */
export function hasEnvironmentOverrides(config: LintConfig): boolean {
  return config.overrides.some(
    (o) =>
      o.environments !== undefined || o.excluded_environments !== undefined,
  );
}

/**
 * The config for one operation file in one environment (`env` undefined:
 * no environment, so overrides that select by environment do not apply):
 * the base config, then each override that applies, in order, merged the
 * ESLint way (later wins; a severity-only entry keeps earlier options, an
 * entry with options replaces them).
 */
export function configFor(
  config: LintConfig,
  operationFile: string,
  env?: string,
): LintConfig {
  let out = config;
  for (const override of config.overrides) {
    if (!overrideApplies(override, operationFile, env)) continue;
    for (const layer of override.layers) {
      out = merge(out, layer, override.label);
    }
  }
  return out;
}

/**
 * Read the `lint:` section of a config file. A file without one gives the
 * defaults. Throws `LintConfigError` for an unreadable file, an unknown key,
 * a bad severity, an unknown rule id or preset, an `extends` cycle, or a
 * pattern that is not one command.
 */
export function readLintConfig(
  configFile: string,
  registry: LintRegistry,
  profiles: string[] = [],
  text?: string,
): LintConfig {
  const content = text ?? readIfPresent(configFile);
  if (content === undefined) {
    throw new LintConfigError(`config file not found: ${configFile}`);
  }
  const document = parseYaml(content, configFile) as {
    lint?: unknown;
  } | null;
  const section = document?.lint ?? {};
  const checked = checkSection(section, configFile, registry);
  const config = resolveSection(
    { ...checked, extends: [...profiles, ...(checked.extends ?? [])] },
    configFile,
    dirname(configFile),
    registry,
    new Set([resolve(configFile)]),
    defaultLintConfig(),
  );
  return { ...config, source: configFile };
}

/**
 * Config for linting `operationFile`: the explicit file when given, else the
 * nearest `samaritan.config.yaml`, else the defaults. `profiles` (e.g.
 * `samaritan:strict` from `lint --strict`) apply before the file's own
 * `extends:` and rules.
 */
export function loadLintConfig(
  operationFile: string,
  registry: LintRegistry,
  explicitConfig?: string,
  profiles: string[] = [],
): LintConfig {
  if (explicitConfig) {
    return readLintConfig(explicitConfig, registry, profiles);
  }
  const found = findConfig(operationFile);
  if (found) return readLintConfig(found.file, registry, profiles, found.text);
  return resolveSection(
    { extends: profiles },
    'lint',
    dirname(resolve(operationFile)),
    registry,
    new Set(),
    defaultLintConfig(),
  );
}
