import type { ValidationError } from '../validation/schema-validator';
import {
  authoredWhenOf,
  formatSourcePath,
  getStepSource,
  type StepSource,
  setStepSource,
} from './step-source';

/**
 * `when:` on a `uses:` entry: the environments the whole imported block runs
 * in. Two phases, because a loop variable (`when: ["${TARGET}"]` under a
 * `foreach`) has no value yet when the file is expanded:
 *
 * 1. `recordImport` puts the entry's list on each expanded step
 *    (`importScopes`), where `foreach` fills it in like any step field.
 * 2. `applyImportScopes` runs once on the finished tree: it merges the lists
 *    into the step's own `when:` and removes `importScopes`, so everything
 *    after the parser reads one list per step.
 *
 * The merge is an intersection: an import narrows what the file allows, it
 * never widens it. A step left with no environment is dropped, like a step of
 * another group. It must not be kept with an empty list: `when: []` means
 * EVERY environment.
 */

export interface ImportScope {
  /** Index in the parse's list of `UsesImport`s. */
  entry: number;
  when: string[];
}

interface ScopedStep {
  name?: string;
  when?: string[];
  /** Innermost import first. Only between the two phases. */
  importScopes?: ImportScope[];
  sub_steps?: ScopedStep[];
  rollback?: ScopedStep[];
  variants?: Record<string, { rollback?: unknown }>;
}

/** One expanded `uses:` entry, kept so lint can report on it. */
export interface UsesImport {
  /** The path or URL as written. */
  uses: string;
  source: StepSource;
  /** The entry's `when:`, one list per value a loop gave it. */
  whens: string[][];
  /** Keys written on the entry that the expansion does not read. */
  ignoredKeys: string[];
  /** The `when:` of each step this entry kept. */
  kept: string[][];
  /** The steps this entry's `when:` removed. */
  leftOut: LeftOutStep[];
}

export interface LeftOutStep {
  name?: string;
  /** The step's own `when:` in the file. */
  when?: string[];
  source?: StepSource;
}

/**
 * Keys that act on a `uses:` entry, or are only a label there. `type` is
 * harmless: a named entry had to carry one before it became optional.
 */
const IMPORT_KEYS = new Set([
  'uses',
  'with',
  'when',
  'groups',
  'name',
  'description',
  'type',
]);

function ignoredImportKeys(entry: Record<string, unknown>): string[] {
  return Object.keys(entry).filter(
    (key) => !IMPORT_KEYS.has(key) && !key.startsWith('x-'),
  );
}

const isNameList = (when: unknown): when is string[] =>
  Array.isArray(when) &&
  when.every((env) => typeof env === 'string' && env.length > 0);

const hasPlaceholder = (when: string[]): boolean =>
  when.some((env) => env.includes('${'));

/** The environments in both lists. No list (or an empty one) is every one. */
export function intersectWhen(
  own: string[] | undefined,
  outer: string[] | undefined,
): string[] | undefined {
  if (!outer || outer.length === 0) return own;
  if (!own || own.length === 0) return [...outer];
  return own.filter((env) => outer.includes(env));
}

/**
 * What the schema says about `when:`, for an entry it never saw: one in an
 * imported file, or one whose value came from `with:`. Read as "no `when:`",
 * an empty or malformed list would import for every environment.
 */
export function malformedImportWhen(entry: {
  uses: string;
  when?: unknown;
}): string | undefined {
  const { when } = entry;
  if (when === undefined) return undefined;
  if (isNameList(when) && when.length > 0) return undefined;
  return `\`when:\` on \`uses: ${entry.uses}\` must be an environment name or a non-empty list of them (got ${JSON.stringify(when)})`;
}

/** Phase 1: note the entry, and its `when:` on every step it gave. */
export function recordImport<T extends object>(
  imports: UsesImport[],
  entry: { uses: string; when?: string[] },
  steps: T[],
  source: StepSource,
): void {
  const { when } = entry;
  const index =
    imports.push({
      uses: entry.uses,
      source,
      whens: when && !hasPlaceholder(when) ? [when] : [],
      ignoredKeys: ignoredImportKeys(entry),
      kept: [],
      leftOut: [],
    }) - 1;
  if (!when) return;
  for (const step of steps as ScopedStep[])
    step.importScopes = [...(step.importScopes ?? []), { entry: index, when }];
}

