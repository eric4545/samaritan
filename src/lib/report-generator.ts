import { homedir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from 'node:path';
import { evidenceLang } from '../manuals/generator';
import type {
  RollbackCommandRecord,
  RollbackRecord,
  StepApproval,
  StepConditionAnswer,
  StepConfirmation,
  StepEvidenceRef,
  StepRecord,
  StepVerification,
} from '../models/step-record';
import { cleanTerminalOutput, stripControlChars } from './assertions';
import { escapeTableText } from './markdown-table';
import { redactLocalPaths } from './path-redact';
import { imageDataUri, reportMarkdownToHtml } from './report-html';
import { foldEvents, readEvents, type SessionEvent } from './session-log';

/** Redacts operator-local path prefixes; identity when no bases are known. */
type Redact = (text: string) => string;

/** `session_start` fields that say which runbook a run was (label, key). */
const RUN_IDENTITY_FIELDS = [
  ['Operation', 'operation'],
  ['Environment', 'environment'],
  ['Group', 'group'],
] as const;

/** Output formats of the evidence report. PDF: print the HTML from a browser. */
export const REPORT_FORMATS = ['markdown', 'html'] as const;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

/** File extension per report format (`run --report <dir>` naming). */
export const REPORT_EXTENSIONS: Record<ReportFormat, string> = {
  markdown: '.md',
  html: '.html',
};

export interface ReportOptions {
  /**
   * `markdown` (default) links evidence files. `html` is one self-contained
   * file: the same report, with screenshot/photo evidence embedded as
   * `data:` URIs so it opens offline after being moved or attached.
   */
  format?: ReportFormat;
  /**
   * Directory the report is WRITTEN to, when that is not the run directory
   * (`run --report <dir>`, `report --output`, `report merge --output`).
   * Evidence files are linked relative to it, so the links still open.
   */
  linkFrom?: string;
}

export function generateReport(
  jsonlPath: string,
  options: ReportOptions = {},
): string {
  const events = readEvents(jsonlPath);
  return renderReport(events, foldEvents(events), dirname(jsonlPath), options);
}

/**
 * Render the Markdown report from an already-read event stream and its fold.
 * Lets callers that have just folded the events (e.g. the run loop persisting
 * `step_log`) reuse the result instead of re-reading and re-folding the file.
 */
export function renderReport(
  events: SessionEvent[],
  folded: {
    steps: StepRecord[];
    rollbacks: RollbackRecord[];
    removed?: StepRecord[];
  },
  runDir?: string,
  options: ReportOptions = {},
): string {
  const sessionStart = events.find((e) => e.type === 'session_start');
  // Each segment (the run, then every `resume`) ends with its own
  // `session_end`: the latest one is how the run ended.
  const sessionEnd = [...events]
    .reverse()
    .find((e) => e.type === 'session_end');

  const sessionId = events[0]?.session_id ?? 'unknown';
  const opFile = (sessionStart?.op as string) ?? 'unknown';

  // Strip operator-local path prefixes (home, run dir, operation dir) so a
  // shared report doesn't leak machine-specific locations.
  const redact: Redact = (text) =>
    redactLocalPaths(text, {
      home: homedir(),
      runDir,
      opDir: opFile !== 'unknown' ? dirname(opFile) : undefined,
    });
  // Evidence files are linked relative to where the report is read from.
  // A file outside that tree is only linked with `..` when the caller said
  // where the report goes; otherwise the redacted path is shown.
  const linkBase = options.linkFrom ?? runDir;
  const href: Redact = (path) => {
    if (!linkBase || !isAbsolute(path)) return markdownLinkTarget(redact(path));
    const rel = relative(resolve(linkBase), path);
    const outside = rel.startsWith('..') || isAbsolute(rel);
    return markdownLinkTarget(
      outside && !options.linkFrom ? redact(path) : rel.split(sep).join('/'),
    );
  };
  // HTML embeds image evidence; a relative path in an old log is read from
  // the run directory, where the run stored it.
  const embedImage =
    options.format === 'html'
      ? (path: string) =>
          imageDataUri(
            isAbsolute(path) || !runDir ? path : resolve(runDir, path),
          )
      : undefined;
  const status = (sessionEnd?.status as string) ?? 'unknown';
  const startTs = events[0]?.ts ? formatTs(events[0].ts) : 'unknown';

  const { steps, rollbacks } = folded;

  // Calculate duration
  const firstTs = events[0]?.ts;
  const lastTs = events[events.length - 1]?.ts;
  const duration =
    firstTs && lastTs
      ? (resumedDuration(events) ?? calcDuration(firstTs, lastTs))
      : 'unknown';

  const stepsCompleted = steps.filter((s) => s.status === 'completed').length;
  const stepsSkipped = steps.filter((s) => s.status === 'skipped').length;

  // The latest segment's count: a resume that reconciled an edited runbook
  // walks a different number of steps than the run started with.
  const latestStart = [...events]
    .reverse()
    .find(
      (e) => e.type === 'session_start' && typeof e.total_steps === 'number',
    );
  const rawTotal = (latestStart ?? sessionStart)?.total_steps;
  const hasDeclaredTotal = typeof rawTotal === 'number';
  const declaredTotal = typeof rawTotal === 'number' ? rawTotal : 0;
  const totalSteps = Math.max(declaredTotal, steps.length);

  // Identify where an aborted/cancelled run actually stopped. A step that
  // emitted step_start but never completed (or failed/skipped) is left
  // `pending` with a `started_at` — that's the in-progress step at abort time.
  // Take the highest-index such step so the report can flag the stop point.
  const isAborted = status === 'cancelled' || status === 'aborted';
  const abortedStep = isAborted
    ? [...steps].reverse().find((s) => s.status === 'pending' && s.started_at)
    : undefined;
  const abortedIndex = abortedStep?.index;
  // A run stopped by a decision (an approval rejected), not by `q`.
  // Only this segment's (after the last `session_start`): a run stopped by a
  // rejection, resumed, then aborted with `q` was aborted, not rejected.
  const lastStart = events.map((e) => e.type).lastIndexOf('session_start');
  const stopped = events
    .slice(Math.max(0, lastStart))
    .find((e) => e.type === 'run_stopped');
  const rejectedInRollback = !!stopped?.context;

  // If the operator pressed Ctrl+C AFTER all steps completed (e.g. during the
  // session-end confirmation), every step is done even though session_end says
  // "cancelled". Display "completed" so the report is not misleading —
  // "Steps completed: 31/31, Status: 🛑 cancelled" confuses readers.
  // Only promote cancelled → completed when session_start.total_steps is
  // explicitly declared (authoritative total). Without it, steps.length equals
  // only the reached steps, so stepsCompleted === steps.length for any run that
  // was cancelled at the end of what was recorded — a false positive.
  const effectiveStatus =
    isAborted &&
    hasDeclaredTotal &&
    stepsCompleted === totalSteps &&
    totalSteps > 0
      ? 'completed'
      : status;

  // Build Markdown
  const lines: string[] = [];

  // The operation path as a reader elsewhere can use it: home → ~, the
  // operation's own directory dropped. The absolute path named the operator's
  // machine in the first line of every shared report.
  lines.push(`# Evidence Report: ${reportTitlePath(opFile, redact)}`);
  lines.push(
    `Session: ${sessionId} | Date: ${startTs} | Status: ${statusIcon(effectiveStatus)} ${effectiveStatus}`,
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  // Run identity: one operation file is several runbooks (environments x
  // groups). Absent on logs written before these fields were recorded.
  for (const [label, key] of RUN_IDENTITY_FIELDS) {
    const value = sessionStart?.[key];
    if (typeof value === 'string' && value) lines.push(`- ${label}: ${value}`);
  }
  lines.push(`- Steps completed: ${stepsCompleted}/${totalSteps}`);
  if (stepsSkipped > 0) {
    const byCondition = steps.filter(
      (s) => s.status === 'skipped' && s.skipReason,
    ).length;
    lines.push(
      `- Steps skipped: ${stepsSkipped}${byCondition ? ` (${byCondition} by condition)` : ''}`,
    );
  }
  if (abortedStep && stopped) {
    lines.push(
      `- Stopped at Step ${stepNumber(abortedStep)}: ${abortedStep.name} — approval rejected${rejectedInRollback ? ' in its rollback' : ''}`,
    );
  } else if (abortedStep) {
    lines.push(
      `- Aborted at Step ${stepNumber(abortedStep)}: ${abortedStep.name}`,
    );
  }
  lines.push(`- Duration: ${duration}`);
  const overridden = steps.filter(
    (s) => s.verification?.override && !s.verification.pass,
  );
  if (overridden.length > 0) {
    lines.push(
      `- Verification overridden: ${overridden.map((s) => `Step ${stepNumber(s)}`).join(', ')}`,
    );
  }

  const attention = steps.flatMap((s) => {
    const why = stepConcerns(s);
    return why.length ? [`Step ${stepNumber(s)} (${why.join(', ')})`] : [];
  });
  if (attention.length > 0)
    lines.push(`- ⚠️ Needs a look: ${attention.join('; ')}`);

  const attested = steps.filter((s) => s.condition?.answer);
  if (attested.length > 0) {
    lines.push(
      `- Conditions attested: ${attested.map((s) => `Step ${stepNumber(s)}`).join(', ')}`,
    );
  }

  const confirmed = steps.filter((s) => s.confirmation?.by);
  if (confirmed.length > 0) {
    lines.push(
      `- Confirmed out of band: ${confirmed.map((s) => `Step ${stepNumber(s)}`).join(', ')}`,
    );
  }

  const pics = [...new Set(steps.flatMap((s) => (s.pic ? [s.pic] : [])))];
  const reviewers = [
    ...new Set(steps.flatMap((s) => (s.reviewer ? [s.reviewer] : []))),
  ];
  const operators = [
    ...new Set(steps.flatMap((s) => (s.executed_by ? [s.executed_by] : []))),
  ];
  if (pics.length) lines.push(`- PIC: ${pics.join(', ')}`);
  if (reviewers.length) lines.push(`- Reviewer: ${reviewers.join(', ')}`);
  if (operators.length) lines.push(`- Operators: ${operators.join(', ')}`);

  lines.push('');
  // Steps the operator rolled back with `[r]` (their own rollback, confirmed
  // run at least in part). Such a step is left `pending` in the log, which
  // read as "not finished" with no hint that it was undone.
  const rolledBack = new Set(
    rollbacks
      .filter(
        (rb) =>
          (!rb.context || rb.context === 'rollback') &&
          ['completed', 'partial', 'success'].includes(rb.status ?? ''),
      )
      .map((rb) => rb.step),
  );
  const marks: StepMarks = {
    abortedIndex,
    rolledBack,
    stoppedByRejection: !!stopped,
  };
  lines.push(...renderStepOverview(steps, marks));

  for (const step of steps) {
    lines.push(...renderStep(step, redact, href, marks, embedImage));
  }
  lines.push(
    ...renderRunbookChanges(events, folded.removed ?? [], (step) =>
      renderStep(step, redact, href, marks, embedImage),
    ),
  );

  // Approval Trail — aggregates every step-level approve/reject decision so
  // the change-management gate is auditable in one place.
  // Rollback entries are approved (or rejected) on the same bar as steps.
  const stepNumberOf = (index: number): string =>
    stepNumber(steps.find((s) => s.index === index) ?? { index });
  const approved = [
    ...steps.flatMap((s) =>
      s.approval
        ? [{ what: `Step ${stepNumber(s)}: ${s.name}`, approval: s.approval }]
        : [],
    ),
    ...rollbacks.flatMap((rb) =>
      rb.commands.flatMap((c) =>
        c.approval
          ? [
              {
                what: `Rollback ${c.label ?? ''} of Step ${stepNumberOf(rb.step)}: ${c.name ?? ''}`,
                approval: c.approval,
              },
            ]
          : [],
      ),
    ),
  ];
  lines.push('## Approval Trail');
  lines.push('');
  if (approved.length === 0) {
    lines.push('_(none)_');
  } else {
    for (const { what, approval } of approved) {
      const decision = approval.approved ? '✅ approved' : '❌ rejected';
      const who = `${approval.approver} at ${formatTs(approval.timestamp)}`;
      lines.push(`- **${what}** — ${decision} by ${who}`);
      if (approval.rationale)
        lines.push(`  - Rationale: ${approval.rationale}`);
    }
  }
  lines.push('');

  // Rollback section
  lines.push('## Rollback Events');
  lines.push('');

  if (rollbacks.length === 0) {
    lines.push('_(none)_');
  } else {
    for (const rb of rollbacks)
      lines.push(
        ...renderRollback(rb, redact, stepNumberOf(rb.step), href, embedImage),
      );
  }

  // Every rendered field is already cleaned where it carries terminal output;
  // this final pass guarantees the whole report is plain UTF-8 Markdown — no
  // NUL/SI/ESC left from names, notes, reasons or commands (Slack and `file`
  // treat a single NUL as binary). HTML is built from that same Markdown.
  const markdown = stripControlChars(lines.join('\n'));
  return options.format === 'html' ? reportMarkdownToHtml(markdown) : markdown;
}

/** Run-level facts about a step that its own record does not carry. */
interface StepMarks {
  abortedIndex?: number;
  rolledBack: ReadonlySet<number>;
  /** The run stopped at `abortedIndex` because an approval was rejected. */
  stoppedByRejection?: boolean;
}

const isRolledBack = (step: StepRecord, marks: StepMarks): boolean =>
  step.status === 'pending' && marks.rolledBack.has(step.index);

/** One-word outcome per step for the overview table. */
function stepOutcome(step: StepRecord, marks: StepMarks): string {
  if (isRolledBack(step, marks)) return '↩ rolled back';
  if (step.index === marks.abortedIndex && marks.stoppedByRejection)
    return step.approval?.approved === false
      ? '⛔ rejected — run stopped'
      : '⛔ run stopped (rollback approval rejected)';
  if (step.index === marks.abortedIndex) return '🛑 aborted here';
  if (step.status === 'completed') return '✅ completed';
  if (step.status === 'skipped')
    return step.skipReason ? '⏭ skipped (condition)' : '⏭ skipped';
  if (step.status === 'failed') return '❌ failed';
  return '⏳ not finished';
}

/**
 * Why a reviewer should open this step even though the run went on: it was
 * marked done against its own check. The run status says only `completed`.
 */
function stepConcerns(step: StepRecord): string[] {
  const v = step.verification;
  const failedVerify = !!v && v.checks.length > 0 && !v.pass && !v.override;
  return [
    ...(step.status === 'failed' ? ['failed'] : []),
    ...(step.status === 'completed' && failedVerify
      ? ['done with a failed verify']
      : []),
    ...(step.status === 'completed' && step.doneWithoutRun
      ? ['done without running its command']
      : []),
  ];
}

/** How the step was checked: verify result, out-of-band confirmation, approval. */
function stepCheckSummary(step: StepRecord): string {
  const parts: string[] = [];
  const v = step.verification;
  if (v && (v.checks.length > 0 || v.override)) {
    parts.push(
      v.pass ? '✅ verify' : v.override ? '⚠️ overridden' : '❌ verify',
    );
  }
  if (step.confirmation) {
    parts.push(step.confirmation.by ? '☑️ confirmed' : '❌ not confirmed');
  }
  if (step.condition) {
    parts.push(step.condition.answer ? '❓ attested' : '❓ answered no');
  }
  if (step.approval) {
    parts.push(step.approval.approved ? '✅ approved' : '❌ rejected');
  }
  return parts.join(', ') || '—';
}

/**
 * The run at a glance: one row per step, so a reader finds the skipped,
 * failed or unchecked step without scrolling through every section. Rows link
 * nowhere on purpose (heading slugs differ between Markdown renderers).
 */
function renderStepOverview(steps: StepRecord[], marks: StepMarks): string[] {
  if (steps.length === 0) return [];
  const lines = [
    '## Steps at a glance',
    '',
    '| # | Step | Outcome | Checked | Evidence | Duration |',
    '|---|---|---|---|---|---|',
  ];
  for (const step of steps) {
    const duration =
      typeof step.duration_ms === 'number'
        ? formatDurationMs(step.duration_ms)
        : '—';
    lines.push(
      `| ${stepNumber(step)} | ${escapeTableText(step.name)} | ${stepOutcome(step, marks)} | ${stepCheckSummary(step)} | ${step.evidence.length || '—'} | ${duration} |`,
    );
  }
  lines.push('');
  return lines;
}

function reportTitlePath(opFile: string, redact: Redact): string {
  if (opFile === 'unknown' || !isAbsolute(opFile)) return opFile;
  const redacted = redact(opFile);
  return redacted && redacted !== opFile ? redacted : basename(opFile);
}

const ROLLBACK_TITLES: Record<string, string> = {
  global: 'Global rollback (triggered at Step',
  nearest: 'Nearest-upstream rollback (triggered at Step',
};

/** How the report credits a `[y]` Enter (operator-triggered, guarded). */
const ENTER_SENT_NOTE = 'Enter sent from samaritan `[y]`';

const ROLLBACK_OUTCOMES: Record<string, string> = {
  executed: '✅ run by operator',
  skipped: '⏭ skipped',
  aborted: '⛔ not run (rollback aborted)',
  rejected: '❌ approval rejected — run stopped',
};

/**
 * The number a step is shown under: the manual's (`1.2.1`, recorded on
 * `step_start`), so the report reads like the run and the manual. Logs from
 * before it was recorded only have the flat position.
 */
/**
 * When `resume` reconciled the run to an edited runbook: each reconcile (who,
 * when, what it did to the recorded steps), then the recorded steps that are
 * no longer in the file, with everything recorded on them.
 */
function renderRunbookChanges(
  events: SessionEvent[],
  removed: StepRecord[],
  render: (step: StepRecord) => string[],
): string[] {
  const reconciles = events.filter((e) => e.type === 'runbook_reconciled');
  if (reconciles.length === 0 && removed.length === 0) return [];
  const lines = ['## Runbook changed during the run', ''];
  for (const e of reconciles) {
    const counts = (e.counts ?? {}) as Record<string, number>;
    const parts = (
      [
        ['kept', 'kept'],
        ['changed', 'kept with a changed command'],
        ['new', 'new'],
        ['removed', 'no longer in the runbook'],
      ] as const
    )
      .filter(([k]) => counts[k])
      .map(([k, what]) => `${counts[k]} ${what}`);
    lines.push(
      `- ${formatTs(e.ts)}: resumed on an edited runbook, recorded steps matched by name${e.actor ? ` (applied by ${e.actor})` : ''}${parts.length ? `: ${parts.join(', ')}` : ''}.`,
    );
  }
  lines.push('');
  if (removed.length > 0) {
    lines.push(
      'Recorded before the change, these steps are no longer in the runbook. Their record is kept as it was:',
      '',
    );
    for (const step of removed) {
      lines.push(
        ...render(step).map((l) =>
          l.startsWith('## Step ') ? `### Recorded step ${l.slice(8)}` : l,
        ),
      );
    }
  }
  return lines;
}

function stepNumber(step: { index: number; label?: string }): string {
  return step.label ?? String(step.index + 1);
}

/**
 * Render one rollback: what was shown/sent, what the operator confirmed per
 * entry (ran / skipped / aborted, pasted, verified), and an honest status —
 * `completed` only when every entry was confirmed run (or, for a spawn-own
 * tmux run, sent). Entries never confirmed read `not run`.
 */
function renderRollback(
  rb: RollbackRecord,
  redact: Redact,
  stepNum: string,
  href: Redact,
  embedImage?: EmbedImage,
): string[] {
  const lines: string[] = [];
  const title = ROLLBACK_TITLES[rb.context ?? ''];
  lines.push(
    title ? `### ${title} ${stepNum})` : `### Rollback for Step ${stepNum}`,
  );
  lines.push(`**Triggered by**: ${rb.triggeredBy}`);
  lines.push('');
  for (const cmd of rb.commands) {
    // Walked by the step loop (one record per entry, with a label).
    if (cmd.label !== undefined) {
      lines.push(...renderRollbackEntry(cmd, redact, href, embedImage));
      continue;
    }
    if (cmd.displayed) {
      const outcome = ROLLBACK_OUTCOMES[cmd.outcome ?? ''] ?? '⚠️ not run';
      const notes = [
        ...(cmd.pasted ? ['pasted into pane'] : []),
        ...(cmd.enterSent ? [ENTER_SENT_NOTE] : []),
        ...(cmd.verified === undefined
          ? []
          : [cmd.verified ? 'verify ✅' : 'verify ❌']),
      ];
      const label = cmd.name ? `${cmd.name} — ` : '';
      const body = cmd.instruction
        ? redact(cmd.command)
        : rollbackCommandInline(redact(cmd.command));
      lines.push(
        `- ${outcome}: ${label}${body}${notes.length ? ` (${notes.join(', ')})` : ''}`,
      );
      if (!cmd.instruction)
        lines.push(...rollbackCommandBlock(redact(cmd.command)));
      if (cmd.condition)
        lines.push(...renderCondition(cmd.condition, redact, '  '));
      if (cmd.confirmation) {
        lines.push(...renderConfirmation(cmd.confirmation, redact, '  '));
      }
      continue;
    }
    lines.push(
      ...renderCommand(
        '**Command**',
        redact(cmd.command),
        ` (session: ${cmd.session})`,
      ),
    );
    if (cmd.output)
      lines.push(...fenced(redact(cleanTerminalOutput(cmd.output)).trim()));
  }
  if (rb.status) {
    const applicable =
      typeof rb.total === 'number' ? rb.total - (rb.notApplicable ?? 0) : 0;
    const counts =
      typeof rb.total === 'number'
        ? ` — ${rb.executed ?? 0}/${applicable} step(s) confirmed run${rb.skipped ? `, ${rb.skipped} skipped` : ''}${rb.notApplicable ? `, ${rb.notApplicable} skipped by condition` : ''}`
        : '';
    lines.push('');
    lines.push(`**Status**: ${rollbackStatusLabel(rb.status)}${counts}`);
  }
  lines.push('');
  return lines;
}

/**
 * One entry of a rollback walked by the step loop: its outcome line (as
 * before), then what a step would show under it — approval, verify,
 * confirmation, notes, evidence, the output of a command samaritan sent.
 * A grouping entry (with sub-steps) is a heading line only.
 */
function renderRollbackEntry(
  cmd: RollbackCommandRecord,
  redact: Redact,
  href: Redact,
  embedImage?: EmbedImage,
): string[] {
  const title = [cmd.label, cmd.name].filter(Boolean).join(' ');
  if (cmd.section) return [`- ▸ ${title}`];
  const outcome = cmd.skipReason
    ? '⏭ skipped, condition not met'
    : cmd.outcome === 'executed' && cmd.approval?.approved
      ? '✅ approved'
      : (ROLLBACK_OUTCOMES[cmd.outcome ?? ''] ?? '⚠️ not run');
  const flags = [
    ...(cmd.sent ? ['sent from samaritan'] : []),
    ...(cmd.pasted ? ['pasted into pane'] : []),
    ...(cmd.enterSent ? [ENTER_SENT_NOTE] : []),
    ...(cmd.verified === undefined
      ? []
      : [cmd.verified ? 'verify ✅' : 'verify ❌']),
  ];
  const body = !cmd.command
    ? ''
    : cmd.instruction
      ? ` — ${redact(cmd.command)}`
      : ` — ${rollbackCommandInline(redact(cmd.command))}`;
  const lines = [
    `- ${outcome}: ${title}${body}${flags.length ? ` (${flags.join(', ')})` : ''}`,
    ...(cmd.instruction ? [] : rollbackCommandBlock(redact(cmd.command))),
  ];
  // Details nest under the entry's bullet.
  // Every line, also inside a multi-line body: a fence only nests when its
  // content is indented with it.
  const nest = (block: string[]) => {
    for (const line of block.flatMap((l) => l.split('\n')))
      lines.push(line ? `  ${line}` : '');
  };
  if (cmd.skipReason) lines.push(`  - Reason: ${redact(cmd.skipReason)}`);
  if (cmd.condition)
    lines.push(...renderCondition(cmd.condition, redact, '  '));
  if (cmd.approval) {
    const a = cmd.approval;
    lines.push(
      `  - Approval: ${a.approved ? '✅ approved' : '❌ rejected'} by ${a.approver} at ${formatTs(a.timestamp)}${a.rationale ? ` — ${a.rationale}` : ''}`,
    );
  }
  if (cmd.verification) nest(renderVerificationOf(cmd.verification, redact));
  if (cmd.confirmation) {
    lines.push(...renderConfirmation(cmd.confirmation, redact, '  '));
  }
  for (const note of cmd.notes ?? [])
    lines.push(`  - Note: ${note.replace(/\n/g, '\n    ')}`);
  for (const evidence of cmd.evidence ?? []) {
    lines.push('');
    nest(renderEvidenceBlock(evidence, redact, href, embedImage));
  }
  if (cmd.sent && cmd.output) {
    const output = redact(cleanTerminalOutput(cmd.output)).trim();
    lines.push('', ...fenced(output, '', '  '));
  }
  return lines;
}

/** A rollback entry's command on its bullet; several lines go below it. */
function rollbackCommandInline(command: string): string {
  const text = command.trimEnd();
  return text.includes('\n') ? 'command:' : inlineCode(text);
}

/** The block for a multi-line command, nested under the entry's bullet. */
function rollbackCommandBlock(command: string): string[] {
  const text = command.trimEnd();
  return text.includes('\n') ? ['', ...fenced(text, 'bash', '  '), ''] : [];
}

function rollbackStatusLabel(status: string): string {
  if (status === 'completed' || status === 'success') return `✅ ${status}`;
  if (status === 'partial') return '⚠️ partial';
  if (status === 'not_executed') return '❌ NOT executed';
  return status;
}

/** A `data:` URI for an image file, or `undefined` when it cannot be embedded. */
type EmbedImage = (path: string) => string | undefined;

function renderStep(
  step: StepRecord,
  redact: Redact,
  href: Redact,
  marks: StepMarks,
  embedImage?: EmbedImage,
): string[] {
  const lines: string[] = [];
  const stepNum = stepNumber(step);
  const rolledBackSuffix = isRolledBack(step, marks) ? ' ↩ (rolled back)' : '';
  const firstCmd = step.commands[0];
  const skippedSuffix = step.status === 'skipped' ? ' ⏭ (skipped)' : '';
  const overriddenSuffix =
    step.verification?.override && !step.verification.pass
      ? ' ⚠️ (verification overridden)'
      : '';
  // The step that was in progress when the operator aborted — flag it so the
  // report makes the stop point obvious instead of looking like a clean step.
  const abortedSuffix =
    step.index === marks.abortedIndex && !rolledBackSuffix
      ? marks.stoppedByRejection
        ? ' ⛔ (approval rejected — the run stopped here)'
        : ' 🛑 (aborted here — in progress)'
      : '';
  lines.push(
    `## Step ${stepNum}: ${step.name}${skippedSuffix}${overriddenSuffix}${rolledBackSuffix}${abortedSuffix}`,
  );
  lines.push('');

  if (step.started_at) {
    const durationSuffix =
      typeof step.duration_ms === 'number'
        ? ` | **Duration**: ${formatDurationMs(step.duration_ms)}`
        : '';
    lines.push(
      `**Time**: ${formatTs(step.started_at)}${firstCmd ? ` | **Session**: ${firstCmd.session}` : ''}${durationSuffix}`,
    );
  }

  if (step.executed_by) {
    lines.push(`**Operator**: ${step.executed_by}`);
  }

  if (step.status === 'skipped' && step.skipReason) {
    lines.push('');
    lines.push(`**Skipped**: condition not met — ${redact(step.skipReason)}`);
  }
  if (step.condition) lines.push(...renderCondition(step.condition, redact));

  for (const cmd of step.commands) {
    lines.push('');
    if (cmd.displayed) {
      lines.push(
        ...renderCommand(
          step.status === 'skipped' && !cmd.enterSent
            ? '**Command (shown, step skipped)**'
            : '**Command (run by operator)**',
          redact(cmd.command),
          cmd.enterSent ? ` — ⏎ ${ENTER_SENT_NOTE}` : '',
        ),
      );
    } else {
      lines.push(...renderCommand('**Command sent**', redact(cmd.command)));
    }
    if (cmd.output) {
      lines.push('', '**Output**', '');
      lines.push(...fenced(redact(cleanTerminalOutput(cmd.output)).trim()));
    }
  }

  if (step.verification) lines.push(...renderVerification(step, redact));

  if (step.verification?.verifiedBy) {
    lines.push('');
    lines.push(
      `**Verified by**: ${step.verification.verifiedBy} at ${formatTs(step.verification.verifiedAt ?? '')} ✅`,
    );
  }
  if (step.status === 'failed') {
    lines.push('');
    lines.push(`**Failed**: ${step.failedReason ?? 'unknown reason'} ❌`);
  }

  if (step.approval) lines.push(...renderApproval(step.approval));

  if (step.confirmation) {
    lines.push(...renderConfirmation(step.confirmation, redact));
  }

  if (step.notes.length) {
    lines.push('');
    lines.push('**Notes**');
    // A pasted multi-line note stays inside its bullet.
    for (const note of step.notes)
      lines.push(`- ${note.replace(/\n/g, '\n  ')}`);
  }

  for (const evidence of step.evidence) {
    lines.push('');
    lines.push(...renderEvidenceBlock(evidence, redact, href, embedImage));
  }

  lines.push('');
  lines.push('---');
  lines.push('');
  return lines;
}

/**
 * Render the step's FINAL verification state: the latest attempt's checklist
 * (not one ❌ line per attempt), an attempt count when it was re-verified, and
 * — when the operator accepted a failure with `o` — who overrode it, when, and
 * why. An overridden failure reads `⚠️ OVERRIDDEN`, never a bare `❌ FAIL`.
 */
function renderVerification(step: StepRecord, redact: Redact): string[] {
  return renderVerificationOf(step.verification, redact);
}

function renderVerificationOf(
  v: StepVerification | undefined,
  redact: Redact,
): string[] {
  if (!v || (v.checks.length === 0 && !v.override)) return [];
  const lines: string[] = [''];
  const state = v.pass ? '✅ PASS' : v.override ? '⚠️ OVERRIDDEN' : '❌ FAIL';
  const attempts =
    v.attempts && v.attempts > 1
      ? ` (${v.attempts} attempts, ${v.failedAttempts ?? 0} failed — last shown)`
      : '';
  lines.push(`**Verification**: ${state}${attempts}`);
  if (v.override) {
    lines.push(
      `- ⚠️ Overridden by ${v.override.by} at ${formatTs(v.override.at)} — reason: ${v.override.reason ? redact(v.override.reason) : '_(none given)_'}`,
    );
  }
  for (const check of v.checks) {
    const icon = check.pass ? '✅' : '❌';
    const type = check.type ? ` (${check.type})` : '';
    lines.push(
      ...renderCheck(icon, type, check.expected, check.actual, redact),
    );
    // A failed `lines_match` template: the pattern it compiled to, as detail.
    if (!check.pass && check.pattern)
      lines.push(`  pattern: ${inlineCode(redact(check.pattern))}`);
  }
  const output = v.output ? redact(cleanTerminalOutput(v.output)).trim() : '';
  if (output) {
    lines.push('- output:', '', ...fenced(output, '', '  '));
  }
  return lines;
}

/**
 * Render one verification check as a Markdown bullet. `expected` is always a
 * short criteria string, so it stays inline. `actual` in a sidecar verify is
 * the whole captured console output — inline backticks can't hold newlines, so
 * a multi-line (or backtick-containing) capture renders as a fenced code block
 * under the bullet instead. Both are cleaned + path-redacted like every other
 * rendered output block.
 */
function renderCheck(
  icon: string,
  type: string,
  expected: string | undefined,
  actual: string | undefined,
  redact: Redact,
): string[] {
  const inlineParts: string[] = [];
  if (expected) inlineParts.push(`expected: ${inlineCode(redact(expected))}`);

  const cleanedActual = actual
    ? redact(cleanTerminalOutput(actual)).trim()
    : '';
  const actualIsBlock =
    cleanedActual.includes('\n') || cleanedActual.includes('`');

  if (cleanedActual && !actualIsBlock) {
    inlineParts.push(`actual: \`${cleanedActual}\``);
  }

  const detail = inlineParts.length ? ` — ${inlineParts.join(', ')}` : '';
  const lines = [`- ${icon}${type}${detail}`];

  if (cleanedActual && actualIsBlock) {
    // Indent the fenced block by two spaces so it nests under the bullet.
    lines.push('  actual:', '', ...fenced(cleanedActual, '', '  '));
  }
  return lines;
}

/**
 * A `confirm:` gate: a check made outside the pane that the operator asserted.
 * Reads `✅ CONFIRMED by … at …` with the result they typed — distinct from a
 * plain completion and from `⚠️ OVERRIDDEN`. A gate only ever answered `n`
 * reads `❌ NOT CONFIRMED`.
 */
function renderConfirmation(
  confirmation: StepConfirmation,
  redact: Redact,
  indent = '',
): string[] {
  const lines = indent ? [] : [''];
  const declined = confirmation.declined
    ? ` (answered "no" ${confirmation.declined}× first)`
    : '';
  const state = confirmation.by
    ? `✅ CONFIRMED by ${confirmation.by} at ${formatTs(confirmation.at ?? '')}${declined}`
    : `❌ NOT CONFIRMED (answered "no" ${confirmation.declined ?? 0}×)`;
  lines.push(`${indent}**Confirmation (out of band)**: ${state}`);
  lines.push(`${indent}- Asked: ${redact(confirmation.prompt)}`);
  if (confirmation.result) {
    const result = redact(cleanTerminalOutput(confirmation.result)).trim();
    if (result.includes('\n') || result.includes('`')) {
      const fence = codeFence(result);
      lines.push(`${indent}- Result:`, '');
      for (const line of [fence, ...result.split('\n'), fence])
        lines.push(`${indent}  ${line}`);
    } else {
      lines.push(`${indent}- Result: ${result}`);
    }
  } else if (confirmation.by) {
    lines.push(`${indent}- Result: _(none recorded)_`);
  }
  return lines;
}

/**
 * An `ask_if:` condition: what was asked before the command was shown, the
 * answer, and who gave it when. `y` reads `✅ HOLDS`, `n`/Enter `⏭ DOES NOT HOLD`.
 */
function renderCondition(
  condition: StepConditionAnswer,
  redact: Redact,
  indent = '',
): string[] {
  const lines = indent ? [] : [''];
  const who = condition.by ? ` by ${condition.by}` : '';
  const state = condition.answer
    ? `✅ HOLDS — attested${who} at ${formatTs(condition.at)}`
    : `⏭ DOES NOT HOLD — answered${who} at ${formatTs(condition.at)}`;
  lines.push(`${indent}**Condition (asked before the command)**: ${state}`);
  lines.push(`${indent}- Asked: ${redact(condition.condition)}`);
  return lines;
}

function renderApproval(approval: StepApproval): string[] {
  const decision = approval.approved ? '✅ approved' : '❌ rejected';
  const lines = [''];
  lines.push(
    `**Approval**: ${decision} by ${approval.approver} at ${formatTs(approval.timestamp)}`,
  );
  if (approval.rationale) lines.push(`- Rationale: ${approval.rationale}`);
  return lines;
}

/**
 * A link destination Markdown accepts: one with spaces or brackets has to be
 * wrapped in `<...>`, or the image/link renders as plain text.
 */
function markdownLinkTarget(target: string): string {
  return /[\s()<>]/.test(target)
    ? `<${target.replace(/[<>]/g, encodeURIComponent)}>`
    : target;
}

const IMAGE_TYPES = new Set(['screenshot', 'photo']);

/**
 * Text for `[...]` / `![...]`: an operator's description is free text, and a
 * `]` in it ("Grafana [prod] panel]") ended the alt text early, so the image
 * rendered as prose with its whole target visible (in HTML, the base64 of
 * the screenshot). Brackets and backslashes are escaped; a line break would
 * split the link across lines, so it becomes a space.
 */
function linkText(text: string): string {
  // split, not /\s*\n\s*/: that regex rescans a long run of spaces from
  // every position in it (polynomial time on a crafted description).
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/[\\[\]]/g, '\\$&');
}

function renderEvidenceBlock(
  evidence: StepEvidenceRef,
  redact: Redact,
  href: Redact,
  embedImage?: EmbedImage,
): string[] {
  const lines: string[] = [];
  const label = evidence.description
    ? `**Evidence**: ${evidence.type} — ${evidence.description}`
    : `**Evidence**: ${evidence.type}`;
  lines.push(label);
  lines.push('');

  if (evidence.path) {
    const name = evidence.filename ?? evidence.type;
    if (!IMAGE_TYPES.has(evidence.type)) {
      lines.push(`[${linkText(name)}](${href(evidence.path)})`);
    } else if (embedImage) {
      // HTML: the image itself, so the report is one file. One that cannot be
      // read (moved, deleted, not really an image) stays a link and says so.
      const dataUri = embedImage(evidence.path);
      lines.push(
        dataUri
          ? `![${linkText(evidence.description ?? name)}](${dataUri})`
          : `[${linkText(name)}](${href(evidence.path)}) _(not embedded: file missing or not an image)_`,
      );
    } else {
      lines.push(
        `![${linkText(evidence.description ?? name)}](${href(evidence.path)})`,
      );
    }
  } else if (evidence.type === 'link' && evidence.content) {
    // A URL (chat message, CI build, dashboard): a link, not a code block.
    lines.push(`<${evidence.content.trim()}>`);
  } else if (evidence.content) {
    // Reuse evidenceLang() so captured-evidence code blocks fence
    // consistently with evidence.results rendering in the manual generator.
    // Clean terminal noise then redact local paths so auto-captured verify
    // output reads well and doesn't leak the operator's filesystem.
    const body = redact(cleanTerminalOutput(evidence.content)).trim();
    const fence = codeFence(body);
    lines.push(`${fence}${evidenceLang(evidence.type)}`);
    lines.push(body);
    lines.push(fence);
  }

  return lines;
}

/** An inline code span that a backtick in `text` cannot end early. */
function inlineCode(text: string): string {
  const runs = text.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}

/** `body` as a fenced code block that nothing inside it can end early. */
function fenced(body: string, lang = '', indent = ''): string[] {
  const fence = codeFence(body);
  return [`${fence}${lang}`, ...body.split('\n'), fence].map((l) =>
    l ? `${indent}${l}` : l,
  );
}

/**
 * A command under its label: inline when it is one line, a code block when it
 * is not. A code span cannot hold line breaks (a script read as one run-on
 * line, and in HTML as stray backticks) and ends at the first backtick.
 */
function renderCommand(label: string, command: string, note = ''): string[] {
  const text = command.trimEnd();
  if (!text.includes('\n')) return [`${label}: ${inlineCode(text)}${note}`];
  return [`${label}${note}:`, '', ...fenced(text, 'bash')];
}

/** A fence longer than any backtick run in the body, so it cannot end early. */
function codeFence(body: string): string {
  const longest = Math.max(
    0,
    ...(body.match(/`+/g) ?? []).map((run) => run.length),
  );
  return '`'.repeat(Math.max(3, longest + 1));
}

function formatTs(ts: string): string {
  try {
    const d = new Date(ts);
    return d.toUTCString().replace(' GMT', ' UTC');
  } catch {
    return ts;
  }
}

function calcDuration(start: string, end: string): string {
  try {
    return formatDurationMs(
      new Date(end).getTime() - new Date(start).getTime(),
    );
  } catch {
    return 'unknown';
  }
}

/**
 * The duration of a run that was resumed: the time it was actually open, then
 * the time from its first start to its last end. A run stopped in the evening
 * and resumed the next morning read as a 15 h change. Undefined for a run in
 * one go, and for a merged report (its sessions overlap).
 */
function resumedDuration(events: SessionEvent[]): string | undefined {
  if (new Set(events.map((e) => e.session_id)).size !== 1) return undefined;
  const starts = events.flatMap((e, k) =>
    e.type === 'session_start' ? [k] : [],
  );
  if (starts.length < 2) return undefined;
  const at = (k: number): number => new Date(events[k].ts).getTime();
  // A segment ends with its last event before the next start. The reconcile
  // `resume` writes just before its own start belongs to the resume.
  const endOf = (n: number): number => {
    let k = (starts[n + 1] ?? events.length) - 1;
    while (k > starts[n] && events[k].type === 'runbook_reconciled') k--;
    return k;
  };
  const active = starts.reduce(
    (sum, from, n) => sum + at(endOf(n)) - at(from),
    0,
  );
  const times = starts.length - 1;
  return `${formatDurationMs(active)} active (${formatDurationMs(at(events.length - 1) - at(0))} from start to end, resumed ${times === 1 ? 'once' : `${times} times`})`;
}

/** Format a millisecond span as `1h 2m 3s` / `2m 3s` / `3s`. */
function formatDurationMs(ms: number): string {
  const s = Math.floor(ms / 1000);
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  if (h > 0) return `${h}h ${m % 60}m ${s % 60}s`;
  if (m > 0) return `${m}m ${s % 60}s`;
  return `${s}s`;
}

function statusIcon(status: string): string {
  if (status === 'completed') return '✅';
  if (status === 'rolled_back') return '↩️';
  if (status === 'aborted' || status === 'cancelled') return '🛑';
  if (status === 'paused') return '⏸️';
  return '❓';
}
