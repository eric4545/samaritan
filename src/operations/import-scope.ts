import {
  authoredWhenOf,
  getStepSource,
  type StepSource,
  setStepSource,
} from './step-source';

/**
 * `when:` on a `uses:` entry: the environments the whole imported block runs
 * in. It is merged into each imported step's own `when:` while the file is
 * expanded, so everything after the parser still reads one list per step.
 *
 * The merge is an intersection: an import narrows what the file allows, it
 * never widens it. A step left with no environment is dropped, like a step of
 * another group. It must not be kept with an empty list: `when: []` means
 * EVERY environment.
 */

type Scoped = { name?: string; when?: string[] };

/** One expanded `uses:` entry, kept so lint can report on it. */
export interface UsesImport {
  /** The path or URL as written. */
  uses: string;
  source: StepSource;
  rollback: boolean;
  when?: string[];
  /** Keys written on the entry that the expansion does not read. */
  ignoredKeys: string[];
  /** How many steps the file gave, before `when:` left any out. */
  total: number;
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

export function ignoredImportKeys(entry: Record<string, unknown>): string[] {
  return Object.keys(entry).filter(
    (key) => !IMPORT_KEYS.has(key) && !key.startsWith('x-'),
  );
}

/** The environments in both lists. No list (or an empty one) is every one. */
export function intersectWhen(
  own: string[] | undefined,
  outer: string[] | undefined,
): string[] | undefined {
  if (!outer || outer.length === 0) return own;
  if (!own || own.length === 0) return [...outer];
  return own.filter((env) => outer.includes(env));
}

/** Narrow freshly expanded steps to the import's `when:`. */
export function scopeImportedSteps<T extends Scoped>(
  steps: T[],
  when: string[] | undefined,
): { steps: T[]; leftOut: LeftOutStep[] } {
  if (!when || when.length === 0) return { steps, leftOut: [] };
  const kept: T[] = [];
  const leftOut: LeftOutStep[] = [];
  for (const step of steps) {
    const source = getStepSource(step);
    const authored = authoredWhenOf(step);
    const narrowed = intersectWhen(step.when, when);
    if (narrowed?.length === 0) {
      leftOut.push({ name: step.name, when: authored, source });
      continue;
    }
    // Keep what the file says, so lint reports a bad name where it is written.
    if (source)
      setStepSource(step, { ...source, authoredWhen: authored ?? [] });
    step.when = narrowed;
    kept.push(step);
  }
  return { steps: kept, leftOut };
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