/**
 * Phase 2: narrow every step of the tree (sub-steps, rollbacks and variant
 * rollbacks included) to the imports it came through.
 */
export function applyImportScopes<T extends object>(
  steps: T[],
  imports: UsesImport[],
): T[] {
  return (steps as ScopedStep[]).filter((step) => {
    if (step.importScopes && !narrowStep(step, step.importScopes, imports))
      return false;
    if (step.sub_steps)
      step.sub_steps = applyImportScopes(step.sub_steps, imports);
    if (Array.isArray(step.rollback))
      step.rollback = applyImportScopes(step.rollback, imports);
    for (const variant of Object.values(step.variants ?? {}))
      if (Array.isArray(variant?.rollback))
        variant.rollback = applyImportScopes(variant.rollback, imports);
    return true;
  }) as T[];
}

/** False when the step shares no environment with one of its imports. */
function narrowStep(
  step: ScopedStep,
  scopes: ImportScope[],
  imports: UsesImport[],
): boolean {
  delete step.importScopes;
  // Every list first: an inner import that drops the step must not hide a
  // wrong name on an outer one.
  for (const { entry, when } of scopes) imports[entry].whens.push(when);
  const authored = authoredWhenOf(step);
  if (step.when !== undefined && !isNameList(step.when))
    throw new Error(
      `step "${step.name ?? '(unnamed)'}": \`when:\` must be an environment name or a list of them (got ${JSON.stringify(step.when)})`,
    );
  const source = getStepSource(step);
  for (const { entry, when } of scopes) {
    const narrowed = intersectWhen(step.when, when) as string[];
    if (narrowed.length === 0) {
      imports[entry].leftOut.push({ name: step.name, when: authored, source });
      return false;
    }
    imports[entry].kept.push(narrowed);
    step.when = narrowed;
  }
  // Keep what the file says, so lint reports a bad name where it is written.
  if (source) setStepSource(step, { ...source, authoredWhen: authored ?? [] });
  return true;
}

/**
 * Import `when:` names that stop the parse. In the operation's own file a name
 * it does not declare is a mistake that would remove the steps from an
 * environment (or from all of them) without a trace, so it is an error, like
 * an unknown group. A shared file may name environments that only its other
 * users declare: there it stays the `flow/when-undeclared` finding every step
 * gets. A `${VAR}` nothing filled in is an error in both.
 */
export function importScopeErrors(
  imports: UsesImport[],
  operationFile: string,
  declared: string[],
): ValidationError[] {
  const errors = new Map<string, ValidationError>();
  for (const { source, uses, whens } of imports) {
    const own = source.file === operationFile;
    for (const env of new Set(whens.flat())) {
      const unresolved = String(env).includes('${');
      if (!unresolved && (!own || declared.includes(env))) continue;
      const field = `${formatSourcePath(source.path)}.when`;
      const message = unresolved
        ? `\`when:\` on \`uses: ${uses}\` still holds '${env}': only a loop variable or a \`with:\` value is filled in here`
        : `\`when:\` on \`uses: ${uses}\` names '${env}', not declared under \`environments:\` (declared: ${declared.join(', ')})`;
      errors.set(`${source.file} ${field} ${env}`, {
        field,
        message: own ? message : `${source.file}: ${message}`,
      });
    }
  }
  return [...errors.values()];
}

const IMPORTS = Symbol.for('samaritan.usesImports');

/** Non-enumerable, like the step source: no output or session file sees it. */
export function setUsesImports(operation: object, imports: UsesImport[]): void {
  Object.defineProperty(operation, IMPORTS, {
    value: imports,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

export function getUsesImports(operation: object): UsesImport[] {
  return (operation as Record<symbol, UsesImport[] | undefined>)[IMPORTS] ?? [];
}
