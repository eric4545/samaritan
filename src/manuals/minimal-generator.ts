import { renderExpectParts } from '../lib/assertions';
import { confirmLine } from '../lib/confirm';
import {
  filterRollbackStepsForEnvironment,
  hasRollbackContent,
  rollbackAppliesToEnv,
} from '../lib/rollback';
import {
  mergeStepVariant,
  substituteExpectVars,
  substituteVariables,
} from '../lib/step-resolution';
import type { Operation, RollbackStep, Step } from '../models/operation';

/**
 * Minimal Markdown manual (`generate manual --minimal`): one environment, a
 * one-line `#` heading per step, the raw command lines (no code fences, no
 * labels), and one `### expect <check>` line per check. Built to be read raw
 * or pasted into a terminal; everything else (front matter, tables, emoji,
 * PIC, evidence, timeline, step numbers) is left out.
 *
 * Variables are always substituted (env + step variables), so commands paste
 * as-is, except where a step sets `options.substitute_vars: false`.
 */
export function generateMinimalManual(
  operation: Operation,
  targetEnv: string | undefined,
): string {
  const env = targetEnv
    ? operation.environments?.find((e) => e.name === targetEnv)
    : undefined;
  const envVars = env?.variables ?? {};
  const envName = targetEnv ?? '';
  const blocks: string[][] = [];

  const appliesToEnv = (when?: string[]): boolean =>
    !when || when.length === 0 || when.includes(envName);

  const resolveWith =
    (stepVars: Record<string, any> | undefined, substitute: boolean) =>
    (s: string): string =>
      substitute ? substituteVariables(s, envVars, stepVars) : s;

  function renderStep(step: Step, depth: number): void {
    const s = mergeStepVariant(step, envName);
    const substitute = s.options?.substitute_vars ?? true;
    const resolveText = resolveWith(s.variables, true);
    const resolveContent = resolveWith(s.variables, substitute);
    const lines: string[] = [];

    lines.push(
      `${depth === 0 ? '#' : '##'} ${oneLine(resolveText(s.description || s.name))}`,
    );
    pushBody(lines, s, resolveContent);

    if (s.expect != null) {
      const expect = substitute
        ? substituteExpectVars(s.expect, envVars, s.variables)
        : s.expect;
      for (const part of renderExpectParts(expect)) {
        lines.push(`### expect ${oneLine(part)}`);
      }
    }
    const confirm = confirmLine(s.confirm, resolveText);
    if (confirm) lines.push(`### confirm ${oneLine(confirm)}`);

    const rollbacks = (s.rollback ?? []).filter(
      (rb) => hasRollbackContent(rb) && rollbackAppliesToEnv(rb, envName),
    );
    if (rollbacks.length > 0) {
      lines.push('### rollback');
      for (const rb of rollbacks) pushRollback(lines, rb, s.variables);
    }

    blocks.push(lines);

    for (const sub of step.sub_steps ?? []) {
      if (appliesToEnv(sub.when)) renderStep(sub, depth + 1);
    }
  }

  function pushRollback(
    lines: string[],
    rb: RollbackStep,
    parentVars: Record<string, any> | undefined,
  ): void {
    const vars = { ...(parentVars ?? {}), ...(rb.variables ?? {}) };
    const substitute = rb.options?.substitute_vars ?? true;
    pushBody(lines, rb, resolveWith(vars, substitute));
    for (const sub of rb.sub_steps ?? []) {
      if (rollbackAppliesToEnv(sub, envName)) pushRollback(lines, sub, vars);
    }
  }

  for (const step of operation.steps ?? []) {
    if (appliesToEnv(step.when)) renderStep(step, 0);
  }

  // Operation-level rollback plan: only the explicit `rollback.steps`.
  // Per-step rollbacks (aggregated or not) are already shown under each step.
  const planSteps = filterRollbackStepsForEnvironment(
    operation.rollback?.steps ?? [],
    envName,
  ).filter(hasRollbackContent);
  if (planSteps.length > 0) {
    const lines = ['# rollback'];
    for (const rb of planSteps) pushRollback(lines, rb, {});
    blocks.push(lines);
  }

  return `${blocks.map((b) => b.join('\n')).join('\n\n')}\n`;
}

/** The instruction, command and script of a step or rollback step, raw. */
function pushBody(
  lines: string[],
  s: Pick<Step, 'instruction' | 'command' | 'script'>,
  resolve: (text: string) => string,
): void {
  if (s.instruction) lines.push(...rawLines(resolve(s.instruction)));
  if (s.command) lines.push(...rawLines(stripFence(resolve(s.command))));
  // One runnable line: inlining the file would turn its `# comments` into
  // headings.
  if (s.script) lines.push(`bash ${s.script}`);
}

/** Trimmed lines with no leading/trailing blank lines. */
function rawLines(text: string): string[] {
  return text
    .replace(/^\s*\n/, '')
    .trimEnd()
    .split('\n');
}

/** Drop an authored ```lang … ``` fence around a command. */
function stripFence(text: string): string {
  const lines = text.trim().split('\n');
  if (
    lines.length >= 2 &&
    /^```/.test(lines[0]) &&
    /^```\s*$/.test(lines[lines.length - 1])
  ) {
    return lines.slice(1, -1).join('\n');
  }
  return text;
}

/** First non-empty line, trimmed: headings and expect lines stay one line. */
function oneLine(text: string): string {
  return (
    String(text)
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? ''
  );
}
