import type { NormalizedCommand } from './command-model';
import { verbMatches } from './tools/match';
import type { ResourceRule, ToolProfile } from './tools/types';

/**
 * What a command acts on, as far as its text says: a kind, the names it gives
 * and the scope options it sets. Nothing is expanded: `${APP}` is a name
 * written as `${APP}`.
 */
export interface ResourceKey {
  /** `deployment`, `aws:secretsmanager`, `path`; undefined when not given. */
  kind?: string;
  /** Names given; empty means the whole kind (a listing such as `get deploy`). */
  names: string[];
  /** The command acts on the kind itself (`crontab`): no name to give. */
  whole: boolean;
  /** Scope option values by scope (first spelling): `{ '-n': 'staging' }`. */
  scope: Record<string, string>;
}

/** Same resource, another one, or the text cannot tell. */
export type KeyMatch = 'same' | 'different' | 'unknown';

const hasVariable = (word: string): boolean => word.includes('$');

function normalizeKind(raw: string, profile: ToolProfile): string {
  const kind = raw.toLowerCase();
  const aliases = profile.kindAliases ?? {};
  if (aliases[kind]) return aliases[kind];
  // `deployment.apps` → `deployment`.
  const bare = kind.split('.')[0];
  return aliases[bare] ?? bare;
}

function applyPattern(names: string[], pattern?: string): string[] {
  if (!pattern) return names;
  const re = new RegExp(pattern);
  return names.map((name) => re.exec(name)?.[1] ?? name);
}

const hasNameSource = (rule: ResourceRule): boolean =>
  rule.fromAssignment === true ||
  rule.kindAt !== undefined ||
  rule.nameAt !== undefined ||
  rule.nameOptions !== undefined ||
  rule.nameOptionsMatch !== undefined ||
  rule.nameMatches !== undefined;

function scopeOf(
  cmd: NormalizedCommand,
  profile: ToolProfile,
): Record<string, string> {
  const scope: Record<string, string> = {};
  for (const spellings of profile.scopeOptions ?? []) {
    const value = cmd.options.find(
      (o) => o.value !== undefined && spellings.includes(o.name),
    )?.value;
    if (value !== undefined) scope[spellings[0]] = value;
  }
  return scope;
}

/**
 * The resource `cmd` names, read with its program's profile; undefined when
 * no `resources` entry applies or the kind is not written statically enough
 * (`kubectl get -f web.yaml`, `kubectl get deploy,svc`).
 */
export function resourceKeyOf(
  cmd: NormalizedCommand,
  profile: ToolProfile | undefined,
): ResourceKey | undefined {
  const rule = profile?.resources?.find(
    (r) => r.verb === undefined || verbMatches(r.verb, cmd),
  );
  if (!profile || !rule) return undefined;

  let kind = rule.kind;
  const names: string[] = [];
  let nameAt = rule.nameAt;
  if (rule.kindAt !== undefined) {
    const word = cmd.operands[rule.kindAt];
    if (word === undefined || word.includes(',')) return undefined;
    const slash = word.indexOf('/');
    if (slash > 0) {
      kind = normalizeKind(word.slice(0, slash), profile);
      names.push(word.slice(slash + 1));
    } else {
      kind = `${rule.kindPrefix ?? ''}${normalizeKind(word, profile)}`;
      const namedElsewhere =
        rule.nameOptions !== undefined ||
        rule.nameOptionsMatch !== undefined ||
        rule.nameMatches !== undefined;
      if (nameAt === undefined && !namedElsewhere) nameAt = rule.kindAt + 1;
    }
  }
  if (nameAt !== undefined && names.length === 0) {
    const words = rule.nameRest
      ? cmd.operands.slice(nameAt)
      : [cmd.operands[nameAt]];
    names.push(...words.filter((w): w is string => w !== undefined));
  }
  const optionRe = rule.nameOptionsMatch
    ? new RegExp(rule.nameOptionsMatch)
    : undefined;
  for (const option of cmd.options) {
    if (option.value === undefined) continue;
    if (
      rule.nameOptions?.includes(option.name) ||
      optionRe?.test(option.name)
    ) {
      names.push(option.value);
    }
  }
  if (rule.nameMatches !== undefined) {
    const re = new RegExp(rule.nameMatches);
    names.push(...cmd.operands.filter((w) => re.test(w)));
  }
  if (rule.fromAssignment && cmd.assignedTo) names.push(`$${cmd.assignedTo}`);
  if (names.length === 0 && rule.defaultName !== undefined) {
    names.push(rule.defaultName);
  }
  return {
    kind,
    names: applyPattern(names, rule.namePattern),
    whole: !hasNameSource(rule),
    scope: scopeOf(cmd, profile),
  };
}

/** `${TMP}` and `$TMP` are one variable. */
const plain = (name: string): string =>
  name.replace(/\$\{(\w+)\}/g, (_, v: string) => `$${v}`);

/** Does reading `read` show `changed`? A directory or prefix shows what is under it. */
function covers(a: string, b: string): boolean {
  const changed = plain(a);
  const read = plain(b);
  if (changed === read) return true;
  if (read.endsWith('/')) return changed.startsWith(read);
  return changed.startsWith(`${read}/`);
}

const worst = (a: KeyMatch, b: KeyMatch): KeyMatch =>
  a === 'different' || b === 'different'
    ? 'different'
    : a === 'unknown' || b === 'unknown'
      ? 'unknown'
      : 'same';

/**
 * Does a read of `read` look at the resource `changed`? `unknown` when the
 * text cannot tell: a variable on one side only, a scope (`-n`, `--region`)
 * given on one side only, or a wildcard kind (`kubectl get all`).
 */
export function compareKeys(changed: ResourceKey, read: ResourceKey): KeyMatch {
  let verdict: KeyMatch = 'same';
  if (changed.kind !== undefined && read.kind !== undefined) {
    if (read.kind === '*' || changed.kind === '*') verdict = 'unknown';
    else if (changed.kind !== read.kind) {
      if (!hasVariable(changed.kind) && !hasVariable(read.kind)) {
        return 'different';
      }
      verdict = 'unknown';
    }
  }

  for (const scope of new Set([
    ...Object.keys(changed.scope),
    ...Object.keys(read.scope),
  ])) {
    const a = changed.scope[scope];
    const b = read.scope[scope];
    if (a === b) continue;
    if (a === undefined || b === undefined || hasVariable(a) || hasVariable(b))
      verdict = worst(verdict, 'unknown');
    else return 'different';
  }

  // A listing of the kind shows every name in it.
  if (read.names.length === 0) return verdict;
  if (changed.names.some((a) => read.names.some((b) => covers(a, b)))) {
    return verdict;
  }
  const variable = [...changed.names, ...read.names].some(hasVariable);
  return variable ? worst(verdict, 'unknown') : 'different';
}

/** `deployment web-server`, `aws:secretsmanager web-server/db`, `crontab`. */
export function describeKey(key: ResourceKey): string {
  return [key.kind, key.names.join(', ')].filter(Boolean).join(' ');
}
