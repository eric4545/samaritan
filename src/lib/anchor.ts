import type { Step } from '../models/operation';
import { hasRollbackContent } from './rollback';

/**
 * Slugify a human name into a Markdown/HTML anchor-safe token: lowercase,
 * non-alphanumeric runs collapsed to single hyphens, no leading/trailing hyphen.
 * Used for run-manifest step keys (`resolveStepKey`). NOT a heading anchor:
 * renderers slug headings with `headingSlug`.
 */
export function slugify(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Stable per-step key: the authored `id` when present, else the slugified name.
 * Used to match run-manifest evidence to steps.
 */
export function resolveStepKey(step: Pick<Step, 'id' | 'name'>): string {
  return step.id ?? slugify(step.name);
}

/**
 * The anchor GitHub gives a Markdown heading (github-slugger's rule): lowercase,
 * drop every character that is not a letter, mark, decimal digit, connector
 * punctuation (`_`), space or `-`, then turn each space into `-`. Nothing is
 * collapsed or trimmed: `Deploy  app` → `deploy--app`, `v1.2` → `v12`,
 * `Scale_up` → `scale_up`, and letters outside A-Z are kept. `slugify` above
 * is NOT this (it maps `_` and every non-ASCII letter to `-`), which is why it
 * must never name a heading's anchor.
 *
 * Checked against github-slugger itself in `tests/lib/anchor.test.ts`; for a
 * character newer than github-slugger's Unicode tables this keeps it where
 * github-slugger drops it, never the other way round.
 */
export function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc} -]/gu, '')
    .replace(/ /g, '-');
}

/**
 * Default heading for a step's folded rollback in `aggregate_step_rollbacks`
 * mode — e.g. `Rollback for "Deploy app"`. The inline jump-link label AND the
 * target heading in the Rollback Plan are both the heading `rollbackAnchors`
 * assigns (this text, or this text plus ` (2)` when its anchor is taken), so a
 * reader searching the phrase finds the link and its destination together.
 * Uses the RAW `step.name` (not variable-resolved) so the anchor is
 * resolution-independent, matching the provenance label in
 * `buildGlobalRollback`.
 */
export function stepRollbackHeadingText(step: Pick<Step, 'name'>): string {
  return `Rollback for "${step.name}"`;
}

/** Where a step's inline rollback link points: its heading and that heading's anchor. */
export interface RollbackLink {
  heading: string;
  anchor: string;
}

/** One manual's rollback links, keyed by RAW step name (same name, same heading). */
export type RollbackAnchors = ReadonlyMap<string, RollbackLink>;

/**
 * Give every step with rollback content (sub-steps included, document order)
 * a heading whose anchor no earlier step has. The first name keeps
 * `Rollback for "<name>"`; a later, DIFFERENT name whose anchor is taken
 * ("Deploy-App" after "Deploy app", or any two names with no ASCII letter
 * under the old slug) gets ` (2)`, ` (3)`, … — the first suffix whose anchor
 * is free. Two steps with the SAME name share one heading, as before.
 *
 * The link sites and the Rollback Plan headings both read this table (the
 * renderers build it once from the steps they pass to `buildEffectiveRollback`),
 * so a link and its heading cannot drift. Proved in `formal/Samaritan/Manual.lean`:
 * the anchors are pairwise distinct, each equals `headingSlug` of its heading,
 * and a name whose anchor is free keeps the plain heading.
 */
export function rollbackAnchors(steps: Step[] | undefined): RollbackAnchors {
  const table = new Map<string, RollbackLink>();
  const taken = new Set<string>();
  const visit = (list: Step[] | undefined): void => {
    for (const step of list ?? []) {
      if (
        !table.has(step.name) &&
        (step.rollback ?? []).some(hasRollbackContent)
      ) {
        const link = freeRollbackLink(stepRollbackHeadingText(step), taken);
        taken.add(link.anchor);
        table.set(step.name, link);
      }
      visit(step.sub_steps);
    }
  };
  visit(steps);
  return table;
}

/** `base`, else `base (k)` for the least k ≥ 2 whose anchor is not taken. */
function freeRollbackLink(
  base: string,
  taken: ReadonlySet<string>,
): RollbackLink {
  let heading = base;
  // `headingSlug(base + " (k)")` is `headingSlug(base) + "-k"`: a new anchor for
  // every k, so this ends after at most `taken.size` tries.
  for (let k = 2; taken.has(headingSlug(heading)); k++) {
    heading = `${base} (${k})`;
  }
  return { heading, anchor: headingSlug(heading) };
}

/**
 * The link for one step: its entry in `links`, else (a step the table was not
 * built from) its plain heading.
 */
export function rollbackLinkFor(
  links: RollbackAnchors,
  step: Pick<Step, 'name'>,
): RollbackLink {
  const heading = stepRollbackHeadingText(step);
  return links.get(step.name) ?? { heading, anchor: headingSlug(heading) };
}
