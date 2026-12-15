/**
 * Which steps a manual covers, and how it marks the ones `when:` leaves out.
 *
 * A step keeps its authored number in every manual (the run loop, `--from-step`,
 * the pickers and `report.md` use the same number). A step whose `when:` names
 * none of the manual's environments is therefore not dropped: it is printed as
 * a short, non-actionable entry (number, name, the environments it runs in) so
 * a reader sees why the numbering has a gap. Its command, instructions, checks
 * and evidence are never printed for an environment it does not run in.
 */

export interface ScopedStep {
  when?: string[];
}

/** True when the step runs in at least one of `envNames` (no `when` = all). */
export function isStepInScope(step: ScopedStep, envNames: string[]): boolean {
  if (!step.when || step.when.length === 0) return true;
  return step.when.some((env) => envNames.includes(env));
}

/**
 * One line saying why a step is not part of this manual, e.g.
 * `Not in staging: runs only in production`. With several environments (the
 * multi-environment manual), a step can only be out of scope when its `when:`
 * names environments the operation does not declare.
 */
export function outOfScopeNote(step: ScopedStep, envNames: string[]): string {
  const where =
    envNames.length === 1
      ? `Not in ${envNames[0]}`
      : 'Not in any environment of this operation';
  return `${where}: runs only in ${(step.when ?? []).join(', ')}`;
}

/**
 * The steps (and, recursively, sub-steps) that run in at least one of
 * `envNames`. For sections that list what a manual's environments DO, such as
 * rollback procedures, where a left-out step has nothing to contribute.
 */
export function filterScopedSteps<T extends ScopedStep & { sub_steps?: T[] }>(
  steps: T[],
  envNames: string[],
): T[] {
  return steps
    .filter((step) => isStepInScope(step, envNames))
    .map((step) =>
      step.sub_steps && step.sub_steps.length > 0
        ? { ...step, sub_steps: filterScopedSteps(step.sub_steps, envNames) }
        : step,
    );
}
