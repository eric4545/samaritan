import { renderExpectParts } from '../lib/assertions';
import { normalizeConfirm } from '../lib/confirm';
import { filterRollbackByEnv, hasRollbackContent } from '../lib/rollback';
import {
  mergeStepVariant,
  substituteExpectVars,
  substituteVariables,
} from '../lib/step-resolution';
import type {
  ExpectConfig,
  Operation,
  RollbackStep,
  Step,
} from '../models/operation';

type Vars = Record<string, any>;
type Expect = ExpectConfig | ExpectConfig[] | string;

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
    (vars: Vars | undefined, substitute: boolean) =>
    (s: string): string =>
      substitute ? substituteVariables(s, envVars, vars) : s;

  /** `### expect` (one per check) and `### confirm` lines. */
  function pushChecks(
    lines: string[],
    s: Pick<Step, 'expect' | 'confirm'>,
    vars: Vars | undefined,
    substitute: boolean,
  ): void {
    if (s.expect != null) {
      const expect = substitute
        ? substituteExpectVars(s.expect, envVars, vars)
        : s.expect;
      // `retry` is how the run polls, not a check.
      for (const part of renderExpectParts(withoutRetry(expect))) {
        lines.push(`### expect ${escapeNewlines(part)}`);
      }
    }
    const confirm = normalizeConfirm(s.confirm, resolveWith(vars, true));
    if (confirm) lines.push(`### confirm ${joinLines(confirm.prompt)}`);
  }

  function renderStep(step: Step, depth: number): void {
    const s = mergeStepVariant(step, envName);
    const substitute = s.options?.substitute_vars ?? true;
    const resolveText = resolveWith(s.variables, true);
    const lines: string[] = [];

    // The heading is the description's first prose line; a code block in the
    // description is content, so its lines follow the heading raw.
    const desc = splitDescription(resolveText(s.description ?? ''));
    const heading = desc.heading || joinLines(resolveText(s.name));
    lines.push(`${depth === 0 ? '#' : '##'} ${heading}`);
    if (s.if) lines.push(`### if ${joinLines(resolveText(s.if))}`);
    lines.push(...desc.code);
    pushBody(lines, s, resolveWith(s.variables, substitute));
    if (s.type === 'approval') {
      const approvers = s.approval?.approvers ?? [];
      lines.push(
        approvers.length > 0
          ? `### approval ${approvers.join(', ')}`
          : '### approval',
      );
    }
    pushChecks(lines, s, s.variables, substitute);

    // Entries (and nested sub-steps) for other environments are dropped
    // first, so a group left empty prints no `### rollback`.
    const rollbacks = filterRollbackByEnv(s.rollback ?? [], envName).filter(
      hasRollbackContent,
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

  /** A rollback entry (already env-filtered) and its sub-steps, raw. */
  function pushRollback(
    lines: string[],
    rb: RollbackStep,
    parentVars: Vars | undefined,
  ): void {
    const vars = { ...(parentVars ?? {}), ...(rb.variables ?? {}) };
    const substitute = rb.options?.substitute_vars ?? true;
    pushBody(lines, rb, resolveWith(vars, substitute));
    pushChecks(lines, rb, vars, substitute);
    for (const sub of rb.sub_steps ?? []) pushRollback(lines, sub, vars);
  }

  for (const step of operation.steps ?? []) {
    if (appliesToEnv(step.when)) renderStep(step, 0);
  }

  // Operation-level rollback plan: only the explicit `rollback.steps`.
  // Per-step rollbacks (aggregated or not) are already shown under each step.
  const planSteps = filterRollbackByEnv(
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
  // Prose may wrap code in fences: drop matched fence pairs.
  if (s.instruction) {
    lines.push(...trimBlankLines(stripFencePairs(resolve(s.instruction))));
  }
  // A command is code: only a fence around the WHOLE command is markup. A
  // fence line inside it (heredoc body, quoted string) is content.
  if (s.command) {
    lines.push(...trimBlankLines(stripWrappingFence(resolve(s.command))));
  }
  // One runnable line, variables resolved as the run does: inlining the
  // file would turn its `# comments` into headings.
  if (s.script) lines.push(resolve(`bash ${s.script}`));
}

/** A Markdown fence marker line: ```lang, ``` or ~~~. */
const FENCE_OPEN = /^\s*(```|~~~)/;
const FENCE_CLOSE = /^\s*(```|~~~)\s*$/;

/** Lines of `text` without a fence that opens its first and closes its last line. */
function stripWrappingFence(text: string): string[] {
  const lines = trimBlankLines(text.split('\n'));
  const last = lines.length - 1;
  if (
    last >= 1 &&
    FENCE_OPEN.test(lines[0]) &&
    FENCE_CLOSE.test(lines[last]) &&
    lines[0].trim().slice(0, 3) === lines[last].trim().slice(0, 3)
  ) {
    return lines.slice(1, last);
  }
  return lines;
}

/**
 * Lines of `text` with every MATCHED fence pair removed (an opener followed
 * by a bare closer of the same kind); the code between them is kept. An
 * opener without a closer is content and stays.
 */
function stripFencePairs(text: string): string[] {
  const lines = text.split('\n');
  const drop = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (!FENCE_OPEN.test(lines[i])) continue;
    const marker = lines[i].trim().slice(0, 3);
    const close = lines.findIndex(
      (l, j) => j > i && FENCE_CLOSE.test(l) && l.trim().slice(0, 3) === marker,
    );
    if (close === -1) continue;
    drop.add(i);
    drop.add(close);
    i = close;
  }
  return lines.filter((_, i) => !drop.has(i));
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
 * heading stays one line.
 */
function splitDescription(text: string): { heading: string; code: string[] } {
  let inFence = false;
  let heading = '';
  const code: string[] = [];
  for (const line of text.split('\n')) {
    if (FENCE_OPEN.test(line)) {
      inFence = !inFence;
    } else if (inFence) {
      code.push(line);
    } else if (!heading && line.trim()) {
      heading = line.trim();
    }
  }
  return { heading, code: trimBlankLines(code) };
}

/** The expect without its `retry` polling settings, at every level. */
function withoutRetry(expect: Expect): Expect {
  if (Array.isArray(expect)) return expect.map((e) => withoutRetry(e) as any);
  if (expect && typeof expect === 'object' && 'retry' in expect) {
    const { retry: _retry, ...rest } = expect;
    return rest;
  }
  return expect;
}

/** A check value keeps every line: newlines become a literal `\n`. */
function escapeNewlines(text: string): string {
  return String(text).trimEnd().replace(/\r?\n/g, '\\n');
}

/** Prose (a heading, a question) on one line: lines joined by a space. */
function joinLines(text: string): string {
  return String(text)
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join(' ');
}
