import { renderExpectParts } from '../lib/assertions';
import { normalizeConfirm } from '../lib/confirm';
import { filterRollbackByEnv, hasRollbackContent } from '../lib/rollback';
import { childStepLabel } from '../lib/step-position';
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
 * one-line `# <number>. <name>` heading per step (`## 3.1. <name>` for a
 * sub-step, numbered as the `--env` manual and the run), the description's
 * first line as a `### note`, the raw command lines (no labels), and one
 * `### expect <check>` line per check. Built to be read raw or pasted into a
 * terminal; everything else (front matter, tables, emoji, PIC, evidence,
 * timeline) is left out.
 *
 * Invariant: a plain line is a command. Commands (`command`, `script`, and a
 * `bash`/`sh`/`shell`/`zsh`/`ksh` code block in an instruction or
 * description) are plain lines. Any other code block (a message to post, a
 * query to paste into a UI) is a paste target and keeps a fence, so it is
 * visibly not a command and a rendered page shows its text literally.
 * Instruction prose is a numbered item as written, or a `### note` line. A
 * fence does NOT make a mis-paste safe: a shell runs the lines inside it.
 *
 * Variables are always substituted (env + step variables), so commands paste
 * as-is, except where a step sets `options.substitute_vars: false`.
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
    // Prose, its shell blocks as commands, its other blocks fenced.
    if (s.instruction) lines.push(...renderInstruction(body(s.instruction)));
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
      for (const part of renderExpectParts(expect, 'plain', {
        includeRetry: false,
      })) {
        lines.push(`### expect ${escapeNewlines(part)}`);
      }
    }
    const confirm = normalizeConfirm(s.confirm, (t) => resolve(t, vars));
    if (confirm) lines.push(`### confirm ${joinLines(confirm.prompt)}`);
  }

  /** A step's or a rollback entry's gate, description, work and approval. */
  function pushBody(lines: string[], s: Step | RollbackStep, vars?: Vars) {
    if (s.if) lines.push(`### if ${joinLines(resolve(s.if, vars))}`);
    // The description's first prose line is a note; its code blocks follow.
    const desc = splitDescription(
      s.description ? resolve(s.description, vars) : '',
    );
    if (desc.summary) lines.push(`### note ${desc.summary}`);
    lines.push(...desc.code);
    pushRunnable(lines, s, vars);
    if (s.type === 'approval') {
      const approvers = s.approval?.approvers?.join(', ');
      lines.push(approvers ? `### approval ${approvers}` : '### approval');
    }
  }

  /**
   * `label` is the step's number in the `--env` manual and the run (`3`,
   * `3.1`): from its position among ALL its siblings, so a step `when:`
   * leaves out keeps the others' numbers.
   */
  function renderStep(step: Step, label: string): void {
    const s = mergeStepVariant(step, envName);
    const name = joinLines(resolve(s.name, s.variables));
    const level = label.includes('.') ? '##' : '#';
    const lines = [`${level} ${label}. ${name}`];
    pushBody(lines, s, s.variables);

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

    (step.sub_steps ?? []).forEach((sub, k) => {
      if (shouldRenderStepForEnvironment(sub, envName)) {
        renderStep(sub, childStepLabel(label, k));
      }
    });
  }

  /** A rollback entry (already env-filtered) and its sub-steps, raw. */
  function pushRollback(lines: string[], rb: RollbackStep, parentVars?: Vars) {
    const vars = { ...parentVars, ...rb.variables };
    pushBody(lines, rb, vars);
    for (const sub of rb.sub_steps ?? []) pushRollback(lines, sub, vars);
  }

  // steps-scope: numbers top-level steps; renderStep recurses into sub_steps
  (operation.steps ?? []).forEach((step, k) => {
    if (shouldRenderStepForEnvironment(step, envName)) {
      renderStep(step, childStepLabel('', k));
    }
  });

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

/** An opening fence: 3+ backticks or tildes, then an optional info string. */
interface FenceOpener {
  /** The marker run as written: ```` ``` ````, ```` ```` ````, `~~~`, … */
  fence: string;
  /** The info string (`bash`, `text`, …), trimmed; empty when untagged. */
  info: string;
  /** Leading whitespace before the fence, removed from its content lines. */
  indent: number;
}

function parseOpener(line: string): FenceOpener | undefined {
  const rest = line.trimStart();
  const char = rest[0];
  if (char !== '`' && char !== '~') return undefined;
  let length = 0;
  while (rest[length] === char) length++;
  if (length < 3) return undefined;
  const info = rest.slice(length).trim();
  // CommonMark: a backtick fence's info string has no backtick.
  if (char === '`' && info.includes('`')) return undefined;
  return {
    fence: rest.slice(0, length),
    info,
    indent: line.length - rest.length,
  };
}

/**
 * A closing fence for `opener` (CommonMark): only its character, at least as
 * many, indented at most 3 columns past the opener. A line indented deeper is
 * content: a fence inside a payload must not end it.
 */
function closesFence(line: string, opener: FenceOpener): boolean {
  const body = line.trimStart();
  if (line.length - body.length > opener.indent + 3) return false;
  const trimmed = body.trimEnd();
  if (trimmed.length < opener.fence.length) return false;
  for (const c of trimmed) if (c !== opener.fence[0]) return false;
  return true;
}

const COMMAND_FENCES = ['```', '~~~'] as const;

/**
 * Lines of `command` without a fence that opens its first and closes its last
 * line. A command keeps its own, older rule: the first line STARTS with
 * ```` ``` ```` or `~~~` and the last line is exactly that marker. A command
 * is code, so a fence line inside it (heredoc, quoted string) is content.
 */
