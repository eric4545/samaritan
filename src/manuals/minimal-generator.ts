import { renderExpectParts } from '../lib/assertions';
import { closesFence, fenceMarker, stripFencePairs } from '../lib/code-fence';
import { normalizeConfirm } from '../lib/confirm';
import { filterRollbackByEnv, hasRollbackContent } from '../lib/rollback';
import {
  mergeStepVariant,
  resolveDisplayText,
  shouldRenderStepForEnvironment,
  substituteExpectVars,
} from '../lib/step-resolution';
import type { Operation, RollbackStep, Step } from '../models/operation';

type Vars = Record<string, any>;

/** What a step and a rollback entry both run and check. */
type Runnable = Pick<
  Step,
  'instruction' | 'command' | 'script' | 'expect' | 'confirm' | 'options'
>;

/**
 * Minimal Markdown manual (`generate manual --minimal`): one environment, a
 * one-line `#` heading per step, the raw command lines (no code fences, no
 * labels), and one `### expect <check>` line per check. Built to be read raw
 * or pasted into a terminal; everything else (front matter, tables, emoji,
 * PIC, evidence, timeline, step numbers) is left out.
 *
 * Variables are always substituted (env + step variables), so commands paste
 * as-is, except where a step sets `options.substitute_vars: false`.
 *
 * A step (or rollback entry) with `options.verbatim: true` keeps the code
 * fences of its instruction and description: its fenced text is to be pasted
 * exactly, and a Markdown viewer would otherwise eat `<@U…>` / `<url|label>`
 * tokens, join its lines and turn a `#` line into a heading.
 */
export function generateMinimalManual(
  operation: Operation,
  envName: string,
): string {
  const envVars =
    operation.environments?.find((e) => e.name === envName)?.variables ?? {};
  const resolve = (text: string, vars: Vars | undefined, substitute = true) =>
    resolveDisplayText(text, substitute, envVars, vars);
  const blocks: string[] = [];

  /** Instruction, command, script, `### expect` and `### confirm` lines. */
  function pushRunnable(lines: string[], s: Runnable, vars: Vars | undefined) {
    // Headings, conditions and questions always resolve; the body and the
    // checks follow the step's `substitute_vars`.
    const substitute = s.options?.substitute_vars ?? true;
    const body = (text: string) => resolve(text, vars, substitute);
    // Prose may wrap code in fences: drop matched fence pairs, unless the
    // step marks its fenced text as paste-exact (`options.verbatim`).
    if (s.instruction) {
      const text = body(s.instruction);
      lines.push(
        ...trimBlankLines(
          s.options?.verbatim ? text.split('\n') : stripFencePairs(text),
        ),
      );
    }
    // A command is code: only a fence around the WHOLE command is markup. A
    // fence line inside it (heredoc body, quoted string) is content.
    if (s.command) {
      lines.push(...trimBlankLines(stripWrappingFence(body(s.command))));
    }
    // One runnable line, variables resolved as the run does: inlining the
    // file would turn its `# comments` into headings.
    if (s.script) lines.push(body(`bash ${s.script}`));
    if (s.expect != null) {
      const expect = substitute
        ? substituteExpectVars(s.expect, envVars, vars)
        : s.expect;
      for (const part of renderExpectParts(expect, { includeRetry: false })) {
        lines.push(`### expect ${escapeNewlines(part)}`);
      }
    }
    const confirm = normalizeConfirm(s.confirm, (t) => resolve(t, vars));
    if (confirm) lines.push(`### confirm ${joinLines(confirm.prompt)}`);
  }

  function renderStep(step: Step, depth: number): void {
    const s = mergeStepVariant(step, envName);
    // The heading is the description's first prose line; a code block in the
    // description is content, so its lines follow the heading raw.
    const desc = splitDescription(
      s.description ? resolve(s.description, s.variables) : '',
      s.options?.verbatim ?? false,
    );
    const heading = desc.heading || joinLines(resolve(s.name, s.variables));
    const lines = [`${depth === 0 ? '#' : '##'} ${heading}`];
    if (s.if) lines.push(`### if ${joinLines(resolve(s.if, s.variables))}`);
    lines.push(...desc.code);
    pushRunnable(lines, s, s.variables);
    if (s.type === 'approval') {
      const approvers = s.approval?.approvers?.join(', ');
      lines.push(approvers ? `### approval ${approvers}` : '### approval');
    }

    // Entries (and nested sub-steps) for other environments are dropped
    // first, so a group left empty prints no `### rollback`.
    const rollbacks = filterRollbackByEnv(s.rollback ?? [], envName).filter(
      hasRollbackContent,
    );
    if (rollbacks.length > 0) {
      lines.push('### rollback');
      for (const rb of rollbacks) pushRollback(lines, rb, s.variables);
    }
    blocks.push(lines.join('\n'));

    for (const sub of step.sub_steps ?? []) {
      if (shouldRenderStepForEnvironment(sub, envName)) {
        renderStep(sub, depth + 1);
      }
    }
  }

  /** A rollback entry (already env-filtered) and its sub-steps, raw. */
  function pushRollback(lines: string[], rb: RollbackStep, parentVars?: Vars) {
    const vars = { ...parentVars, ...rb.variables };
    pushRunnable(lines, rb, vars);
    for (const sub of rb.sub_steps ?? []) pushRollback(lines, sub, vars);
  }

  for (const step of operation.steps ?? []) {
    if (shouldRenderStepForEnvironment(step, envName)) renderStep(step, 0);
  }

  // Operation-level rollback plan: only the explicit `rollback.steps`.
  // Per-step rollbacks (aggregated or not) are already shown under each step.
  const planSteps = filterRollbackByEnv(
    operation.rollback?.steps ?? [],
    envName,
  ).filter(hasRollbackContent);
  if (planSteps.length > 0) {
    const lines = ['# rollback'];
    for (const rb of planSteps) pushRollback(lines, rb);
    blocks.push(lines.join('\n'));
  }

  return `${blocks.join('\n\n')}\n`;
}

/** Lines of `text` without a fence that opens its first and closes its last line. */
function stripWrappingFence(text: string): string[] {
  const lines = trimBlankLines(text.split('\n'));
  const last = lines.length - 1;
  const marker = fenceMarker(lines[0] ?? '');
  return last >= 1 && marker && closesFence(lines[last], marker)
    ? lines.slice(1, last)
    : lines;
}

function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end).map((l) => l.trimEnd());
}

/**
 * Split a description into its heading (the first non-empty line outside any
 * code block) and the lines of its code blocks. Other prose is dropped: the
 * heading stays one line. `keepFences` (`options.verbatim`) keeps each
 * block's fence lines around its code.
 */
function splitDescription(
  text: string,
  keepFences: boolean,
): { heading: string; code: string[] } {
  let inFence = false;
  let heading = '';
  const code: string[] = [];
  for (const line of text.split('\n')) {
    if (fenceMarker(line)) {
      inFence = !inFence;
      if (keepFences) code.push(line);
    } else if (inFence) {
      code.push(line);
    } else if (!heading && line.trim()) {
      heading = line.trim();
    }
  }
  return { heading, code: trimBlankLines(code) };
}

/** A check value keeps every line: newlines become a literal `\n`. */
function escapeNewlines(text: string): string {
  return text.trimEnd().replace(/\r?\n/g, '\\n');
}

/** Prose (a heading, a question) on one line: lines joined by a space. */
function joinLines(text: string): string {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join(' ');
}