function stripWrappingFence(text: string): string[] {
  const lines = trimBlankLines(text.split('\n'));
  const last = lines.length - 1;
  const first = (lines[0] ?? '').trimStart();
  const marker = COMMAND_FENCES.find((m) => first.startsWith(m));
  return last >= 1 && marker && lines[last].trim() === marker
    ? lines.slice(1, last)
    : lines;
}

/** Prose lines, or one code block whose fence was matched by a closer. */
type Segment =
  | { kind: 'prose'; lines: string[] }
  | { kind: 'code'; opener: FenceOpener; lines: string[] };

/**
 * Split prose into its text and its MATCHED code blocks. An opener with no
 * closer below it is prose, and so are the lines after it.
 */
function splitCodeBlocks(text: string): Segment[] {
  const lines = text.split('\n');
  const segments: Segment[] = [];
  let prose: string[] = [];
  // Openers already found to have no closer below them. A later opener of
  // the same character, at least as long and indented no deeper, has none
  // either (its closers are a subset), so it is prose without a search.
  const unclosed: FenceOpener[] = [];
  const knownUnclosed = (o: FenceOpener) =>
    unclosed.some(
      (u) =>
        u.fence[0] === o.fence[0] &&
        u.fence.length <= o.fence.length &&
        u.indent >= o.indent,
    );
  for (let i = 0; i < lines.length; i++) {
    const opener = parseOpener(lines[i]);
    let close = -1;
    if (opener && !knownUnclosed(opener)) {
      for (let j = i + 1; j < lines.length && close === -1; j++) {
        if (closesFence(lines[j], opener)) close = j;
      }
      if (close === -1) unclosed.push(opener);
    }
    if (!opener || close === -1) {
      prose.push(lines[i]);
      continue;
    }
    if (prose.length > 0) segments.push({ kind: 'prose', lines: prose });
    prose = [];
    const content = lines.slice(i + 1, close);
    segments.push({
      kind: 'code',
      opener,
      lines: content.map((l) => dedent(l, opener.indent)),
    });
    i = close;
  }
  if (prose.length > 0) segments.push({ kind: 'prose', lines: prose });
  return segments;
}

/** `line` without up to `count` leading whitespace characters. */
function dedent(line: string, count: number): string {
  let n = 0;
  while (n < count && (line[n] === ' ' || line[n] === '\t')) n++;
  return line.slice(n);
}

/** Info strings that mark a code block as shell commands. */
const SHELL_LANGUAGES = new Set(['bash', 'sh', 'shell', 'zsh', 'ksh']);

/**
 * A shell block is commands: its lines, plain. Any other block (untagged,
 * `text`, `markdown`, `json`, …) is a paste target: fenced at column 0, its
 * content as parsed. The fence is longer than any run of its character that
 * starts a content line: in CommonMark a fence line indented more than 3
 * columns is content, but a simpler checker that trims lines or toggles on
 * every fence-like line must not end the block early either.
 */
function renderCodeBlock(opener: FenceOpener, lines: string[]): string[] {
  const language = opener.info.split(/\s/)[0].toLowerCase();
  if (SHELL_LANGUAGES.has(language)) return trimBlankLines(lines);
  const char = opener.fence[0];
  let longest = 0;
  for (const line of lines) {
    const body = line.trimStart();
    let run = 0;
    while (body[run] === char) run++;
    longest = Math.max(longest, run);
  }
  const fence = char.repeat(Math.max(opener.fence.length, longest + 1));
  return [`${fence}${opener.info}`, ...lines, fence];
}

const NUMBERED_ITEM = /^\d+[.)]\s/;
const LIST_ITEM = /^(?:\d+[.)]|[-*+])\s/;

/**
 * Prose as marked lines: a numbered item stays as written, anything else is
 * `### note <text>`. A paragraph's wrapped lines join into one; each list
 * item starts its own line; blank lines drop.
 */
function renderProse(lines: string[]): string[] {
  const out: string[] = [];
  let entry: string[] = [];
  const flush = () => {
    if (entry.length === 0) return;
    const text = entry.join(' ');
    out.push(NUMBERED_ITEM.test(text) ? text : `### note ${text}`);
    entry = [];
  };
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || LIST_ITEM.test(line)) flush();
    if (line) entry.push(line);
  }
  flush();
  return out;
}

/**
 * An instruction is prose (the run never pastes it): its text becomes marked
 * lines, its shell blocks plain commands, its other blocks fenced.
 */
function renderInstruction(text: string): string[] {
  return splitCodeBlocks(text).flatMap((seg) =>
    seg.kind === 'code'
      ? renderCodeBlock(seg.opener, seg.lines)
      : renderProse(seg.lines),
  );
}

function trimBlankLines(lines: string[]): string[] {
  let start = 0;
  let end = lines.length;
  while (start < end && lines[start].trim() === '') start++;
  while (end > start && lines[end - 1].trim() === '') end--;
  return lines.slice(start, end).map((l) => l.trimEnd());
}

/**
 * Split a description into its summary (the first non-empty line outside any
 * code block) and its code blocks, rendered as in an instruction. Other prose
 * is dropped: the summary stays one line.
 */
function splitDescription(text: string): { summary: string; code: string[] } {
  let summary = '';
  const code: string[] = [];
  for (const seg of splitCodeBlocks(text)) {
    if (seg.kind === 'code') {
      code.push(...renderCodeBlock(seg.opener, seg.lines));
    } else if (!summary) {
      summary = seg.lines.find((l) => l.trim())?.trim() ?? '';
    }
  }
  return { summary, code };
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
