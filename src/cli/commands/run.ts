import { randomUUID } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  createInterface as createReadlineInterface,
  emitKeypressEvents,
} from 'node:readline';
import { Command, Option } from 'commander';
import { detectMimeType } from '../../evidence/collector';
import {
  ABORT_KEY_ANSWERS,
  type AbortTarget,
  abortConfirmed,
  abortDeclinedMessage,
  abortNeedsConfirm,
  abortPrompt,
} from '../../lib/abort-confirm';
import {
  cleanTerminalOutput,
  commandEchoedIn,
  commandOutputOf,
  renderExpectDescription,
  sliceFromLastCommandEcho,
  sliceFromPaneLine,
} from '../../lib/assertions';
import { getBuiltinVariables } from '../../lib/builtin-variables';
import type { CaptureBackend, PaneOwner } from '../../lib/capture-backend';
import { copyToClipboard } from '../../lib/clipboard';
import {
  type ClipboardProbe,
  copiedSince,
  probeClipboard,
  readClipboardImage,
} from '../../lib/clipboard-image';
import {
  type ConditionContext,
  conditionSkipReason,
  evaluateCondition,
  parseCondition,
} from '../../lib/condition';
import {
  checkConditionSites,
  conditionSitesForRun,
} from '../../lib/condition-check';
import {
  confirmResultPrompt,
  normalizeConfirm,
  type ResolvedConfirm,
} from '../../lib/confirm';
import {
  buildDryRunPlan,
  type DryRunPlan,
  dryRunCoverageLines,
} from '../../lib/dry-run-plan';
import { createEventLogger } from '../../lib/event-logger';
import {
  classifyEvidenceInput,
  type EvidenceInput,
  evidenceHeaderLine,
  evidencePromptLines,
  evidenceTypeMismatch,
  inferEvidenceTypeFromExtension,
  isEvidenceUrl,
  resolveDroppedPath,
  storedEvidenceName,
  wantedEvidenceTypes,
} from '../../lib/evidence-input';
import { OperationExecutor } from '../../lib/executor';
import { exitAfterFlush } from '../../lib/exit-after-flush';
import { findShellVarRefs } from '../../lib/expect-lint';
import { type FlatStep, flattenForEnv } from '../../lib/flat-steps';
import { buildEffectiveRollback } from '../../lib/global-rollback';
import { loadReplay } from '../../lib/load-replay';
import { type MockRunResult, runMockExpect } from '../../lib/mock-run';
import { MultilineBuffer } from '../../lib/multiline-input';
import { currentOperator } from '../../lib/operator';
import {
  type ArmedEnter,
  armEnter,
  checkEnterSafe,
  commandFinished,
  type PaneState,
  type PromptReference,
  paneLooksBusy,
  type RunWatch,
} from '../../lib/pane-enter-guard';
import { renderPaneRow, resolvePanePick } from '../../lib/pane-picker';
import {
  type PendingPaste,
  pastePreview,
  unrunPaste,
} from '../../lib/paste-guard';
import {
  prepareFlatOperation,
  recordedStepsOf,
} from '../../lib/prepare-operation';
import {
  generateReport,
  REPORT_EXTENSIONS,
  REPORT_FORMATS,
  type ReportFormat,
  renderReport,
} from '../../lib/report-generator';
import {
  type InterruptedStepRecap,
  insertedDetour,
  interruptedStepRecap,
  pendingReturns,
  prerequisitesGoneTo,
  type ReconcileRow,
  type ReturnFrame,
  type RunbookMismatch,
  type RunbookReconcile,
  recapLines,
  recapNote,
  reconcileRunbook,
  recordedStatusOf,
  runbookMismatches,
} from '../../lib/resume-state';
import {
  filterRollbackByEnv,
  findNearestRollbackSource,
} from '../../lib/rollback';
import { COMPLETION_CAPTURE } from '../../lib/run-replay';
import { withInheritedSessions } from '../../lib/session-inheritance';
import {
  buildStepRecords,
  createEventLogReader,
  foldEvents,
  readEvents,
} from '../../lib/session-log';
import { SessionUtils, sessionManager } from '../../lib/session-manager';
import {
  candidateRunLogPaths,
  deletePersistedSession,
  getRunEvidenceDir,
  getRunReportPath,
  getSessionEvidenceDir,
  listSavedSessions,
  resolveSessionIdPrefix,
  saveSession,
} from '../../lib/session-persistence';
import { SessionState } from '../../lib/session-state';
import {
  evidenceGateMessage,
  FINISH_BELL_MS,
  formatElapsed,
  renderRunningLine,
  runCommandHeader,
  sidecarFlowLegend,
  stepActionHints,
  unavailableKeyMessage,
} from '../../lib/step-actions';
import {
  buildStepDepGraph,
  prerequisitesToRun,
  type StepDepGraph,
  unmetNeeds,
  withNeededSubSteps,
} from '../../lib/step-deps';
import {
  describeStepPosition,
  type PositionedStep,
  renderStepPickerRows,
  resolveStepPick,
  STEP_PICK_PROMPT,
  stepRef,
} from '../../lib/step-position';
import {
  mergeStepVariables,
  substituteExpectVars,
  substituteVariables,
} from '../../lib/step-resolution';
import { isSectionHeading } from '../../lib/step-walk';
import {
  attachHintLines,
  bootstrapSessions,
  listTmuxPanes,
  listUnresolvedTmuxSessionVars,
  resolveTmuxSessionName,
  TmuxPaneCapture,
  type TmuxSession,
  validateTmuxTarget,
} from '../../lib/tmux-session';
import {
  renderAssertOutcome,
  renderCodeBlock,
  renderKeyHints,
  renderVerifyOutcome,
  StepController,
} from '../../lib/tui';
import {
  collectUnresolvedVars,
  listUnresolvedVars,
  resolveVars,
  resolveVarsSafe,
} from '../../lib/variable-resolver';
import { buildVerifiedEvidenceItem } from '../../lib/verified-evidence';
import type { EvidenceItem } from '../../models/evidence';
import type {
  EvidenceType,
  ExecutionMode,
  ExpectConfig,
  Operation,
  RollbackStep,
  Step,
} from '../../models/operation';
import {
  describeParseError,
  parseOperationForGroup,
} from '../../operations/parser';
import { OperationValidator } from './validate';

/** What an operator-driven rollback achieved (recorded on `rollback_complete`). */
type RollbackStatus = 'completed' | 'partial' | 'not_executed';

/** Which rollback a walked entry belongs to: `[r]`, nearest-upstream, `[g]`. */
type RollbackContext = 'rollback' | 'global' | 'nearest';

/**
 * Where something done on a step belongs: its events, its evidence, the `[y]`
 * armed paste, the verify-pass mark. Forward steps and rollback entries walk
 * ONE loop (`walkSteps`); only the site differs.
 */
interface StepSite {
  /** Position in the walked list: the step index, or the rollback entry's. */
  index: number;
  /**
   * Spread into every event about it: `{step}` for a forward step;
   * `{step: owner, index, context}` for a rollback entry, so `foldEvents`
   * puts it on that entry of the open rollback record.
   */
  tag: { step: number; index?: number; context?: RollbackContext };
  /** Evidence `step_id`, and the key of the verify-pass / auto-evidence marks. */
  key: string;
  /** What `[p]` / `[y]` pin an armed paste to. */
  where: string;
  context?: RollbackContext;
}

const forwardSite = (i: number): StepSite => ({
  index: i,
  tag: { step: i },
  key: String(i),
  where: `step:${i}`,
});

/** The controller's event tag for a rollback entry (none for a step). */
const rollbackTagOf = (
  site: StepSite,
): { index: number; context: RollbackContext } | undefined =>
  site.context ? { index: site.index, context: site.context } : undefined;

/**
 * One walk of the step loop: the forward run, or one rollback. A rollback's
 * entries are flattened like steps (labels, nested `when:`, `variants`) and
 * get their own executor, so every gate, key and event a step has, an entry
 * has too.
 */
interface StepTrack {
  executor: OperationExecutor;
  flat: FlatStep[];
  site: (k: number) => StepSite;
  depGraph: StepDepGraph;
  /** Save the run's progress (forward walk; a rollback is not resumable). */
  persist: () => void;
  /** Set for a rollback walk. */
  context?: RollbackContext;
  /** `resume`: the return stack the run stopped with (`pendingReturns`). */
  returns?: ReturnFrame[];
}

/** What ended a walk of the step loop. */
type WalkEnd = 'done' | 'aborted' | 'rejected';

// Single-key answers for a y/n confirmation (fire without Enter on a TTY).
const CONFIRM_KEYS: ReadonlySet<string> = new Set(['y', 'n']);
// Single-key actions on the all-steps-done completion screen.
const COMPLETION_KEYS: ReadonlySet<string> = new Set(['r', 'g']);
// Single-key actions on an approval step. `r` (rollback) and `g` (global
// rollback) are NOT here: they need Enter, so `reject` can be typed — with `r`
// firing on its first letter, a TTY could never reach reject.
const APPROVAL_ACTION_KEYS: ReadonlySet<string> = new Set(['e', 'n', 's', 'q']);

// Bracketed paste: the terminal wraps a paste in ESC[200~ / ESC[201~.
const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';
// How long an Enter waits for more keys before it submits a multi-line
// prompt (a paste into a terminal without bracketed paste is one burst).
const PASTE_BURST_MS = 40;
// What `readMultiline` resolves with for Ctrl+V on an empty prompt.
const CLIPBOARD_KEY = '\x16';

// Cap free-form pasted evidence; larger payloads should be file attachments.
const MAX_PASTED_EVIDENCE_BYTES = 10 * 1024 * 1024;

/**
 * A bare Enter this soon after the previous acted-on one is a double press,
 * not a decision about the step that just rendered (#116). Exported for tests.
 */
export const ENTER_DEBOUNCE_MS = 400;

interface RunOptions {
  env?: string;
  group?: string;
  environment?: string;
  autoApprove?: boolean;
  dryRun?: boolean;
  mock?: boolean;
  failOnSkipped?: boolean;
  minEvaluated?: string;
  /** With `mock`: judge the outputs this recorded run captured. */
  fromRun?: string;
  mode?: ExecutionMode;
  attach?: string;
  variables?: string[];
  /** `--var KEY=VALUE` (Commander names the option `var`). */
  var?: string[];
  /** `--no-prompt`: never ask for variables nothing defines. */
  prompt?: boolean;
  verbose?: boolean;
  continueOnError?: boolean;
  report?: string;
  /** Format of the `--report <dir>` copy; the run's own report.md stays Markdown. */
  reportFormat?: ReportFormat;
  fromStep?: string | number;
  requireEvidence?: boolean;
  // Focus mode: `--pic [name]` — true when the flag is given without a value
  // (defaults to $USER), a string when a name is passed, undefined when absent.
  pic?: string | boolean;
  // `--no-skip-others` sets this false: keep other operators' steps visible.
  skipOthers?: boolean;
}

interface ResumeOptions {
  verbose?: boolean;
  attach?: string;
  autoApprove?: boolean;
  fromStep?: string | number;
  requireEvidence?: boolean;
  pic?: string | boolean;
  skipOthers?: boolean;
}

/**
 * Focus mode: does `step` belong to the operator focusing on `focusPic`?
 * A step with no `pic` is SHARED (belongs to everyone); a step whose `pic`
 * matches (case-insensitive, trimmed) belongs to the focused operator; a step
 * assigned to a different PIC does NOT. Called per step to decide whether to
 * auto-skip other operators' work in the interactive run loop.
 */
export function stepBelongsToFocus(
  step: { pic?: string },
  focusPic: string,
): boolean {
  if (!step.pic) return true;
  return step.pic.trim().toLowerCase() === focusPic.trim().toLowerCase();
}

/**
 * Resolve the `--pic [name]` option into the focus identity: a passed name, or
 * $USER when the flag was given bare (`true`), or undefined when the flag is
 * absent (focus mode OFF — every step is visited as before).
 */
export function resolveFocusPic(
  pic: string | boolean | undefined,
): string | undefined {
  if (pic === undefined || pic === false) return undefined;
  if (pic === true) return currentOperator();
  return pic || undefined;
}

/** The numbered view of the flat step list the pickers and messages use. */
function toPositioned(flatSteps: FlatStep[]): PositionedStep[] {
  return flatSteps.map((f) => ({
    label: f.label,
    name: f.step.name,
    ...(f.step.id ? { id: f.step.id } : {}),
  }));
}

/**
 * `--from-step`: the manual's step number (`2.7`) or a step name, resolved to
 * the flat index. Exits with the picker's own message when it names no step.
 */
function resolveFromStep(
  value: string | number,
  flatSteps: FlatStep[],
): number {
  const steps = toPositioned(flatSteps);
  const pick = resolveStepPick(
    String(value),
    steps,
    steps.map((_, k) => k),
  );
  if ('error' in pick) {
    console.error(`❌ --from-step: ${pick.error}`);
    process.exit(1);
  }
  return pick.index;
}

/** Flat indices of the steps whose `when:` leaves them out of this run. */
function envFilteredIndices(flatSteps: FlatStep[]): number[] {
  return flatSteps.flatMap((f, i) => (f.filteredByEnv ? [i] : []));
}

/** A run's `events.jsonl` (either location), or `[]` when there is none. */
function readRunEvents(operationFile: string, sessionId: string) {
  const path = candidateRunLogPaths(operationFile, sessionId).find((p) =>
    existsSync(p),
  );
  return path ? readEvents(path) : [];
}

/** What the reconciliation table says about one step. */
function reconcileDispositionText(
  row: ReconcileRow,
  resumeAt: number,
  inserted: readonly number[],
): string {
  const recorded = row.status
    ? ` (${row.status === 'pending' ? 'started, not finished' : row.status})`
    : '';
  switch (row.disposition) {
    case 'kept':
      return `kept${recorded}`;
    case 'changed':
      return `kept${recorded}, ⚠ command changed since it was recorded`;
    case 'removed':
      return `not in the runbook now${recorded}: its record stays in the report`;
    case 'new':
      return row.now !== undefined && inserted.includes(row.now)
        ? 'new: runs first, then back'
        : row.now !== undefined && row.now < resumeAt
          ? 'new: left out of this environment'
          : 'new';
    default:
      return 'pending';
  }
}

/** The table `resume` prints before it applies a reconciliation. */
function reconcileTable(rec: RunbookReconcile): string[] {
  const cells = rec.rows.map((r) => [
    r.nowLabel ?? (r.now !== undefined ? String(r.now + 1) : '—'),
    r.recordedName
      ? `${r.recordedLabel ?? String((r.recorded ?? 0) + 1)} ${r.recordedName}`
      : '—',
    r.nowName ?? '(not in the runbook)',
    reconcileDispositionText(r, rec.resumeAt, rec.inserted),
  ]);
  const head = ['Step', 'Recorded', 'Now', 'Disposition'];
  const width = (c: number) =>
    Math.max(head[c].length, ...cells.map((row) => row[c].length));
  const line = (row: string[]) =>
    `    ${row[0].padEnd(width(0))}  ${row[1].padEnd(width(1))}  →  ${row[2].padEnd(width(2))}  ${row[3]}`.trimEnd();
  return [line(head), ...cells.map(line)];
}

/**
 * Re-key what the session JSON stores per step (evidence, approvals) from
 * the recorded step indices to the reconciled ones, so the step now at an
 * index never sees another step's evidence. Rollback keys and step `id`s are
 * not indices and stay as they are.
 */
function rekeySessionSteps(
  sessionId: string,
  map: (number | null)[],
  at: { index: number; label?: string },
): void {
  const session = sessionManager.getSession(sessionId);
  if (!session) return;
  // Where the run is now, in the edited runbook: an abort before the next
  // step ends must not resume at the old index.
  session.current_step_index = at.index;
  session.current_step_label = at.label;
  const rekey = (key: string): string => {
    if (!/^\d+$/.test(key)) return key;
    const at = map[Number(key)];
    return at === null || at === undefined ? key : String(at);
  };
  for (const e of session.evidence ?? []) e.step_id = rekey(e.step_id);
  for (const a of session.approvals ?? []) a.step_id = rekey(a.step_id);
  saveSession(session);
}

/** One line from stdin (`''` when it closes first), for a yes/no gate. */
async function askOnce(prompt: string): Promise<string> {
  const rl = createReadlineInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await new Promise<string>((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question(prompt, resolve);
    });
  } finally {
    rl.close();
  }
}

/** Why `resume` refuses a runbook edited under a run, and what to do. */
function runbookChangedMessage(
  mismatches: RunbookMismatch[],
  operationFile: string,
  environment: string,
  group: string | undefined,
  resumeStepName: string | undefined,
): string {
  const rows = mismatches.map(
    (m) =>
      `    ${(m.label ?? String(m.index + 1)).padEnd(6)} ${m.recorded}  →  ${m.now ?? '(no step here now)'}`,
  );
  return [
    'The runbook changed since this run started: steps it already recorded are no longer at the same position.',
    'Resuming would mark the wrong steps done or skip one that never ran.',
    '',
    '    Step   Recorded  →  Now',
    ...rows,
    '',
    'To continue safely, either:',
    '  • restore the file as it was when the run started (e.g. git stash), then resume, or',
    `  • start a new run at the step you need: samaritan run ${operationFile} --env ${environment}${group ? ` --group ${group}` : ''} --from-step "${resumeStepName ?? '<step>'}"`,
  ].join('\n');
}

/**
 * Step dependency graph (from `needs`) over a flat walked list: the run's
 * steps or a rollback's entries, scoped exactly as validate scopes them.
 * Forward flow: every step and sub-step, a ref resolving among its siblings
 * first, then each enclosing level up to the top-level steps
 * (a `nested` `DepScope`). A rollback list: an entry needs a sibling (same parent
 * label), so the entries of a step's rollback folded into the global
 * rollback still find each other. `needs` names a step as the author wrote
 * it (`Deploy ${APP}`), so the graph matches on the authored name, not the
 * resolved one. Needing a section is needing its sub-steps
 * (`withNeededSubSteps`).
 */
export function depGraphOf(
  flat: FlatStep[],
  scope: 'forward' | 'rollback' = 'forward',
): StepDepGraph {
  const labels = flat.map((f) => f.label);
  return withNeededSubSteps(
    buildStepDepGraph(
      flat.map((f) =>
        f.authoredName ? { ...f.step, name: f.authoredName } : f.step,
      ),
      { labels, mode: scope === 'rollback' ? 'siblings' : 'nested' },
    ),
    labels,
    (k) => !flat[k].filteredByEnv,
  );
}

class OperationRunner {
  /**
   * Mock run: replay each step's `expect` against its pre-captured
   * `evidence.results[<env>]` output (no tmux, no execution). Prints a per-step
   * PASS/FAIL/SKIP report and exits non-zero if any assertion failed — useful
   * for validating verification rules in CI.
   */
  async runMock(operationFile: string, options: RunOptions): Promise<void> {
    const targetEnv = options.env || options.environment;
    if (!targetEnv) {
      throw new Error(
        "Required option '-e, --env <environment>' not specified",
      );
    }

    const absFile = existsSync(operationFile)
      ? realpathSync(operationFile)
      : operationFile;
    const operation = await this.parseOperationFile(absFile, options.group);

    if (!operation.environments.some((e) => e.name === targetEnv)) {
      throw new Error(
        `Environment '${targetEnv}' not found in operation. Available: ${operation.environments.map((e) => e.name).join(', ')}`,
      );
    }

    // Same fail-closed check as a real run, before anything is replayed.
    this.assertConditions(
      operation,
      targetEnv,
      {
        ...(operation.common_variables ?? {}),
        ...(operation.variables?.[targetEnv] ?? {}),
      },
      absFile,
    );

    console.log(`🧪 Mock run (expect replay): ${absFile}`);
    console.log(`🎯 Target environment: ${targetEnv}\n`);

    const result = runMockExpect(operation, targetEnv, dirname(absFile));
    this.printMockReport(result);
    await this.exitForMock(result, options);
  }

  /** The exit code of a mock run: failures, then the CI gates. */
  private async exitForMock(
    result: MockRunResult,
    options: RunOptions,
  ): Promise<void> {
    if (result.failed > 0) return exitAfterFlush(1);
    if (options.minEvaluated !== undefined) {
      const min = Number(options.minEvaluated);
      if (!Number.isInteger(min) || min < 0) {
        throw new Error('--min-evaluated needs a whole number ≥ 0');
      }
      if (result.evaluated < min) {
        console.log(
          `❌ --min-evaluated ${min}: only ${result.evaluated} expect(s) evaluated`,
        );
        return exitAfterFlush(1);
      }
    }
    // A mock run that checked nothing proves nothing: with --fail-on-skipped
    // (the CI gate) a skipped step or an empty run fails.
    if (
      options.failOnSkipped &&
      (result.skipped > 0 || result.evaluated === 0)
    ) {
      console.log(
        result.evaluated === 0
          ? '❌ --fail-on-skipped: no expect was evaluated'
          : `❌ --fail-on-skipped: ${result.skipped} step(s) skipped`,
      );
      return exitAfterFlush(1);
    }
    if (result.evaluated === 0)
      console.log('⚠️  No expect was evaluated: this run proves nothing.');
  }

  /**
   * `--mock --from-run`: judge the outputs a recorded run captured against
   * the runbook's current `expect`s. Reads files only: no session is created,
   * no tmux, no command, no event.
   */
  async runReplay(
    operationFile: string | undefined,
    options: RunOptions,
  ): Promise<void> {
    const replay = await loadReplay(options.fromRun as string, {
      operationFile,
      environment: options.env || options.environment,
      group: options.group,
      vars: this.parseVariables([
        ...(options.variables ?? []),
        ...(options.var ?? []),
      ]),
    });
    console.log(`🧪 Mock run (expect replay): ${replay.operationFile}`);
    console.log(`⏪ Recorded run: ${replay.jsonlPath}`);
    console.log(`🎯 Target environment: ${replay.environment}`);
    if (replay.operation.group)
      console.log(`👥 Group: ${replay.operation.group}`);
    for (const warning of replay.warnings) console.log(`⚠️  ${warning}`);
    console.log('');

    const { result } = replay;
    this.printMockReport(result);
    if (result.removed.length > 0) {
      console.log(
        `ℹ️  Recorded, but not in the runbook now (removed or renamed): ${result.removed.join(', ')}`,
      );
    }
    if (result.rollbackVerified > 0) {
      console.log(
        `ℹ️  ${result.rollbackVerified} verified rollback entry(ies) not replayed: only the steps are.`,
      );
    }
    await this.exitForMock(result, options);
  }

  private printMockReport(result: MockRunResult): void {
    for (const step of result.results) {
      if (step.status === 'skipped') {
        console.log(`⏭️  ${step.stepName} — skipped (${step.reason})`);
        continue;
      }
      if (step.status === 'condition_false') {
        console.log(
          `➖ ${step.stepName} — not run, condition false (${step.reason})`,
        );
        continue;
      }
      const icon = step.status === 'pass' ? '✅' : '❌';
      console.log(`${icon} ${step.stepName}`);
      for (const note of step.notes ?? []) console.log(`⚠️  ${note}`);
      if (step.detailed) {
        console.log(renderVerifyOutcome(step.detailed, step.expect));
      }
      console.log('');
    }

    console.log(
      `Mock run summary: ${result.passed} passed, ${result.failed} failed, ${result.skipped} skipped${result.conditionFalse ? `, ${result.conditionFalse} not run (condition false)` : ''}`,
    );
  }

  async runOperation(
    operationFile: string,
    options: RunOptions,
  ): Promise<void> {
    const targetEnv = options.env || options.environment;
    if (!targetEnv) {
      throw new Error(
        "Required option '-e, --env <environment>' not specified",
      );
    }

    // Resolve to absolute path for persistence
    const absFile = existsSync(operationFile)
      ? realpathSync(operationFile)
      : operationFile;

    console.log(`🚀 Starting operation: ${absFile}`);
    console.log(`🎯 Target environment: ${targetEnv}`);

    const operation = await this.parseOperationFile(absFile, options.group);
    if (operation.group) console.log(`👥 Group: ${operation.group}`);

    const environment = operation.environments.find(
      (env) => env.name === targetEnv,
    );
    if (!environment) {
      throw new Error(
        `Environment '${targetEnv}' not found in operation. Available: ${operation.environments.map((e) => e.name).join(', ')}`,
      );
    }

    // `--var` arrives as `options.var`; reading only `variables` dropped
    // every `--var` a run was given.
    const additionalVars = this.parseVariables([
      ...(options.variables ?? []),
      ...(options.var ?? []),
    ]);

    // Merge common + env-specific + CLI overrides into resolved variable set
    const resolvedVars: Record<string, any> = {
      ...(operation.common_variables ?? {}),
      ...operation.variables[targetEnv],
      ...additionalVars,
    };

    const executionMode: ExecutionMode =
      options.mode ?? (options.autoApprove ? 'automatic' : 'sidecar');

    // Before the condition check: an answer can define a variable an `if:`
    // reads.
    await this.promptForMissingVariables(
      operation,
      targetEnv,
      resolvedVars,
      executionMode,
      options,
    );

    // A dry run reports condition errors with the other validate findings.
    if (!options.dryRun) {
      this.assertConditions(operation, targetEnv, resolvedVars, absFile);
    }
    // Fail fast — before a session record exists — when the tmux session name
    // can't be resolved: a half-resolved name could adopt the wrong session.
    const autoMode = executionMode === 'automatic' || !!options.autoApprove;
    if (!autoMode && !options.dryRun) {
      assertTmuxSessionResolvable(
        operation,
        resolvedVars,
        sidecarAttachTarget(executionMode, options.attach),
      );
    }

    // In focus mode the person running IS the focused PIC — attribute the
    // session (and thus the merged report's `executed_by`) to them; otherwise
    // fall back to the login. `--no-skip-others` keeps focus for attribution.
    const focusPic = resolveFocusPic(options.pic);
    const operator = focusPic || currentOperator();

    // Create session first so its ID can serve as the JSONL log identifier
    const session = sessionManager.createSession(
      operation.id,
      targetEnv,
      operator,
      executionMode,
      resolvedVars,
      absFile,
      operation.group,
    );
    // What this run set over the file (`--var`, answers to the start prompt):
    // `session_start` records it, so the log alone can be replayed later.
    const fileVars: Record<string, any> = {
      ...(operation.common_variables ?? {}),
      ...operation.variables[targetEnv],
    };
    session.var_overrides = Object.fromEntries(
      Object.entries(resolvedVars).filter(
        ([name, value]) => name in additionalVars || fileVars[name] !== value,
      ),
    );
    saveSession(session);

    const context = {
      operationId: operation.id,
      environment: targetEnv,
      variables: resolvedVars,
      operator,
      sessionId: session.id,
      dryRun: options.dryRun || false,
      autoMode,
    };

    const { flatSteps, execOperation } = prepareFlatOperation(
      operation,
      targetEnv,
      resolvedVars,
    );

    this.displayOperationSummary(
      execOperation,
      environment,
      context,
      executionMode,
      envFilteredIndices(flatSteps).length,
    );

    if (focusPic) {
      console.log(
        `🎯 Focus: ${focusPic}${options.skipOthers === false ? ' (showing all steps)' : ' (other operators’ steps auto-skipped)'}`,
      );
    }

    if (
      environment.approval_required &&
      !options.autoApprove &&
      !options.dryRun
    ) {
      console.log('⚠️  This environment requires approval.');
      console.log(
        '💡 Use --auto-approve to skip approval prompts or ensure approvals are pre-authorized.',
      );
    }

    console.log(
      options.dryRun
        ? `📋 Session: ${session.id} (dry run: not saved, cannot be resumed)\n`
        : `📋 Session: ${session.id}\n`,
    );

    const executor = new OperationExecutor(execOperation, context);
    // Steps for another environment are not part of this run's counts.
    executor.excludeSteps(envFilteredIndices(flatSteps));
    sessionManager.associateExecutor(session.id, executor);

    this.setupEventHandlers(executor, options);

    let dryRunPlan: DryRunPlan | undefined;
    try {
      const isInteractiveMode = !context.autoMode && !options.dryRun;

      if (isInteractiveMode) {
        const { tmuxSession, captureBackend } = await this.setupCapture({
          mode: executionMode,
          attach: options.attach,
          operation,
          vars: resolvedVars,
          sessionId: context.sessionId,
          env: targetEnv,
        });

        console.log('▶️  Starting interactive operation execution...\n');
        executor.startInteractive();
        if (options.fromStep !== undefined) {
          // The manual's step number (2.7) or a step name, never the flat
          // position. Mark the steps before it as skipped and start the loop
          // there. Persist the jumped index immediately so an abort/crash
          // before completing the target step still resumes there (the
          // loop's persistProgress only runs after a step is acted on).
          const fromIndex = resolveFromStep(options.fromStep, flatSteps);
          executor.jumpToStep(fromIndex);
          sessionManager.updateSessionFromExecutor(
            session.id,
            executor.getState(),
          );
          console.log(
            `⏭  Starting at ${stepRef(toPositioned(flatSteps), fromIndex)} — earlier steps recorded as skipped.\n`,
          );
        }
        const logPath = await this.runInteractiveStepLoop(
          executor,
          operation,
          absFile,
          resolvedVars,
          executionMode,
          tmuxSession,
          captureBackend,
          flatSteps,
          options.requireEvidence !== false,
          focusPic,
          options.skipOthers !== false,
          targetEnv,
        );
        executor.finalizeOperation();

        if (options.report && logPath) {
          mkdirSync(options.report, { recursive: true });
          const format = options.reportFormat ?? 'markdown';
          const reportFile = join(
            options.report,
            `samaritan-${session.id}-report${REPORT_EXTENSIONS[format]}`,
          );
          // The canonical report.md is beside the operation; --report places
          // an extra copy. Rendered for ITS directory, so links to evidence
          // files (stored in the run directory) still open from there; HTML
          // embeds the images instead.
          writeFileSync(
            reportFile,
            generateReport(logPath, {
              linkFrom: resolve(options.report),
              format,
            }),
            'utf-8',
          );
          console.log(`📄 Report: ${reportFile}`);
        }

        // Tear down in the right order: capture backend first (never kills
        // operator's pane), then the spawn-own tmux session.
        if (captureBackend && captureBackend !== tmuxSession) {
          captureBackend.teardown();
        }
        tmuxSession?.teardown();
      } else if (options.dryRun) {
        // Dry run: say what each step would do, with the run's variables.
        // Nothing is run or sent to a pane.
        dryRunPlan = buildDryRunPlan(flatSteps, resolvedVars);
        console.log('▶️  Dry run: no command is run or sent to a pane.\n');
        console.log(`📝 Plan for '${targetEnv}':`);
        for (const line of dryRunPlan.lines) console.log(line);
        await executor.execute();
      } else {
        console.log('▶️  Starting operation execution...\n');
        console.log(
          '⚠️  Note: command execution is not yet implemented in v1.0.',
        );
        console.log(
          '   Steps will be marked complete without running commands.\n',
        );
        await executor.execute();
      }

      const finalState = executor.getState();

      if (finalState.status === 'completed') {
        if (options.dryRun) {
          console.log('\n✅ Dry-run preview complete — all steps traversed.');
          console.log(
            `   Steps: ${finalState.totalSteps}  Skipped: ${finalState.skippedSteps}`,
          );
          await this.reportDryRunChecks(
            absFile,
            targetEnv,
            options.group,
            dryRunPlan,
          );
        } else {
          // Kept although an interactive run also prints the 🎉 line from
          // the operation_completed event: a non-interactive (--auto-approve)
          // run prints only this one, and scripts grep for it.
          console.log('\n✅ Operation completed successfully!');
        }
      } else if (finalState.status === 'paused') {
        const waitingStep = finalState.steps.find(
          (s) => s.status === 'waiting',
        );
        const stepName = waitingStep?.step.name ?? 'unknown';
        console.log('\n⏸️  Operation paused — manual interaction required.');
        console.log(
          `   ${finalState.waitingSteps} step(s) waiting. Paused at: "${stepName}"`,
        );
        console.log(
          `\n💡 Resume this session:\n   samaritan resume ${session.id}`,
        );
      } else if (finalState.status === 'cancelled') {
        // An operator abort stops the run but should never strand the
        // session — persist it as paused so it stays resumable.
        sessionManager.pauseSession(session.id);
        console.log('\n⏸️  Run aborted — progress saved.');
        console.log(
          `\n💡 Resume this session:\n   samaritan resume ${session.id}`,
        );
        console.log('   List saved sessions:   samaritan sessions');
      }

      const summary = sessionManager.getSessionSummary(session.id);
      if (summary) {
        console.log(`\n📊 Execution Summary:`);
        console.log(
          `   Duration: ${SessionUtils.formatSessionDuration(session)}`,
        );
        console.log(`   Evidence collected: ${summary.evidenceCount} items`);
        console.log(`   Retries: ${summary.retryCount}`);
        console.log(`   Approvals: ${summary.approvalCount}`);
      }
    } catch (error: any) {
      console.error(`\n❌ Operation failed: ${error.message}`);

      const currentSession = sessionManager.getSession(session.id);
      if (currentSession && !options.dryRun) {
        console.log(`\n🔄 Resume from where you left off:`);
        console.log(`   samaritan resume ${session.id}`);
      }

      throw error;
    } finally {
      // A dry run ran nothing: keep it out of `sessions` (it was listed as a
      // completed run) and out of `resume`.
      if (options.dryRun) deletePersistedSession(session.id);
    }
  }

  async resumeSession(
    sessionIdOrPrefix: string,
    options: ResumeOptions,
  ): Promise<void> {
    // `resume 3f2a9c1e`: a unique leading part of the id, like a short hash.
    const byPrefix = sessionManager.getSession(sessionIdOrPrefix)
      ? undefined
      : resolveSessionIdPrefix(
          sessionIdOrPrefix,
          listSavedSessions().map((s) => s.id),
        );
    if (byPrefix && 'error' in byPrefix) throw new Error(byPrefix.error);
    const sessionId =
      byPrefix && 'id' in byPrefix ? byPrefix.id : sessionIdOrPrefix;
    console.log(`🔄 Resuming session: ${sessionId}`);

    // getSession now checks in-memory then file-based persistence
    const session = sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error(
        `Session not found: ${sessionId}\n` +
          '  No persisted session found for this ID.\n' +
          '  List saved sessions with: samaritan sessions\n' +
          '  Start a new run with: samaritan run <operation.yaml> -e <environment>',
      );
    }

    if (session.status === 'completed') {
      console.log('✅ Session already completed');
      return;
    }

    if (session.status === 'cancelled') {
      throw new Error('Cannot resume cancelled session');
    }

    if (!session.operation_file) {
      throw new Error(
        'Cannot resume: session has no operation_file recorded.\n' +
          '  This session was started with an older version of samaritan.',
      );
    }

    console.log(`📋 Session details:`);
    console.log(`   Operation: ${session.operation_id}`);
    console.log(`   File: ${session.operation_file}`);
    console.log(`   Environment: ${session.environment}`);
    if (session.group) console.log(`   Group: ${session.group}`);
    console.log(`   Progress: ${session.completion_percentage || 0}%`);
    console.log(
      `   Status: ${SessionUtils.getSessionStatusEmoji(session.status)} ${session.status}`,
    );

    // Focus is NOT persisted on the session — re-supply `--pic` on resume.
    const resumeFocusPic = resolveFocusPic(options.pic);
    if (resumeFocusPic) {
      console.log(
        `🎯 Focus: ${resumeFocusPic}${options.skipOthers === false ? ' (showing all steps)' : ' (other operators’ steps auto-skipped)'}`,
      );
    }

    // Same group as the original run: the step list (and so every recorded
    // step index) depends on it.
    const operation = await this.parseOperationFile(
      session.operation_file,
      session.group,
    );
    const resumeMode: ExecutionMode =
      (session.mode as ExecutionMode | undefined) ?? 'sidecar';
    assertTmuxSessionResolvable(
      operation,
      session.variables || {},
      sidecarAttachTarget(resumeMode, options.attach, session.attach_target),
    );

    const context = {
      operationId: session.operation_id,
      environment: session.environment,
      variables: session.variables || {},
      operator: session.operator || currentOperator(),
      sessionId: session.id,
      dryRun: false,
      autoMode: session.mode === 'automatic',
    };

    this.assertConditions(
      operation,
      session.environment,
      context.variables,
      session.operation_file,
    );
    const { flatSteps, execOperation } = this.prepareFlatOperation(
      operation,
      session.environment,
      context.variables,
    );

    // The run so far, from its event log. Its step indices only mean
    // something against the step list it was recorded for: refuse to resume
    // when the runbook was edited so that a recorded step, or the step to
    // resume at, now sits at another position (a real run skipped a step
    // that never ran). Checked before anything is attached or spawned.
    let priorEvents = readRunEvents(session.operation_file, session.id);
    let startIndex =
      options.fromStep !== undefined
        ? resolveFromStep(options.fromStep, flatSteps)
        : session.current_step_index;
    const mismatches = runbookMismatches(
      priorEvents,
      recordedStepsOf(flatSteps),
      startIndex,
    );
    // Steps inserted before the resume point: run first, then back.
    let insertedFirst: ReturnFrame[] = [];
    let insertedSkipped = new Set<number>();
    if (mismatches.length > 0) {
      const refusal = () =>
        new Error(
          runbookChangedMessage(
            mismatches,
            session.operation_file as string,
            session.environment,
            session.group,
            mismatches.find((m) => m.index === startIndex)?.recorded ??
              flatSteps[startIndex]?.step.name,
          ),
        );
      // Re-address the run to the edited file by step name, with one
      // confirmation. The log on disk is never rewritten: a
      // `runbook_reconciled` event records the mapping, and every reader
      // applies it (`applyRunbookReconciles`).
      const rec = reconcileRunbook(
        priorEvents,
        recordedStepsOf(flatSteps),
        session.current_step_index,
        new Set(envFilteredIndices(flatSteps)),
      );
      if (!rec) throw refusal();
      const resumeAt =
        options.fromStep !== undefined ? startIndex : rec.resumeAt;
      const inserted = options.fromStep !== undefined ? [] : rec.inserted;
      const changed = rec.rows.filter((r) => r.disposition === 'changed');
      console.log(
        '\n⚠️  The runbook changed since this run started. Recorded steps matched by name:\n',
      );
      for (const line of reconcileTable({ ...rec, resumeAt, inserted }))
        console.log(line);
      console.log('');
      if (changed.length > 0)
        console.log(
          `⚠️  ${changed.length} recorded step(s) kept their name but have a different command now. What the run recorded for them was for the old command; applying keeps them done.`,
        );
      const at = flatSteps[resumeAt];
      const where = at ? `${at.label} ${at.step.name}` : 'the end';
      const answer = await askOnce(
        inserted.length > 0
          ? `Apply, run the ${inserted.length} new step(s) first, then resume at ${where}? [y/N] `
          : `Apply and resume at ${where}? [y/N] `,
      );
      if (!/^y(es)?$/i.test(answer.trim())) throw refusal();

      const counts: Record<string, number> = {};
      for (const r of rec.rows)
        counts[r.disposition] = (counts[r.disposition] ?? 0) + 1;
      insertedFirst = insertedDetour(inserted, resumeAt);
      startIndex = inserted[0] ?? resumeAt;
      createEventLogger(session.id, session.operation_file).emit({
        type: 'runbook_reconciled',
        actor: context.operator,
        map: rec.map,
        steps: recordedStepsOf(flatSteps),
        counts,
        resume_at: resumeAt,
        ...(inserted.length > 0 ? { inserted } : {}),
        ...(changed.length > 0
          ? { changed: changed.map((r) => r.now as number) }
          : {}),
        // The new steps still to run first: a run aborted before they are
        // done resumes on them and still comes back (`pendingReturns`).
        ...(insertedFirst.length > 0
          ? {
              return_stack: [
                ...pendingReturns(priorEvents, session.current_step_index).map(
                  (f) => ({
                    ...f,
                    to: rec.map[f.to] ?? -1,
                    revisiting: rec.map[f.revisiting] ?? -1,
                  }),
                ),
                ...insertedFirst,
              ].filter((f) => f.to >= 0 && f.revisiting >= 0),
            }
          : {}),
      });
      rekeySessionSteps(session.id, rec.map, {
        index: startIndex,
        label: flatSteps[startIndex]?.label,
      });
      priorEvents = readRunEvents(session.operation_file, session.id);
      // `--from-step` past a new step: it never ran, so it is not done.
      if (options.fromStep !== undefined)
        insertedSkipped = new Set(
          rec.rows
            .filter((r) => r.disposition === 'new' && r.now !== undefined)
            .map((r) => r.now as number)
            .filter((n) => n < startIndex),
        );
      console.log(
        `✅ Applied. The run continues with its recorded progress and evidence.`,
      );
    }

    const executor = new OperationExecutor(execOperation, context);
    executor.excludeSteps(envFilteredIndices(flatSteps));
    sessionManager.associateExecutor(session.id, executor);

    this.setupEventHandlers(executor, { verbose: options.verbose });

    // Same capture setup as `run`. A sidecar run attached to the operator's
    // pane (`--attach` / `[t]`, saved on the session) re-attaches it and never
    // comes back on spawned `sessions:` windows; otherwise `sessions:`
    // re-adopts the run's tmux session (left alive by a Ctrl+C) or brings up a
    // fresh one under the same resolved name.
    const { tmuxSession, captureBackend } = await this.setupCapture({
      mode: resumeMode,
      attach: options.attach,
      savedAttach: session.attach_target,
      operation,
      vars: context.variables,
      sessionId: session.id,
      env: session.environment,
    });

    console.log(
      `\n▶️  Resuming at ${stepRef(toPositioned(flatSteps), startIndex)}\n`,
    );
    // Each earlier step keeps the status the run recorded (a skipped step
    // stays skipped, so `needs` still gates on it); env-filtered steps are
    // excluded from the counts, as in an uninterrupted run.
    const recap = interruptedStepRecap(priorEvents, startIndex);
    // Stopped while a prerequisite (or a [b] re-run) ran out of order: pick
    // it up again and still come back to the step that was waiting for it.
    // `--from-step` is an explicit restart point: nothing to come back to.
    const returns =
      options.fromStep === undefined
        ? pendingReturns(priorEvents, startIndex)
        : [];
    const recorded = recordedStatusOf(priorEvents);
    executor.resumeFromIndex(
      startIndex,
      (i) => (insertedSkipped.has(i) ? 'skipped' : recorded(i)),
      {
        recordedUpTo: Math.max(startIndex, ...returns.map((f) => f.to)),
        pending: returns.map((f) => f.revisiting),
      },
    );
    const waitingFor = returns.at(-1);
    if (waitingFor && waitingFor.revisiting === startIndex)
      console.log(
        `   Then back to ${stepRef(toPositioned(flatSteps), waitingFor.to)}${waitingFor.needs ? ' (it needs this step)' : ''}.\n`,
      );

    await this.runInteractiveStepLoop(
      executor,
      operation,
      session.operation_file,
      context.variables,
      resumeMode,
      tmuxSession,
      captureBackend,
      flatSteps,
      options.requireEvidence !== false,
      resumeFocusPic,
      options.skipOthers !== false,
      session.environment,
      recap || returns.length > 0 ? { recap, returns } : undefined,
    );
    executor.finalizeOperation();
    // Capture backend first (never kills the operator's pane), then spawn-own.
    if (captureBackend && captureBackend !== tmuxSession) {
      captureBackend.teardown();
    }
    tmuxSession?.teardown();

    if (executor.getState().status === 'cancelled') {
      sessionManager.pauseSession(session.id);
      console.log('\n⏸️  Run aborted — progress saved.');
      console.log(
        `\n💡 Resume this session:\n   samaritan resume ${session.id}`,
      );
    } else {
      console.log('\n✅ Session resumed and completed!');
    }
  }

  /**
   * Choose the run's capture backend (shared by `run` and `resume`):
   * - sidecar + `--attach <pane>` → pipe the operator's own pane;
   * - `sessions:` → bootstrap one window per session inside the tmux session
   *   named by `run.tmux_session` (reusing it when it already exists);
   * - neither → prompt-only (`[t]` can attach a pane mid-run).
   * Never throws: a tmux failure falls back to prompt-only mode.
   */
  private async setupCapture(opts: {
    mode: ExecutionMode;
    attach?: string;
    /** `resume`: the pane the run was attached to (`session.attach_target`). */
    savedAttach?: string;
    operation: Operation;
    vars: Record<string, any>;
    sessionId: string;
    env: string;
  }): Promise<{
    tmuxSession?: TmuxSession;
    captureBackend?: CaptureBackend;
  }> {
    const { mode, attach, operation } = opts;

    if (attach && mode !== 'sidecar') {
      console.warn(
        `⚠️  --attach only applies to sidecar mode (this run is ${mode}); ignoring it.\n`,
      );
    }

    // An attached pane (`--attach`, or the one saved on a resumed session)
    // wins: `sessions:` are then never spawned, even if the pane is gone.
    const target = sidecarAttachTarget(mode, attach, opts.savedAttach);
    if (target) {
      const capture = attachSidecarPane(
        opts.sessionId,
        target,
        attach ? 'Attached' : 'Re-attached',
        operation.sessions,
      );
      if (!capture) {
        console.warn(
          attach
            ? `⚠️  --attach target "${target}" is not a valid tmux pane; continuing without capture.\n`
            : `⚠️  Saved tmux pane "${target}" no longer exists — press [t] to attach a pane for [v] verify.\n`,
        );
      }
      return { captureBackend: capture };
    }

    if (operation.sessions && Object.keys(operation.sessions).length > 0) {
      console.log('🖥️  Bootstrapping tmux sessions...');
      try {
        const tmuxName = resolveTmuxSessionName(
          operation.run?.tmux_session,
          opts.vars,
          {
            sessionId: opts.sessionId,
            env: opts.env,
            operationId: operation.id,
          },
        );
        const boot = await bootstrapSessions(
          opts.sessionId,
          operation.sessions,
          { tmuxName },
        );
        if (boot.reused) {
          console.log(`   ♻️  Reusing existing tmux session: ${tmuxName}`);
          if (boot.adopted.length > 0)
            console.log(`   Adopted windows: ${boot.adopted.join(', ')}`);
          if (boot.created.length > 0)
            console.log(`   Added windows: ${boot.created.join(', ')}`);
          if (!boot.tmux.isOwned())
            console.log('   (not killed when the run ends — it is yours)');
        }
        console.log(
          `   Sessions: ${Object.keys(operation.sessions).join(', ')}`,
        );
        if (operation.run?.default_session) {
          console.log(
            `   Default session (steps without session:): ${operation.run.default_session}`,
          );
        }
        if (mode === 'sidecar') {
          for (const line of attachHintLines(tmuxName, !!process.env.TMUX))
            console.log(`   ${line}`);
        }
        for (const name of boot.waitingForLogin) {
          const env = Object.keys(operation.sessions[name]?.env ?? {});
          console.warn(
            `   🔑 Session ${name} is waiting for you to log in (password or host key): answer it in its window (tmux attach -t ${tmuxName}).${env.length > 0 ? ` Its env was not set there, set it after the login: ${env.join(', ')}` : ''}`,
          );
        }
        console.log('');
        return { tmuxSession: boot.tmux, captureBackend: boot.tmux };
      } catch (err: any) {
        console.warn(
          `⚠️  tmux bootstrap failed (${err.message}); falling back to prompt-only mode.\n`,
        );
        return {};
      }
    }

    if (mode === 'sidecar' && process.env.TMUX) {
      console.log(
        '💡 Tip: press [t] during a step to attach a tmux pane for [v] verify.\n',
      );
    }
    return {};
  }

  /**
   * After a dry run: the checks `validate --env` runs (lint rules included),
   * then a statement of what the dry run did and did not check. An error
   * sets exit code 1; warnings do not (as in `validate`).
   */
  private async reportDryRunChecks(
    absFile: string,
    targetEnv: string,
    group: string | undefined,
    plan: DryRunPlan | undefined,
  ): Promise<void> {
    const check = await new OperationValidator().validateFile(absFile, {
      env: targetEnv,
      group,
      quiet: true,
    });
    if (check.errors.length > 0) {
      console.log('\n❌ Errors:');
      for (const error of check.errors) console.log(`   ${error}`);
    }
    if (check.warnings.length > 0) {
      console.log('\n⚠️  Warnings:');
      for (const warning of check.warnings) console.log(`   ${warning}`);
    }
    console.log('');
    for (const line of dryRunCoverageLines({
      environment: targetEnv,
      steps: plan?.steps ?? 0,
      errors: check.errors.length,
      warnings: check.warnings.length,
      unresolved: plan?.unresolved.length ?? 0,
    })) {
      console.log(line);
    }
    if (check.errors.length > 0) process.exitCode = 1;
  }

  /**
   * Run-time-only variables (a report date, a ticket) that neither the
   * operation nor `--var` defines: ask for each once, before the run starts,
   * when a person is at the terminal. Only on a TTY and only for an
   * interactive run, so an unattended run that forgot a `--var` keeps the
   * warn-and-continue behaviour instead of waiting on a question nobody can
   * answer; `--no-prompt` turns it off. Answers go into `vars`, so the
   * session, `session_start`, the steps and the report all use them. An
   * empty answer leaves the variable undefined.
   */
  private async promptForMissingVariables(
    operation: Operation,
    targetEnv: string,
    vars: Record<string, any>,
    mode: ExecutionMode,
    options: RunOptions,
  ): Promise<void> {
    const interactive =
      mode !== 'automatic' && !options.autoApprove && !options.dryRun;
    if (!interactive || !process.stdin.isTTY || options.prompt === false)
      return;
    const { flatSteps } = this.prepareFlatOperation(operation, targetEnv, vars);
    const missing = collectUnresolvedVars(
      {
        steps: flatSteps.filter((f) => !f.filteredByEnv).map((f) => f.step),
        rollback: operation.rollback,
      },
      { ...getBuiltinVariables({ startTime: new Date() }), ...vars },
      { recurse: false },
    );
    // The tmux session name too, when this run will spawn `sessions:`.
    if (
      Object.keys(operation.sessions ?? {}).length > 0 &&
      !sidecarAttachTarget(mode, options.attach)
    ) {
      for (const name of listUnresolvedTmuxSessionVars(
        operation.run?.tmux_session,
        vars,
      ))
        if (!missing.includes(name)) missing.push(name);
    }
    if (missing.length === 0) return;
    console.log(
      '📝 This run uses variable(s) that nothing defines (variables:, --var). Enter a value, or leave it empty to keep it unresolved:',
    );
    const rl = createReadlineInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      for (const name of missing) {
        const answer = await new Promise<string>((resolve) =>
          rl.question(`   ${name} = `, resolve),
        );
        if (answer.trim() !== '') vars[name] = answer.trim();
      }
    } finally {
      rl.close();
    }
    console.log('');
  }

  /**
   * Fail closed before anything starts: every `if:` must parse, name steps
   * that exist and run earlier, and read only variables this run defines
   * (`--var` included). A condition that passed here cannot fail on an
   * unknown name half way through the run.
   */
  private assertConditions(
    operation: Operation,
    targetEnv: string,
    vars: Record<string, any>,
    file: string,
  ): void {
    const { flatSteps } = this.prepareFlatOperation(operation, targetEnv, vars);
    const errors = checkConditionSites(
      conditionSitesForRun(operation, flatSteps, targetEnv, vars),
      { undefinedVar: 'error', file },
    ).filter((issue) => issue.severity === 'error');
    if (errors.length > 0) {
      throw new Error(
        `The run cannot start: ${errors.length} step condition(s) cannot be evaluated\n${errors.map((e) => `  ${e.message}`).join('\n')}`,
      );
    }
  }

  private prepareFlatOperation(
    operation: Operation,
    targetEnv: string,
    vars: Record<string, any>,
  ): {
    flatSteps: FlatStep[];
    execOperation: Operation;
  } {
    return prepareFlatOperation(operation, targetEnv, vars);
  }

  private async runInteractiveStepLoop(
    executor: OperationExecutor,
    operation: Operation,
    operationFile: string,
    vars: Record<string, any>,
    mode: ExecutionMode,
    tmuxSession: TmuxSession | undefined,
    captureBackend: CaptureBackend | undefined,
    flatSteps: FlatStep[],
    requireEvidence: boolean,
    focusPic: string | undefined,
    skipOthers: boolean,
    targetEnv: string,
    /** `resume` only: the step the run stopped on, and what was done on it. */
    resumed?: { recap?: InterruptedStepRecap; returns?: ReturnFrame[] },
  ): Promise<string> {
    const rl = createReadlineInterface({
      input: process.stdin,
      output: process.stdout,
    });
    // readline (terminal mode) echoes and edits the line itself, which needs
    // raw mode. The single-key readers leave the terminal cooked, where the
    // kernel echoed the answer too: every typed answer showed up twice.
    // When the last Enter was acted on (a bare ↵ at a bar, or the Enter that
    // submitted a typed answer), for the double-Enter debounce: a second
    // Enter within ENTER_DEBOUNCE_MS must not act on whatever rendered next.
    let lastBareEnterAt = 0;
    const question = (prompt: string): Promise<string> =>
      new Promise((resolve) => {
        const tty = !!process.stdin.isTTY;
        if (tty) process.stdin.setRawMode(true);
        rl.question(prompt, (answer) => {
          if (tty) {
            process.stdin.setRawMode(false);
            lastBareEnterAt = Date.now();
          }
          resolve(answer);
        });
      });
    // stdin reached EOF (piped/scripted input): no further prompt can be read.
    let rlClosed = false;
    rl.on('close', () => {
      rlClosed = true;
    });

    // Single-key confirmation (y fires immediately on a TTY — no Enter).
    const confirmKey = async (prompt: string): Promise<boolean> => {
      const ans = (await readActionKey(CONFIRM_KEYS, prompt))
        .trim()
        .toLowerCase();
      return ans === 'y' || ans === 'yes';
    };

    if (process.stdin.isTTY) emitKeypressEvents(process.stdin);

    // A single-letter abort (`q`, `a` in a rollback) only asks: a stray key
    // after "any key: stop waiting" used to end the run. `y` aborts; Enter,
    // `n` or any other key keeps everything as it was. Closed stdin (piped
    // input that ended) has no one left to answer: it aborts, as before, so
    // the run is saved and resumable instead of spinning on EOF.
    // A `[y/N]` question where every key answers on press: only `y` / `yes`
    // is Yes; Enter, `n` or any other key is No. Used where the key that
    // lands here may be a stray one. `undefined` = stdin closed (piped input
    // that ended), so no one can answer: the caller picks the safe side.
    const askDefaultNo = async (
      prompt: string,
    ): Promise<boolean | undefined> => {
      if (rlClosed) return undefined;
      let onClose = (): void => {};
      const closed = new Promise<undefined>((resolve) => {
        onClose = () => resolve(undefined);
        rl.once('close', onClose);
      });
      const answer = await Promise.race([
        readActionKey(ABORT_KEY_ANSWERS, prompt),
        closed,
      ]);
      rl.removeListener('close', onClose);
      return answer === undefined ? undefined : abortConfirmed(answer);
    };
    const confirmAbort = async (target: AbortTarget): Promise<boolean> => {
      const prompt = `    ${abortPrompt(target)}`;
      const yes = await askDefaultNo(prompt);
      if (yes === undefined) {
        console.log(`${prompt}(stdin closed — no one to answer: aborting)`);
        return true;
      }
      if (!yes) console.log(`    ${abortDeclinedMessage(target)}`);
      return yes;
    };
    // True when `choice` (an abort at this bar) may go ahead: a typed word
    // acts at once, a single letter only after `y`.
    const abortGoesAhead = async (
      choice: string,
      target: AbortTarget,
    ): Promise<boolean> =>
      !abortNeedsConfirm(choice) || (await confirmAbort(target));

    // Single-char action keys that fire immediately without pressing Enter.
    // Multi-char words (abort, approve, reject) still require Enter — intentional.
    const IMMEDIATE_ACTION_CHARS = new Set([
      'c',
      'n',
      'e',
      'x',
      'v',
      't',
      'p',
      'y',
      'b',
      'j',
      's',
      'r',
      'g',
      'q',
      '?',
      '!',
    ]);

    // `immediate` = keys that fire on press without Enter (default: the action
    // bar's); `prompt` = what to print before reading.
    const readActionKey = (
      immediate: ReadonlySet<string> = IMMEDIATE_ACTION_CHARS,
      prompt = '  > ',
    ): Promise<string> => {
      if (!process.stdin.isTTY) return question(prompt);

      rl.pause();
      // Readline keeps its own keypress listener attached even while paused —
      // once stdin is resumed in raw mode below, that listener would echo
      // every key a second time ("t" renders as "tt") and buffer it into
      // rl.line, leaking stray characters into the next question() prompt.
      // Suspend all pre-existing listeners while we read, restore on cleanup.
      const suspended = process.stdin.listeners('keypress').slice() as Array<
        (...args: any[]) => void
      >;
      for (const listener of suspended) {
        process.stdin.removeListener('keypress', listener);
      }
      process.stdin.setRawMode(true);
      // rl.pause() pauses stdin, which both stops keypress events and drops
      // the last live handle — without an explicit resume the event loop
      // drains and the process exits silently at the prompt.
      process.stdin.resume();
      process.stdout.write(prompt);

      return new Promise((resolve) => {
        let buffer = '';
        let settled = false;

        // Keys typed in one burst arrive as ONE chunk and are emitted
        // synchronously ("v\r"). Restoring readline's listener right away
        // handed the rest of the chunk to readline, so the Enter of a fast
        // `v⏎` vanished while a slower one meant "done" (#116). Stay attached
        // until the chunk has been emitted, discarding the type-ahead, and
        // clean up before the caller's continuation runs.
        const finish = (value: string, byEnter = false) => {
          settled = true;
          // Only CONSECUTIVE Enters count as a double press: a key that acts
          // on press (r, then a rollback choice, …) means the operator moved
          // on. Text submitted with Enter (notes) ends with an Enter, so the
          // next one within the window is a double press too.
          if (value !== '') lastBareEnterAt = byEnter ? Date.now() : 0;
          process.stdout.write('\n');
          queueMicrotask(cleanup);
          resolve(value);
        };

        const handler = (ch: string | undefined, key: any) => {
          if (settled) return;
          if (key?.ctrl && key.name === 'c') {
            // Restore the terminal, then route through the single SIGINT
            // handler so Ctrl+C SAVES (pauses + resume hint) instead of
            // hard-quitting unsaved. Raw mode swallows the terminal's own
            // SIGINT, so re-raise it explicitly.
            cleanup();
            process.kill(process.pid, 'SIGINT');
            return;
          }
          if (key?.name === 'return' || key?.name === 'enter') {
            if (buffer === '') {
              // A second bare Enter right after one that was acted on (e.g.
              // the ↵ that completed the previous step) would silently
              // complete whatever just rendered. Ignore it, visibly.
              const now = Date.now();
              if (
                lastBareEnterAt &&
                now - lastBareEnterAt < ENTER_DEBOUNCE_MS
              ) {
                process.stdout.write(
                  `\n    ↩  Enter ignored: pressed twice within ${ENTER_DEBOUNCE_MS} ms. Press ↵ again if you meant it.\n${prompt}`,
                );
                return;
              }
              lastBareEnterAt = now;
            }
            finish(buffer, true);
            return;
          }
          if (key?.name === 'backspace' && buffer.length > 0) {
            buffer = buffer.slice(0, -1);
            process.stdout.write('\b \b');
            return;
          }
          if (!ch || !/[\x20-\x7e]/.test(ch)) return;
          const c = ch.toLowerCase();
          buffer += c;
          process.stdout.write(c);
          if (buffer.length === 1 && immediate.has(c)) finish(c);
        };

        const cleanup = () => {
          process.stdin.removeListener('keypress', handler);
          for (const listener of suspended) {
            process.stdin.on('keypress', listener);
          }
          process.stdin.setRawMode(false);
          rl.resume();
        };

        process.stdin.on('keypress', handler);
      });
    };

    // A prompt that takes a multi-line paste as ONE answer (evidence text,
    // notes). `question()` ends at the first newline: the rest of a pasted
    // block was read by the next prompt and then by the action bar, where a
    // one-letter line fired that action key. Bracketed paste is switched on
    // while reading; without it a paste is one burst of keys, so an Enter
    // only submits once nothing follows it. Returns undefined on Esc.
    const readMultiline = (
      prompt: string,
      // Resolve with CLIPBOARD_KEY when Ctrl+V is pressed on an empty prompt.
      opts: { clipboardKey?: boolean } = {},
    ): Promise<string | undefined> => {
      if (!process.stdin.isTTY) return question(prompt);

      rl.pause();
      const suspended = process.stdin.listeners('keypress').slice() as Array<
        (...args: any[]) => void
      >;
      for (const listener of suspended) {
        process.stdin.removeListener('keypress', listener);
      }
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdout.write(`${BRACKETED_PASTE_ON}${prompt}`);

      return new Promise((resolve) => {
        const buffer = new MultilineBuffer();
        let settled = false;
        let pendingEnter: NodeJS.Timeout | undefined;

        const cleanup = () => {
          process.stdin.removeListener('keypress', handler);
          for (const listener of suspended) {
            process.stdin.on('keypress', listener);
          }
          process.stdout.write(BRACKETED_PASTE_OFF);
          process.stdin.setRawMode(false);
          rl.resume();
        };
        const finish = (value: string | undefined, byEnter = false) => {
          settled = true;
          if (pendingEnter) clearTimeout(pendingEnter);
          // An answer submitted with Enter: one more Enter pressed while
          // finishing it must not land undebounced on the next bar (it
          // completed the next step). Esc, Ctrl+D, Ctrl+V are not Enters.
          lastBareEnterAt = byEnter ? Date.now() : 0;
          process.stdout.write('\n');
          queueMicrotask(cleanup);
          resolve(value);
        };

        const handler = (ch: string | undefined, key: any) => {
          if (settled) return;
          if (pendingEnter) {
            // More keys right behind an Enter: it was a line of a paste.
            clearTimeout(pendingEnter);
            pendingEnter = undefined;
            process.stdout.write(buffer.newline());
          }
          const result = buffer.feed(ch, key);
          switch (result.action) {
            case 'more':
              if (result.echo) process.stdout.write(result.echo);
              return;
            case 'enter':
              pendingEnter = setTimeout(
                () => finish(buffer.text, true),
                PASTE_BURST_MS,
              );
              return;
            case 'submit':
              finish(buffer.text);
              return;
            case 'cancel':
              finish(undefined);
              return;
            case 'clipboard':
              if (opts.clipboardKey) finish(CLIPBOARD_KEY);
              return;
            case 'interrupt':
              settled = true;
              cleanup();
              process.kill(process.pid, 'SIGINT');
              return;
          }
        };

        process.stdin.on('keypress', handler);
      });
    };

    const state = executor.getState();
    const logger = createEventLogger(state.context.sessionId, operationFile);
    console.log(`📝 Audit log: ${logger.path}`);

    // The last [p] paste (forward or rollback). Kept across step changes on
    // purpose: [p] never presses Enter, so the text stays on the pane's input
    // line until the operator runs or clears it. A later [p] would append to
    // it (`echo aecho b`), and ↵ would mark a never-run step done (#115).
    let lastPaste: PendingPaste | undefined;
    // The last command `[y]` / `[!]` started, until its pane is seen back at
    // the prompt it was pasted at. "any key: stop waiting" hands the bar back
    // while it still runs (a `read` prompt, a silent `read -s`, a long
    // rollout): a stray `!` / `p` then pasted the NEXT command into that
    // program and could press Enter on it, and a stray ↵ / `s` marked the
    // step done or skipped. `stillRunning` asks first.
    let lastRun:
      | {
          backend: CaptureBackend;
          sessionName: string;
          watch: RunWatch;
          where: string;
        }
      | undefined;
    // Is the last `[y]` command still in front in this pane (`where`: only
    // when it was started from that step / rollback entry)? Forgets it once
    // the pane is back at its prompt.
    const stillRunning = (
      backend: CaptureBackend | undefined,
      sessionName: string,
      where?: string,
    ): boolean => {
      const run = lastRun;
      if (!run || run.backend !== backend || run.sessionName !== sessionName)
        return false;
      if (!paneLooksBusy(run.watch, backend.paneState?.(sessionName))) {
        lastRun = undefined;
        return false;
      }
      return where === undefined || run.where === where;
    };
    /** The rows `stillRunning` compared, for its "not back" warning. */
    const busyRowsLine = (
      promptRow: string | undefined,
      now: PaneState | undefined,
    ): string => {
      const show = (row: string | undefined): string =>
        row === undefined ? '(unknown)' : JSON.stringify(row.trimEnd());
      const program =
        now &&
        lastRun?.watch.shell &&
        now.currentCommand !== lastRun.watch.shell
          ? `, running ${now.currentCommand} (was ${lastRun.watch.shell})`
          : '';
      return `       Cursor row: ${show(now?.cursorLine)}${program}; prompt before the paste: ${show(promptRow)}`;
    };
    // The p → y → ↵ legend prints once per run (sidecarFlowLegend).
    let flowLegendShown = false;
    // `resume`: the interrupted step's recap prints once, not on [b] back.
    let resumedRecapShown = false;
    // `resume`: the scrollback check of the interrupted step runs once.
    let resumedVerifyDone = false;

    /** Refuse a new [p] while an earlier paste is still un-run. */
    const blockedByUnrunPaste = (indent = '    '): boolean => {
      const stale = unrunPaste(lastPaste);
      if (!stale) return false;
      console.log(
        `${indent}⚠️  ${stale.backend.describeTarget(stale.sessionName)} still has an earlier paste on its input line, not run: ${pastePreview(stale.command)}`,
      );
      console.log(
        `${indent}   Run it or clear it there (Ctrl+U), then [p] again. Nothing pasted.`,
      );
      return true;
    };

    /**
     * Before ↵ done: when THIS step's (or rollback entry's) paste was never
     * run, say so and ask. `false` = go back to the bar.
     */
    const confirmDoneWithUnrunPaste = async (
      site: StepSite,
      indent = '    ',
    ): Promise<boolean> => {
      const stale = unrunPaste(lastPaste);
      if (!stale || stale.where !== site.where) return true;
      console.log(
        `\n${indent}⚠️  The command pasted into ${stale.backend.describeTarget(stale.sessionName)} was not run. It is still on the pane's input line: ${pastePreview(stale.command)}`,
      );
      if (!(await confirmKey(`${indent}Mark done anyway? [y / n=go back]: `))) {
        return false;
      }
      logger.emit({
        type: 'user_input',
        action: 'paste_not_run',
        ...site.tag,
        actor: state.context.operator,
        command: stale.command,
      });
      return true;
    };

    /**
     * `confirm:` gate — a check the operator made OUTSIDE the pane (dashboard,
     * browser, another operator). Asked before ↵ completes the step or the
     * rollback entry. `y` records who confirmed, when and the typed result
     * (`confirmed_out_of_band`); `n` records the refusal and returns to the
     * bar. `false` = not confirmed, stay on the bar.
     */
    const askConfirm = async (
      site: StepSite,
      confirm: ResolvedConfirm | undefined,
    ): Promise<boolean> => {
      if (!confirm) return true;
      const base = {
        type: 'user_input' as const,
        ...site.tag,
        actor: state.context.operator,
        prompt: confirm.prompt,
      };
      console.log(`\n    ☑️  Confirm: ${confirm.prompt}`);
      if (!(await confirmKey('    Confirmed? [y / n=not yet]: '))) {
        logger.emit({ ...base, action: 'confirm_declined' });
        console.log(
          '    ↩  Not confirmed — not marked done. Check again, or skip / roll back.',
        );
        return false;
      }
      let result = (await readMultiline(confirmResultPrompt(confirm)))?.trim();
      if (confirm.result === 'required' && result === '') {
        // An empty answer is usually a stray ↵: ask once more before
        // sending the operator back through ↵ + y.
        console.log('    ⚠️  A result is required here. Esc goes back.');
        result = (await readMultiline(confirmResultPrompt(confirm)))?.trim();
      }
      if (confirm.result === 'required' && !result) {
        console.log(
          '    ⚠️  This step needs the result you saw (a value, a link, a line of text). Not marked done.',
        );
        return false;
      }
      logger.emit({
        ...base,
        action: 'confirmed_out_of_band',
        ...(result ? { result } : {}),
      });
      console.log(`    ☑️  Confirmed by ${state.context.operator}.`);
      return true;
    };
    const sessionState = new SessionState();

    // Fixed run-start time for RUN_START_* / ELAPSED_TIME built-in variables.
    // Sourced from the persisted session so `resume` reports the ORIGINAL start
    // (guarded new Date(...) for older session files); falls back to now.
    const persistedStart = sessionManager.getSession(
      state.context.sessionId,
    )?.started_at;
    const runStartedAt = persistedStart ? new Date(persistedStart) : new Date();

    // Step dependency graph (from `needs`) over the flat step list the loop
    // iterates, sub-steps included. Drives forward-gating and the nearest
    // upstream [r] rollback. Built once; the topology never changes during a
    // run.
    const depGraph = depGraphOf(flatSteps);
    const stepIsCompleted = (idx: number): boolean =>
      executor.getState().steps[idx]?.status === 'completed';

    // Persist progress after each interactive step action. The executor emits
    // step_completed BEFORE it advances currentStepIndex, so the event-driven
    // save in SessionManager records a stale index — this explicit sync
    // persists the post-advance state so `samaritan resume` continues at the
    // right step instead of repeating the one just completed.
    const readLoggedEvents = createEventLogReader(logger.path);
    const persistProgress = (): void => {
      sessionManager.updateSessionFromExecutor(
        state.context.sessionId,
        executor.getState(),
      );
      sessionManager.setCurrentStepLabel(
        state.context.sessionId,
        flatSteps[executor.getState().currentStepIndex]?.label,
      );
      // Fold the durable event log into a structured per-step record on the
      // session JSON, so the persisted session carries step input/output/
      // verification/approval — not just metadata. Crash-safe: refreshed
      // after every step.
      sessionManager.updateStepLog(
        state.context.sessionId,
        buildStepRecords(readLoggedEvents()),
      );
    };

    // Record an approve/reject decision: prompt for an optional rationale,
    // log it to the audit stream, and persist an ApprovalRecord. Shared by
    // both branches so the audit/approval shape stays in one place.
    const recordApprovalDecision = async (
      site: StepSite,
      step: { id?: string },
      approved: boolean,
    ): Promise<void> => {
      const rationale = (await question('    Rationale (optional): ')).trim();
      logger.emit({
        type: 'user_input',
        action: approved ? 'approved' : 'rejected',
        ...site.tag,
        actor: state.context.operator,
        ...(rationale ? { rationale } : {}),
      });
      sessionManager.addApprovalRecord(state.context.sessionId, {
        step_id: site.context ? site.key : (step.id ?? String(site.index)),
        approver: state.context.operator,
        approved,
        timestamp: new Date(),
        rationale,
      });
    };

    logger.emit({
      type: 'session_start',
      op: operationFile,
      total_steps: state.totalSteps,
      // Which runbook this run is: one file holds several (environments x
      // groups), so the file path alone does not identify the report.
      operation: operation.name,
      environment: targetEnv,
      ...(operation.group ? { group: operation.group } : {}),
      // The flat step list this run walks. Events address steps by index
      // only: `resume` and `report merge` compare against it to refuse a
      // runbook whose steps moved under the recorded ones.
      steps: recordedStepsOf(flatSteps),
      // `--var` values and start-prompt answers, for `--mock --from-run`.
      // Only those: the file's own variables are read from the file.
      var_overrides: sessionManager.getSession(state.context.sessionId)
        ?.var_overrides,
    });

    if (tmuxSession && operation.sessions) {
      for (const [name, pane] of tmuxSession.getPaneMap().entries()) {
        const cfg = operation.sessions[name];
        logger.emit({
          type: 'session_open',
          name,
          host: cfg?.host ?? 'local',
          pane,
        });
      }
    }

    for (const [key, value] of Object.entries(vars)) {
      sessionState.capture(key, String(value));
    }

    // `run.advance_on_pass`: a verify PASS completes the step (the remaining
    // gates — evidence, confirm — still ask). Off by default.
    const advanceOnPass = operation.run?.advance_on_pass ?? false;
    // `run.capture_output`: keep the output of a step completed without a
    // verify. Off by default: output can hold secrets.
    const captureOutput = operation.run?.capture_output ?? false;
    // A verify recorded this step's output since its last paste.
    let outputRecorded = false;
    // The step (site key) whose latest [v] passed, for advance_on_pass.
    let verifyPassedStep: string | undefined;
    const autoSend = operation.run?.auto_send ?? false;
    const autoExec = operation.run?.auto_exec ?? false;

    // In sidecar mode we always construct a controller so [v] verify works.
    // For spawn-own sessions the controller gets the TmuxSession; otherwise null.
    // For non-sidecar we only construct a controller when a tmux session exists.
    const controller =
      mode === 'sidecar'
        ? new StepController({
            logger,
            tmux: tmuxSession,
            sessionState,
            autoSend,
            autoExec,
            sessions: operation.sessions,
          })
        : tmuxSession
          ? new StepController({
              logger,
              tmux: tmuxSession,
              sessionState,
              autoSend,
              autoExec,
              sessions: operation.sessions,
            })
          : null;

    // Mutable capture reference — allows [t] to swap backends mid-run.
    // stepOffset is per-step and re-baselined at the start of each step or on attach.
    // `interrupted` is set when the pane's pipe was found closed or taken over
    // (and re-attached) during the current step: output since stepOffset is
    // then incomplete, so reads fall back to the pane's scrollback.
    const captureRef: {
      backend: CaptureBackend | undefined;
      stepOffset: number;
      interrupted: boolean;
      // The command-delivery anchor for the current step, recorded when [p]
      // pastes the command (before the paste lands). [v] judges only output
      // AFTER it: text from an earlier attempt of this step — or a resumed run
      // from a previous day — would otherwise trip checks like `not_contains`.
      // `pipeOffset` is the pipe byte the paste starts at; `startLine` is the
      // pane line (history_size + cursor_y) the paste lands on, used when the
      // pipe slice is lost and the scrollback must be sliced instead. Cleared
      // at step start and on [t] attach — a new pane has no paste yet.
      pasteAnchor?: {
        pipeOffset: number;
        startLine?: number;
      } & PromptReference;
    } = {
      backend: captureBackend,
      stepOffset: 0,
      interrupted: false,
    };

    // tmux allows one pipe-pane per pane: another samaritan run attached to the
    // same pane silently takes ours. Detect that (or a closed pipe), re-attach,
    // and tell the operator. Returns true when the capture had to be repaired.
    const repairCapture = (sessionName: string): boolean => {
      const backend = captureRef.backend;
      const check = backend?.ensureCapture?.(sessionName);
      if (!backend || check?.status !== 'reattached') return false;
      const cause = check.takenBy
        ? `was taken over by ${describePaneOwner(check.takenBy)}`
        : 'was closed';
      console.log(
        `    ⚠️  Capture pipe on ${backend.describeTarget(sessionName)} ${cause} — re-attached. Use one samaritan run per pane.`,
      );
      logger.emit({
        type: 'capture_attach',
        target: backend.describeTarget(sessionName),
        actor: state.context.operator,
        notes: `re-attached: pipe ${cause}`,
      });
      return true;
    };

    // [p] pastes the command into the pane; the operator then runs it (Enter
    // in the pane, or [y] here). [v] must judge only output produced AFTER
    // that paste — text printed by an earlier attempt of this step (e.g. a
    // resumed run from a previous day) is stale. Recorded BEFORE the paste
    // lands: the pipe byte it starts at, plus the pane line it lands on (the
    // prompt row, `history_size + cursor_y`), so a verify whose pipe slice
    // was lost can slice the scrollback from the paste point instead of
    // guessing at a stale command echo.
    const recordPasteAnchor = (
      backend: CaptureBackend,
      sessionName: string,
      beforePaste: PaneState | undefined,
    ): void => {
      captureRef.pasteAnchor = {
        pipeOffset: backend.currentOffset(sessionName),
        startLine:
          beforePaste !== undefined
            ? beforePaste.historySize + beforePaste.cursorY
            : undefined,
        // The bare prompt the paste landed on: a failed [v] while the pane
        // is not back at it says "may still be running" (paneLooksBusy).
        promptRow: beforePaste?.cursorLine,
        shell: beforePaste?.currentCommand,
      };
    };

    // [p] → [y]: the one paste [y] may press Enter for. `where` ties it to
    // the step / rollback entry it was pasted from, so [y] never fires a
    // paste left over from somewhere else.
    let armedEnter:
      | (ArmedEnter & {
          where: string;
          sessionName: string;
          backend: CaptureBackend;
          /** Cursor row before the paste: the pane's bare prompt. */
          promptRow?: string;
        })
      | undefined;
    const sleep = (ms: number): Promise<void> =>
      new Promise((r) => setTimeout(r, ms));
    // Wait for the paste's echo to finish: the pipe offset unchanged for
    // 200ms (at most ~2s). The guard's snapshot must not include a half echo.
    const waitForPaneQuiet = async (
      backend: CaptureBackend,
      sessionName: string,
    ): Promise<number> => {
      let last = backend.currentOffset(sessionName);
      let stableSince = Date.now();
      const deadline = stableSince + 2000;
      while (Date.now() < deadline) {
        await sleep(50);
        const now = backend.currentOffset(sessionName);
        if (now !== last) {
          last = now;
          stableSince = Date.now();
        } else if (Date.now() - stableSince >= 200) break;
      }
      return last;
    };
    /**
     * After a [p] paste: snapshot the pane once the paste settled (`landed`,
     * what the un-run-paste guard compares against) and arm [y].
     */
    const armAfterPaste = async (
      backend: CaptureBackend,
      sessionName: string,
      command: string,
      where: string,
      beforePaste: PaneState | undefined,
    ): Promise<{ armed: boolean; landed?: PaneState }> => {
      armedEnter = undefined;
      if (!backend.paneState) return { armed: false };
      const offset = await waitForPaneQuiet(backend, sessionName);
      const landed = backend.paneState(sessionName);
      if (!backend.sendEnter) return { armed: false, landed };
      const armed = armEnter(command, landed, offset);
      if ('reason' in armed) {
        console.log(`    ℹ️  [y] not offered: ${armed.reason}.`);
        return { armed: false, landed };
      }
      armedEnter = {
        ...armed,
        where,
        sessionName,
        backend,
        promptRow: beforePaste?.cursorLine,
      };
      return { armed: true, landed };
    };
    const isArmedAt = (where: string): boolean => armedEnter?.where === where;
    /** The attached pane `[p]` would paste into, or undefined when none. */
    const attachedPaneTarget = (sessionName: string): string | undefined => {
      const backend = captureRef.backend;
      return backend?.hasTarget(sessionName) && backend.pasteCommand
        ? backend.describeTarget(sessionName)
        : undefined;
    };
    /** The attached pane takes both writes `[!]` needs (paste + guarded Enter). */
    const paneCanRun = (sessionName: string): boolean => {
      const backend = captureRef.backend;
      return (
        mode === 'sidecar' &&
        !!backend?.hasTarget(sessionName) &&
        !!backend.pasteCommand &&
        !!backend.paneState &&
        !!backend.sendEnter
      );
    };
    /**
     * [y] — press Enter in the pane for the armed paste, ONLY while the pane
     * is exactly as the paste left it (`checkEnterSafe`). A refusal keeps it
     * armed (e.g. leave copy-mode and press [y] again) and sends nothing.
     */
    const pressArmedEnter = (site: StepSite): RunWatch | undefined => {
      const armed = armedEnter;
      if (!armed || armed.where !== site.where) {
        console.log('    ⚠️  Nothing pasted here to run — press [p] first.');
        return undefined;
      }
      const refuse = (reason: string): undefined => {
        console.log(
          `    🛑 Enter NOT sent: ${reason}. Press Enter in the pane yourself, or [p] to paste again.`,
        );
        return undefined;
      };
      if (captureRef.backend !== armed.backend)
        return refuse('the attached pane changed since the paste');
      if (repairCapture(armed.sessionName))
        return refuse('the capture pipe was replaced since the paste');
      const reason = checkEnterSafe(
        armed,
        armed.backend.paneState?.(armed.sessionName),
        armed.backend.currentOffset(armed.sessionName),
      );
      if (reason) return refuse(reason);
      if (!armed.backend.sendEnter?.(armed.sessionName, armed.state.paneId))
        return refuse('tmux did not accept the key');
      armedEnter = undefined;
      logger.emit({
        type: 'user_input',
        action: 'enter_sent',
        ...site.tag,
        session: armed.backend.describeTarget(armed.sessionName),
        command: armed.command,
        actor: state.context.operator,
      });
      console.log(
        `    ⏎  Enter sent to ${armed.backend.describeTarget(armed.sessionName)}.`,
      );
      const watch: RunWatch = {
        promptRow: armed.promptRow,
        shell: armed.state.currentCommand,
        offsetAtEnter: armed.offset,
      };
      lastRun = {
        backend: armed.backend,
        sessionName: armed.sessionName,
        watch,
        where: armed.where,
      };
      return watch;
    };
    /**
     * After [y]: wait until the command finishes (`commandFinished` — back at
     * the bare prompt, or quiet with the shell in front) so verify never runs
     * on half the output. Any key stops waiting; Ctrl+C still saves + aborts.
     */
    const waitForCommand = async (
      backend: CaptureBackend,
      sessionName: string,
      watch: RunWatch,
      verifyNext: boolean,
    ): Promise<'prompt' | 'quiet' | 'gone' | 'key'> => {
      // On a TTY the line counts up in place, so a slow command and a stuck
      // one look different without going to the other pane.
      const live = !!process.stdin.isTTY && !!process.stdout.isTTY;
      const startedAt = Date.now();
      let shownSeconds = 0;
      const runningLine = (lastChange: number): string =>
        renderRunningLine({
          elapsedMs: Date.now() - startedAt,
          quietMs: Date.now() - lastChange,
          verifyNext,
          columns: process.stdout.columns,
        });
      if (live) process.stdout.write(runningLine(startedAt));
      else console.log(runningLine(startedAt));
      let lineOpen = live;
      const endRunningLine = (): void => {
        if (lineOpen) process.stdout.write('\n');
        lineOpen = false;
      };
      let keyPressed = false;
      let stopKeys = (): void => {};
      if (process.stdin.isTTY) {
        rl.pause();
        const suspended = process.stdin.listeners('keypress').slice() as Array<
          (...args: any[]) => void
        >;
        for (const l of suspended) process.stdin.removeListener('keypress', l);
        process.stdin.setRawMode(true);
        process.stdin.resume();
        const handler = (_ch: string | undefined, key: any) => {
          if (key?.ctrl && key.name === 'c') {
            endRunningLine();
            stopKeys();
            process.kill(process.pid, 'SIGINT');
            return;
          }
          keyPressed = true;
        };
        process.stdin.on('keypress', handler);
        let stopped = false;
        stopKeys = () => {
          if (stopped) return;
          stopped = true;
          process.stdin.removeListener('keypress', handler);
          for (const l of suspended) process.stdin.on('keypress', l);
          process.stdin.setRawMode(false);
          rl.resume();
        };
      }
      try {
        let lastOffset = backend.currentOffset(sessionName);
        let lastChange = Date.now();
        while (!keyPressed) {
          await sleep(150);
          const offset = backend.currentOffset(sessionName);
          if (offset !== lastOffset) {
            lastOffset = offset;
            lastChange = Date.now();
          }
          const result = commandFinished(
            watch,
            backend.paneState?.(sessionName),
            offset,
            Date.now() - lastChange,
          );
          if (result === 'running') {
            const seconds = Math.floor((Date.now() - startedAt) / 1000);
            if (lineOpen && seconds !== shownSeconds) {
              shownSeconds = seconds;
              process.stdout.write(`\r\x1b[2K${runningLine(lastChange)}`);
            }
            continue;
          }
          endRunningLine();
          const took = formatElapsed(Date.now() - startedAt);
          // A long wait: ring the terminal bell (tmux marks the window), the
          // operator is probably looking elsewhere.
          if (live && Date.now() - startedAt >= FINISH_BELL_MS)
            process.stdout.write('\x07');
          if (result === 'gone')
            console.log(
              '    ⚠️  Lost track of the pane — press [v] once the command is done.',
            );
          else if (
            result === 'quiet' &&
            paneLooksBusy(watch, backend.paneState?.(sessionName))
          )
            // Quiet but not back at the prompt: a sleep inside a polling
            // loop over ssh looks exactly like this. Verify still runs.
            console.log(
              '    ⏸  No output for a few seconds, but the pane is not back at its prompt — the command may still be running.',
            );
          else console.log(`    ✔  Finished. (${took})`);
          return result;
        }
        endRunningLine();
        console.log(
          '    ↩  Stopped waiting — press [v] once the command is done.',
        );
        return 'key';
      } finally {
        endRunningLine();
        stopKeys();
      }
    };

    const DIVIDER = '─'.repeat(60);
    const isQuit = (c: string) => c === 'q' || c === 'quit';
    const isSkip = (c: string) => c === 's' || c === 'skip';
    const isRollback = (c: string) => c === 'r' || c === 'rollback';
    const isGlobalRollback = (c: string) => c === 'g' || c === 'global';
    // A global rollback is offered whenever the operation declares a rollback
    // block (explicit plan and/or aggregate_step_rollbacks). What actually runs
    // is computed per-invocation from completed steps in doGlobalRollback.
    const hasGlobalRollback = !!operation.rollback;
    // Spread into each action menu so the [g] hint appears only when available.
    const globalRollbackMenuItem = hasGlobalRollback
      ? [{ key: 'g', label: 'global rollback' }]
      : [];

    const warnedUnresolvedVars = new Set<string>();
    // Resolve display text against the env/common/CLI `vars` merged with the
    // step's own variables — the latter carry the loop variable a
    // foreach/matrix expansion injects, so `command`/`instruction`/`description`
    // resolve `${LOOP_VAR}` the same way `expect` already does (via
    // substituteExpectVars). mergeStepVariables is the shared layering helper.
    const tryResolve = (
      text: string | undefined,
      stepVars?: Record<string, any>,
    ): string | undefined => {
      if (!text) return text;
      // Merge built-in run-time variables (CURRENT_*, ELAPSED_TIME, …) UNDER the
      // user's vars each call, so they resolve fresh per step and user-defined
      // variables of the same name win.
      const scope = mergeStepVariables(
        { ...getBuiltinVariables({ startTime: runStartedAt }), ...vars },
        stepVars,
      );
      try {
        return resolveVars(text, scope);
      } catch {
        // Fall back to safe resolution (display with unresolved markers),
        // but tell the operator which variables are missing — once each.
        const missing = listUnresolvedVars(text, scope).filter(
          (name) => !warnedUnresolvedVars.has(name),
        );
        if (missing.length > 0) {
          for (const name of missing) warnedUnresolvedVars.add(name);
          console.warn(
            `    ⚠️  Unresolved variable(s): ${missing.join(', ')} — add them to variables: or pass --var`,
          );
        }
        return resolveVarsSafe(text, scope);
      }
    };

    // ── step conditions: `if:` (machine) and `ask_if:` (a person) ──────────
    // Both are decided BEFORE the step's command is shown or offered to
    // [p]/[y]/[!]; a condition that does not hold skips the step with the
    // reason recorded (`step_skip.reason`, `condition_answered`).
    const statusForCondition = (status: string): string =>
      status === 'completed' || status === 'failed' || status === 'skipped'
        ? status
        : 'pending';
    // What a rollback entry would have run, for its `step_skip` record.
    const skippedEntryWhat = (
      step: Step,
    ): { command?: string; instruction?: true } => {
      const command = tryResolve(step.command, step.variables);
      if (command) return { command };
      const instruction = tryResolve(step.instruction, step.variables);
      return instruction ? { command: instruction, instruction: true } : {};
    };
    // Site keys of steps / rollback entries skipped because their `if:` or
    // `ask_if:` did not hold: a rollback counts them as not applicable.
    const conditionSkipped = new Set<string>(
      // `resume`: the ones the run skipped before it stopped.
      buildStepRecords(readLoggedEvents()).flatMap((r) =>
        r.status === 'skipped' && r.skipReason
          ? [forwardSite(r.index).key]
          : [],
      ),
    );
    const forwardStatusById = (id: string): string | undefined => {
      const k = flatSteps.findIndex((f) => f.step.id === id);
      if (k < 0) return undefined;
      return statusForCondition(executor.getState().steps[k].status);
    };
    /** The status of the step just before flat step `i` in this run. */
    const previousForwardStatus = (i: number): string | undefined => {
      const states = executor.getState().steps;
      for (let k = i - 1; k >= 0; k--) {
        if (!flatSteps[k].filteredByEnv)
          return statusForCondition(states[k].status);
      }
      return undefined;
    };
    /** Real run-time scope: built-ins, run vars, then owner and step vars. */
    const conditionVars = (
      stepVars?: Record<string, any>,
      ownerVars?: Record<string, any>,
    ): Record<string, any> =>
      mergeStepVariables(
        { ...getBuiltinVariables({ startTime: runStartedAt }), ...vars },
        { ...ownerVars, ...stepVars },
      );
    /**
     * Evaluate `if:`. Undefined → no condition. An expression the run-start
     * check let through cannot fail here; if it still does, the step does
     * NOT run (fail closed) and the error is the recorded reason.
     */
    const evaluateIf = (
      expr: string | undefined,
      ctx: ConditionContext,
    ): { run: boolean; reason: string } => {
      if (expr === undefined) return { run: true, reason: '' };
      try {
        const result = evaluateCondition(parseCondition(expr), ctx);
        return result.value
          ? { run: true, reason: '' }
          : { run: false, reason: conditionSkipReason(expr, result) };
      } catch (error: any) {
        console.log(
          `    ⚠️  Condition could not be evaluated: ${error.message}`,
        );
        return {
          run: false,
          reason: `if: ${expr.trim()} (not evaluated: ${error.message})`,
        };
      }
    };
    /**
     * `ask_if:` — ask the operator, default no. Records the answer, the
     * condition text and who answered (`condition_answered`).
     */
    const askIfHolds = async (
      text: string,
      tag: StepSite['tag'],
    ): Promise<boolean> => {
      console.log(`\n    ❓ Condition: ${text}`);
      const holds = await confirmKey(
        '    Does it hold? [y=yes, run it / N=no, skip it]: ',
      );
      logger.emit({
        type: 'condition_answered',
        ...tag,
        condition: text,
        answer: holds,
        actor: state.context.operator,
      });
      if (!holds) console.log('    ⏭  Condition does not hold — skipped.');
      return holds;
    };

    // Read an external `script:` file relative to the operation file and return
    // its content for display (mirrors the manual generators). Returns undefined
    // on a missing/unreadable file so callers can show a graceful message.
    const readScriptContent = (scriptPath: string): string | undefined => {
      try {
        const resolved = join(dirname(operationFile), scriptPath);
        return readFileSync(resolved, 'utf-8').trimEnd();
      } catch {
        return undefined;
      }
    };

    // A rollback's entries as the step loop walks them, exactly as the same
    // YAML would be as a step: `when:` applies at every level; an entry with
    // no `type:` is `manual` and one with no `name:` is named by its first
    // line (a step's short form does both); an authored `type:` (`approval`,
    // `automatic` for the ↵-send bar of a spawned tmux session) is kept. The
    // owning step's variables sit under the entry's own. Then flattened with
    // labels like the run's steps.
    const rollbackPlan = (
      rbSteps: RollbackStep[],
      ownerVars?: Record<string, any>,
    ): FlatStep[] => {
      const asStep = (
        rb: RollbackStep,
        scope: Record<string, any> | undefined,
      ): Step => {
        const variables = { ...scope, ...rb.variables };
        const nested = !!rb.sub_steps?.length;
        const firstLine = (text?: string) =>
          text
            ?.split('\n')
            .find((l) => l.trim())
            ?.trim();
        return {
          ...rb,
          name:
            rb.name ??
            firstLine(rb.command) ??
            firstLine(rb.instruction)?.slice(0, 60) ??
            (rb.script ? `Run ${rb.script}` : 'Rollback'),
          type: rb.type ?? 'manual',
          ...(Object.keys(variables).length ? { variables } : {}),
          ...(nested
            ? {
                sub_steps: (rb.sub_steps ?? []).map((sub) =>
                  asStep(sub, variables),
                ),
              }
            : {}),
        } as Step;
      };
      // Not pre-filtered: entries for other environments are marked (and
      // skipped silently), so the others keep their authored numbers.
      const entries = rbSteps.map((rb) => asStep(rb, ownerVars));
      return flattenForEnv(entries, targetEnv).map((flat) => {
        const name = substituteVariables(
          flat.step.name,
          vars,
          flat.step.variables,
        );
        return name === flat.step.name
          ? flat
          : {
              ...flat,
              authoredName: flat.step.name,
              step: { ...flat.step, name },
            };
      });
    };

    // What a rollback will walk, for the "run it?" previews of `[g]` and the
    // nearest-upstream fallback: one line per entry, with its label.
    const printRollbackPreview = (flat: FlatStep[]): void => {
      for (const f of flat) {
        if (f.filteredByEnv) continue;
        const { step } = f;
        const cmd = tryResolve(
          step.command ?? (step.script ? `bash ${step.script}` : undefined),
          step.variables,
        );
        // A gated entry's command is shown only once its condition holds
        // (`if:` / `ask_if:` are decided before the command appears).
        const gate = step.ask_if
          ? `(asks first: ${tryResolve(step.ask_if, step.variables)})`
          : step.if !== undefined
            ? `(if: ${step.if.trim()})`
            : undefined;
        const what = isSectionHeading(step)
          ? (gate ?? '')
          : gate
            ? gate
            : step.type === 'approval'
              ? '(approval)'
              : cmd
                ? `$ ${cmd}`
                : step.instruction
                  ? `(manual) ${tryResolve(step.instruction, step.variables)}`
                  : '';
        console.log(
          `      ${f.label}  ${step.name}${what ? ` — ${what}` : ''}`.trimEnd(),
        );
      }
    };

    // Every rollback ([r], nearest-upstream, [g]) is walked by the step loop
    // (walkSteps) with its own executor: an entry has every gate a step has.
    // The `rollback_start` / `rollback_step` / `rollback_complete` envelope
    // is kept, so reports and older consumers read it as before. Nothing is
    // sent without an operator key: in a spawned tmux session an automatic
    // entry waits for ↵ (send), like an automatic step.
    let rollbackRuns = 0;
    const runRollback = async (
      rbSteps: RollbackStep[],
      stepIndex: number,
      context: RollbackContext,
      ownerVars?: Record<string, any>,
    ): Promise<RollbackStatus> => {
      const flat = rollbackPlan(rbSteps, ownerVars);
      rollbackRuns += 1;
      const run = rollbackRuns;
      const rbExecutor = new OperationExecutor(
        { ...operation, steps: flat.map((f) => f.step) },
        { ...state.context },
      );
      rbExecutor.excludeSteps(envFilteredIndices(flat));
      rbExecutor.startInteractive();
      const site = (k: number): StepSite => ({
        index: k,
        tag: { step: stepIndex, index: k, context },
        key: `rollback:${run}:${k}`,
        where: `rollback:${run}:${k}`,
        context,
      });
      logger.emit({
        type: 'rollback_start',
        step: stepIndex,
        triggered_by: state.context.operator,
        context,
      });
      const ended = await walkSteps({
        executor: rbExecutor,
        flat,
        site,
        depGraph: depGraphOf(flat, 'rollback'),
        persist: () => {},
        context,
      });

      // Section headings are not work: not counted.
      const states = rbExecutor.getState().steps;
      const counted = flat.flatMap((f, k) =>
        f.filteredByEnv || isSectionHeading(f.step) ? [] : [k],
      );
      const executed = counted.filter(
        (k) => states[k].status === 'completed',
      ).length;
      // Entries whose `if:` / `ask_if:` did not hold were not part of this
      // rollback: it is complete when every entry that applied was run.
      const notApplicable = counted.filter((k) =>
        conditionSkipped.has(site(k).key),
      ).length;
      const skipped =
        counted.filter((k) => states[k].status === 'skipped').length -
        notApplicable;
      const total = counted.length;
      const applicable = total - notApplicable;
      const aborted = ended === 'aborted' || ended === 'rejected';
      const status: RollbackStatus =
        applicable > 0 && executed === applicable && !aborted
          ? 'completed'
          : executed === 0
            ? 'not_executed'
            : 'partial';
      const notApplicableNote = notApplicable
        ? `, ${notApplicable} skipped by condition`
        : '';
      logger.emit({
        type: 'rollback_complete',
        step: stepIndex,
        status,
        context,
        executed,
        skipped,
        total,
        ...(notApplicable ? { not_applicable: notApplicable } : {}),
        ...(ended === 'aborted' ? { aborted: true } : {}),
        ...(ended === 'rejected' ? { rejected: true } : {}),
      });
      console.log(
        applicable === 0 && notApplicable > 0
          ? `    ↩  Nothing rolled back — no entry's condition held (${notApplicable} skipped by condition).`
          : status === 'completed'
            ? `    ↩  Rollback complete — ${executed}/${applicable} step(s) run by the operator${notApplicableNote}.`
            : `    ⚠️  Rollback NOT complete — ${executed}/${applicable} step(s) confirmed run${skipped ? `, ${skipped} skipped` : ''}${notApplicableNote}${ended === 'aborted' ? ', aborted' : ended === 'rejected' ? ', approval rejected' : ''}.`,
      );
      return status;
    };

    // True when a rollback walk ran. False (nothing ran: declined, or none
    // to run) keeps the caller on its bar: before, the automatic bars and
    // the step bar moved on to the next step, leaving this one unrun and
    // unlogged. `ask: false` for a step picked by number (completion screen).
    const doRollback = async (
      step: Step,
      i: number,
      ask = true,
    ): Promise<boolean> => {
      // The rollback entries that apply to this environment (at every level).
      const envRollback = filterRollbackByEnv(step.rollback ?? [], targetEnv);
      const stateSteps = executor.getState().steps;

      if (envRollback.length > 0) {
        // One key used to start the walk: `r` sits on the primary bar, and
        // the key after "any key: stop waiting" lands there. Preview and ask,
        // as [g] and the nearest-upstream rollback already do.
        console.log("\n    ↩  This step's rollback:");
        printRollbackPreview(rollbackPlan(step.rollback ?? [], step.variables));
        if (
          ask &&
          !(await askDefaultNo("    Run this step's rollback? [y/N]: "))
        ) {
          console.log('    ↩  Rollback not started — back at the step.');
          return false;
        }
        console.log('    🔄 Initiating rollback...');
        await runRollback(step.rollback ?? [], i, 'rollback', step.variables);
        return true;
      }

      // This step has no rollback applicable to this environment — offer the
      // nearest upstream step's rollback (needs chain first, else document
      // order; only completed steps qualify).
      const nearest = findNearestRollbackSource(
        stateSteps.map((s) => s.step),
        i,
        { graph: depGraph, isCandidate: stepIsCompleted, targetEnv },
      );
      if (!nearest) {
        console.log('    ℹ️  No rollback defined for this step.');
        return false;
      }
      const sourceStep = stateSteps[nearest.stepIndex].step;
      const label = flatSteps[nearest.stepIndex].label;
      console.log('\n    This step has no rollback.');
      printRollbackPreview(
        rollbackPlan(sourceStep.rollback ?? [], sourceStep.variables),
      );
      const ans = (
        await question(
          `    Nearest rollback comes from step [${label}] "${sourceStep.name}" — run it? [y/N]: `,
        )
      )
        .trim()
        .toLowerCase();
      if (ans === 'y' || ans === 'yes') {
        await runRollback(
          sourceStep.rollback ?? [],
          i,
          'nearest',
          sourceStep.variables,
        );
        return true;
      }
      console.log('    ↩  Rollback not started — back at the step.');
      return false;
    };

    // Jump to the global rollback: build the consolidated recovery from the
    // explicit operation.rollback plan plus (when aggregate_step_rollbacks is
    // on) every COMPLETED step's own rollback in reverse order, preview it,
    // confirm, run it, then abort the operation (a full rollback ends forward
    // progress). Returns true when the operation was aborted.
    const doGlobalRollback = async (i: number): Promise<boolean> => {
      const completed = executor
        .getState()
        .steps.filter((s) => s.status === 'completed')
        .map((s) => s.step);
      const rbSteps = buildEffectiveRollback(operation.rollback, completed);
      if (filterRollbackByEnv(rbSteps, targetEnv).length === 0) {
        console.log(
          '    ℹ️  Nothing to roll back globally (no rollback plan and no completed steps with rollback).',
        );
        return false;
      }

      console.log(
        '\n    🔄 Global rollback will run the following (reverse order):',
      );
      printRollbackPreview(rollbackPlan(rbSteps));

      if (
        !(await confirmKey(
          '\n    Run global rollback and abort the operation? [y/N]: ',
        ))
      ) {
        console.log('    ↩  Global rollback cancelled.');
        return false;
      }

      console.log('    🔄 Running global rollback...');
      await runRollback(rbSteps, i, 'global');
      // A rejected approval inside it already stopped the run.
      if (stoppedByRejection) return true;

      executor.cancel();
      console.log('\n⛔ Operation aborted after global rollback.');
      return true;
    };

    // Copy a command to the clipboard and report the outcome. `indent` matches
    // the surrounding prompt's left margin (the failure prompt nests deeper
    // than the action prompts).
    const copyCommand = async (cmd: string, indent = '  '): Promise<void> => {
      const ok = await copyToClipboard(cmd);
      console.log(
        ok
          ? `${indent}✅ Copied to clipboard!`
          : `${indent}⚠️  Clipboard unavailable`,
      );
    };

    // Shared "what now?" prompt for a failed `expect` assertion — used by both
    // the automatic verify path and manual-step `[v] verify`. Records an
    // override (with reason) in the audit log when chosen; leaves rollback/stop
    // handling (which differ by call site — loop continue/break vs. a void
    // return) to the caller.
    //
    // Enter never ends the run (operators read ↵ as "done/advance"
    // everywhere else): in `[v]` it goes back to the step bar, and where the
    // caller would stop the run (`quitKey`) only `q` does.
    const promptAssertFailureAction = async (
      site: StepSite,
      opts?: {
        allowReVerify?: boolean;
        allowMore?: boolean;
        // When set, offer `c=copy command` so the operator can re-copy the
        // (already ${VAR}-resolved) command and re-run it after a failed check.
        commandToCopy?: string;
        // Sidecar with a pane: `y=re-run` pastes the command again, presses
        // the guarded Enter and re-verifies — the one-key path for a check
        // that waits on a state change (an environment still "Launching").
        allowRerun?: boolean;
        // The pane is not back at its prompt (paneLooksBusy): the output is
        // not final, so lead with `v` and title it as "still running", not
        // as a failure. `y=re-run` is withheld — a paste would land in the
        // running program.
        stillRunning?: () => boolean;
        // The caller stops the whole run on 'stop': ask for `q`, not Enter.
        quitKey?: boolean;
      },
    ): Promise<
      'override' | 'rollback' | 'stop' | 'reverify' | 'more' | 'rerun'
    > => {
      // Loop so copying the command re-renders the prompt rather than
      // consuming the operator's choice — copy is not a terminal action.
      while (true) {
        const running = opts?.stillRunning?.() ?? false;
        const allowRerun = !!opts?.allowRerun && !running;
        // Single key, like the action bar: each choice fires on press.
        // A rollback entry has no rollback of its own.
        const canRollback = !site.context;
        const keys = new Set(canRollback ? ['o', 'r'] : ['o']);
        if (opts?.commandToCopy) keys.add('c');
        if (opts?.allowMore) keys.add('m');
        if (opts?.allowReVerify) keys.add('v');
        if (allowRerun) keys.add('y');
        if (opts?.quitKey) keys.add('q');
        const reverify = opts?.allowReVerify ? ['v=re-verify'] : [];
        const labels = [
          ...(running ? reverify : []),
          ...(allowRerun ? ['y=re-run'] : []),
          'o=override with reason',
          ...(canRollback ? ['r=rollback'] : []),
          ...(opts?.commandToCopy ? ['c=copy command'] : []),
          ...(opts?.allowMore ? ['m=more'] : []),
          ...(running ? [] : reverify),
          opts?.quitKey ? 'q=stop the run' : 'Enter=back to step',
        ];
        const title = running
          ? '⏳ Command may still be running — output not final yet.'
          : '⚠️  Assertion failed.';
        const overrideAns = await readActionKey(
          keys,
          `    ${title} [${labels.join(' / ')}]: `,
        );
        const oc = overrideAns.trim().toLowerCase();
        if (allowRerun && (oc === 'y' || oc === 're-run' || oc === 'rerun'))
          return 'rerun';
        if (opts?.commandToCopy && (oc === 'c' || oc === 'copy')) {
          await copyCommand(opts.commandToCopy, '    ');
          continue;
        }
        if (oc === 'o' || oc === 'override') {
          const reason = (
            await question('    Reason for override (Enter = cancel): ')
          ).trim();
          // `o` then a stray Enter accepted a failed check with no reason.
          // An override is a decision the report must explain: no reason,
          // no override.
          if (!reason) {
            console.log('    ↩  No reason given — not overridden.');
            if (rlClosed) return 'stop';
            continue;
          }
          logger.emit({
            type: 'user_input',
            action: 'override',
            ...site.tag,
            actor: state.context.operator,
            reason,
          });
          console.log('    ⚠️  Override accepted.');
          return 'override';
        }
        if (canRollback && isRollback(oc)) return 'rollback';
        if (opts?.allowMore && (oc === 'm' || oc === 'more')) return 'more';
        if (
          opts?.allowReVerify &&
          (oc === 'v' || oc === 're-verify' || oc === 'reverify')
        )
          return 'reverify';
        if (opts?.quitKey && !isQuit(oc) && !rlClosed) {
          console.log(
            '    ℹ️  Enter does not stop the run here — press q to stop it, o to override.',
          );
          continue;
        }
        if (
          opts?.quitKey &&
          isQuit(oc) &&
          !(await abortGoesAhead(oc, site.context ? 'rollback' : 'run'))
        )
          continue;
        return 'stop';
      }
    };

    const promptAction = async (
      hints: Array<{ key: string; label: string }>,
      commandToCopy?: string,
      keys?: ReadonlySet<string>,
    ): Promise<string> => {
      console.log(`\n${renderKeyHints(hints)}`);
      const ans = await readActionKey(keys);
      const choice = ans.trim().toLowerCase();
      if (commandToCopy && (choice === 'c' || choice === 'copy')) {
        await copyCommand(commandToCopy);
        return '';
      }
      return choice;
    };

    // [e] evidence. ONE prompt takes whatever the operator has: a bare Enter
    // captures the pane, a dragged/typed path attaches the file, a URL is
    // recorded as a link and anything else as text (a multi-line paste is one
    // answer). The kind is worked out by `classifyEvidenceInput`.
    // The clipboard as it was when the current step started. A Mac terminal
    // sends NOTHING for Cmd+V when the clipboard holds an image or a copied
    // file, so the [e] prompt cannot wait for a paste: it compares the
    // clipboard with this, and an image or file copied since is offered on a
    // bare Enter. TTY only; never slows a step (probed in the background).
    let clipboardAtStepStart: Promise<ClipboardProbe | undefined> =
      Promise.resolve(undefined);
    const lookAtClipboard = (): Promise<ClipboardProbe | undefined> => {
      if (!process.stdin.isTTY) return Promise.resolve(undefined);
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(undefined), 3000);
        timer.unref();
        probeClipboard()
          .catch(() => undefined)
          .then((probe) => {
            clearTimeout(timer);
            resolve(probe);
          });
      });
    };
    // An image, or a copied file that exists here.
    const attachable = (
      probe: ClipboardProbe | undefined,
    ): ClipboardProbe | undefined =>
      probe?.kind === 'image' ||
      (probe?.kind === 'file' && probe.path && existsSync(probe.path))
        ? probe
        : undefined;

    const captureEvidence = async (
      site: StepSite,
      evidenceConfig: Step['evidence'],
      captureSinceStepStart: () => string | undefined,
      // The pane's rendered screen — offered when nothing new was printed
      // since the step started: a "record the result" step usually follows
      // the step whose output it records, and that output is on screen.
      captureScreen?: () => string | undefined,
    ): Promise<void> => {
      const sinceStart = captureSinceStepStart();
      const screen =
        sinceStart !== undefined && !sinceStart.trim()
          ? captureScreen?.()
          : undefined;
      const fromScreen = !!screen?.trim();
      const captured = fromScreen ? screen : sinceStart;
      const captureLabel = fromScreen
        ? 'capture the pane screen (no new output this step)'
        : 'capture pane output since step start';

      const [clipBefore, clipAtOpen] = await Promise.all([
        clipboardAtStepStart,
        lookAtClipboard(),
      ]);
      const onClipboard = attachable(clipAtOpen);
      console.log(
        `\n${evidencePromptLines({
          wanted: wantedEvidenceTypes(evidenceConfig),
          captureLabel: captured !== undefined ? captureLabel : undefined,
          clipboard: onClipboard && {
            kind: onClipboard.kind as 'image' | 'file',
            fresh: !!attachable(copiedSince(clipBefore, clipAtOpen)),
            name: onClipboard.path ? basename(onClipboard.path) : undefined,
          },
        }).join('\n')}`,
      );
      const answer = await readMultiline('    Evidence > ', {
        clipboardKey: true,
      });
      if (answer === undefined) {
        console.log('    ↩ Cancelled — no evidence recorded.');
        return;
      }

      // The old two-step menu (`f` then a path, `t` then text) still works.
      const word = answer.trim().toLowerCase();
      const isClipboardKey =
        answer === CLIPBOARD_KEY || word === 'v' || word === 'clipboard';
      // ↵ alone: an image or file copied since the step started (looked at
      // again now: it may have been copied after [e] opened, then Cmd+V sent
      // nothing). Ctrl+V / v: a copied FILE is attached as that file; reading
      // it as an image would record the file's icon.
      const clipNow =
        word === '' || isClipboardKey ? await lookAtClipboard() : undefined;
      const fromClipboard = isClipboardKey
        ? clipNow?.kind === 'file'
          ? attachable(clipNow)
          : undefined
        : word === ''
          ? attachable(copiedSince(clipBefore, clipNow))
          : undefined;
      // Taken once: a second [e] does not offer the same copy again.
      if (isClipboardKey || fromClipboard)
        clipboardAtStepStart = Promise.resolve(clipNow);
      let input: EvidenceInput | { kind: 'clipboard' };
      if (fromClipboard) {
        input =
          fromClipboard.kind === 'file' && fromClipboard.path
            ? { kind: 'file', path: fromClipboard.path }
            : { kind: 'clipboard' };
      } else if (word === 'f' || word === 'file') {
        const rawPath = await question(
          '    Path (drag & drop into terminal): ',
        );
        const path = resolveDroppedPath(rawPath);
        input =
          path && existsSync(path)
            ? { kind: 'file', path }
            : { kind: 'missing_file', path: rawPath.trim() };
      } else if (word === 't' || word === 'text') {
        const typed = await readMultiline('    Text > ');
        if (typed === undefined) {
          console.log('    ↩ Cancelled — no evidence recorded.');
          return;
        }
        input = typed.trim()
          ? { kind: 'text', text: typed.trimEnd() }
          : { kind: 'empty' };
      } else if (word === 'l' || word === 'link') {
        const url = (await question('    URL: ')).trim();
        if (!isEvidenceUrl(url)) {
          console.log(
            '    ⚠️  Not an http(s) URL — nothing recorded. Press [e] and paste it as text if that is what you meant.',
          );
          return;
        }
        input = { kind: 'link', url };
      } else if (isClipboardKey) {
        input = { kind: 'clipboard' };
      } else if (word === 'capture') {
        input = { kind: 'empty' };
      } else {
        input = classifyEvidenceInput(answer);
      }

      let evidenceType: EvidenceType = 'command_output';
      let content = '';
      let filename: string | undefined;
      let storedPath: string | undefined;
      let size = 0;
      let automatic = false;
      let source: string | undefined;
      const id = randomUUID();

      switch (input.kind) {
        case 'empty': {
          // Clean like the verify evidence: the raw pipe slice carries ANSI
          // colours and cursor moves that would show up as junk in the record.
          const text =
            captured !== undefined ? cleanTerminalOutput(captured).trim() : '';
          if (!text) {
            console.log(
              captured !== undefined
                ? '    ⚠️  Nothing in this pane to capture — press [e] again and give a file, a URL or text.'
                : '    ⚠️  Nothing entered — no evidence recorded.',
            );
            return;
          }
          console.log(`\n${renderCodeBlock(text)}`);
          content = text;
          automatic = true;
          break;
        }
        case 'missing_file':
          console.log(`    ⚠️  File not found: ${input.path}`);
          return;
        case 'file': {
          filename = basename(input.path);
          evidenceType = inferEvidenceTypeFromExtension(filename);
          // Beside report.md, so the report can link to it and the run
          // directory is complete on its own.
          storedPath = join(
            getRunEvidenceDir(operationFile, state.context.sessionId),
            storedEvidenceName(filename, id),
          );
          try {
            copyFileSync(input.path, storedPath);
            size = statSync(storedPath).size;
          } catch (err: any) {
            console.log(`    ⚠️  Could not read file: ${err.message}`);
            return;
          }
          break;
        }
        case 'clipboard': {
          // A terminal paste is text only: the image is fetched from the OS
          // clipboard by a helper program, straight into the run directory.
          filename = 'clipboard.png';
          evidenceType = 'screenshot';
          storedPath = join(
            getRunEvidenceDir(operationFile, state.context.sessionId),
            storedEvidenceName(filename, id),
          );
          const image = readClipboardImage(storedPath);
          if (image.ok === false) {
            console.log(`    ⚠️  No image taken: ${image.reason}.`);
            return;
          }
          size = image.bytes;
          source = 'clipboard';
          break;
        }
        case 'link':
          evidenceType = 'link';
          content = input.url;
          break;
        case 'text':
          evidenceType = 'text';
          content = input.text;
          break;
      }

      if (!storedPath) size = Buffer.byteLength(content, 'utf-8');
      if (size > MAX_PASTED_EVIDENCE_BYTES && !storedPath) {
        console.log(
          '    ⚠️  Pasted content exceeds 10 MB — attach it as a file instead.',
        );
        return;
      }

      const lineCount = content.split('\n').length;
      const what =
        source === 'clipboard'
          ? `screenshot from the clipboard, ${Math.ceil(size / 1024)} KB`
          : storedPath
            ? `${evidenceType} ${filename}`
            : evidenceType === 'link'
              ? `link ${content}`
              : automatic
                ? `pane output, ${lineCount} line${lineCount === 1 ? '' : 's'}`
                : `text, ${lineCount} line${lineCount === 1 ? '' : 's'}`;
      console.log(`    Recording ${what}`);
      const description =
        (await question('    Description (optional, ↵ to skip): ')).trim() ||
        undefined;

      const format =
        evidenceType === 'link'
          ? 'text/uri-list'
          : detectMimeType(evidenceType, content, filename);

      // A file's bytes live on disk in the run's evidence directory (copied
      // above) — reference that path rather than duplicating the content
      // into the persisted session.
      const item: EvidenceItem = {
        id,
        step_id: site.key,
        type: evidenceType,
        content: storedPath ?? content,
        filename,
        timestamp: new Date(),
        operator: state.context.operator,
        automatic,
        validated: false,
        metadata: {
          size,
          format,
          source:
            source ?? (automatic ? 'tmux' : storedPath ? 'file' : 'manual'),
          ...(storedPath ? { original_path: storedPath } : {}),
        },
        description,
      };

      sessionManager.addEvidence(state.context.sessionId, item);

      logger.emit({
        type: 'evidence_captured',
        ...site.tag,
        evidence_id: item.id,
        evidence_type: evidenceType,
        automatic,
        description,
        ...(storedPath ? { filename, path: storedPath } : { content }),
      });

      console.log(
        `    📎 Evidence recorded: ${what}${storedPath ? ` → ${storedPath}` : ''}`,
      );
      const mismatch = evidenceTypeMismatch(evidenceConfig, evidenceType);
      if (mismatch) console.log(`    ℹ️  ${mismatch}`);
    };

    const stepEvidence = (site: StepSite): EvidenceItem[] =>
      (
        sessionManager.getSession(state.context.sessionId)?.evidence ?? []
      ).filter((e) => e.step_id === site.key);

    // Whether step i requires evidence, none has been captured yet, and
    // enforcement is enabled (default on; --no-require-evidence disables it).
    const needsEvidenceGate = (site: StepSite, s: Step): boolean =>
      requireEvidence &&
      !!s.evidence?.required &&
      stepEvidence(site).length === 0;

    // Remove a previously captured evidence item from the current step — lists
    // the step's evidence, lets the operator pick one, and deletes any copied
    // file from the session's evidence directory along with the session record.
    const removeStepEvidence = async (site: StepSite): Promise<void> => {
      const items = stepEvidence(site);
      if (items.length === 0) {
        console.log('    ⚠️  No evidence captured for this step yet.');
        return;
      }

      console.log('\n    Captured evidence for this step:');
      items.forEach((item, idx) => {
        const label = item.description
          ? `${item.type} — ${item.description}`
          : item.type;
        const location = item.metadata.original_path
          ? ` (${item.metadata.original_path})`
          : '';
        console.log(`      ${idx + 1}) ${label}${location}`);
      });

      const ans = (
        await question('    Remove which? [number / Enter=cancel]: ')
      ).trim();
      if (!ans) return;

      const choice = Number.parseInt(ans, 10);
      if (!Number.isInteger(choice) || choice < 1 || choice > items.length) {
        console.log('    ⚠️  Invalid selection.');
        return;
      }

      const target = items[choice - 1];
      const removed = sessionManager.removeEvidence(
        state.context.sessionId,
        target.id,
      );
      if (!removed) return;

      // Only delete files that live directly inside this session's evidence
      // directory — never touch the operator's original source file. Compare
      // parent directories rather than a string prefix so trailing slashes or
      // relative segments can't produce a false match.
      // (Runs made before evidence moved beside the report kept it under
      // ~/.samaritan/sessions/<id>/evidence.)
      const evidenceDirs = [
        getRunEvidenceDir(operationFile, state.context.sessionId),
        getSessionEvidenceDir(state.context.sessionId),
      ];
      if (
        removed.metadata.original_path &&
        evidenceDirs.includes(dirname(removed.metadata.original_path)) &&
        existsSync(removed.metadata.original_path)
      ) {
        try {
          unlinkSync(removed.metadata.original_path);
        } catch {
          // best-effort cleanup
        }
      }

      logger.emit({
        type: 'evidence_removed',
        ...site.tag,
        evidence_id: removed.id,
        evidence_type: removed.type,
        description: removed.description,
      });

      console.log('    🗑️  Evidence removed.');
    };

    // Verify pane output already produced by a manual step against `step.expect`
    // — without sending a command (the operator runs it themselves). Renders
    // the full checklist + highlighted output (PASS or FAIL); on FAIL offers
    // a single-key menu to override/rollback/stop, re-verify (re-capture and
    // re-assert), or show the full (non-truncated) output.
    // Steps whose passing verify already auto-captured evidence — so repeated
    // [v] presses don't record duplicate command_output items.
    const autoVerifiedSteps = new Set<string>();

    // Close the loop between expect and evidence: a PASSING [v] verify records
    // the verified pane output as command_output evidence (once per step), so
    // the output you checked also becomes the output you keep.
    const captureVerifiedEvidence = (
      site: StepSite,
      output: string,
      captureScreen?: () => string | undefined,
    ): void => {
      if (autoVerifiedSteps.has(site.key) || !output.trim()) return;
      autoVerifiedSteps.add(site.key);

      // Prefer the pane's rendered SCREEN (capture-pane -p -J) over the raw
      // pipe-pane slice used for assertion: the screen is clean text with no
      // ANSI/cursor-move/redraw noise, so the report reads well. Fall back to a
      // cleaned copy of the raw slice when the backend can't produce a screen.
      const screen = captureScreen?.();
      const evidenceOutput = (screen ?? cleanTerminalOutput(output)).trim();
      if (!evidenceOutput) return;

      const item = buildVerifiedEvidenceItem(
        site.key,
        evidenceOutput,
        state.context.operator,
      );

      sessionManager.addEvidence(state.context.sessionId, item);
      logger.emit({
        type: 'evidence_captured',
        ...site.tag,
        evidence_id: item.id,
        evidence_type: 'command_output',
        automatic: true,
        description: item.description,
        content: evidenceOutput,
      });
      console.log('    📎 Verified output captured as evidence.');
    };

    const verifyManualOutput = async (
      step: Step,
      site: StepSite,
      captureSinceStepStart: () => string | undefined,
      // ${VAR}-resolved copy of step.expect, used only for rendering the
      // checklist so it matches the "Expected:" line. The assertion itself
      // still runs through controller.verifyOutput (sessionState interpolation).
      displayExpect: ExpectConfig | ExpectConfig[] | string | undefined,
      // ${VAR}-resolved command, offered as `c=copy command` on a failed check
      // so the operator can re-copy and re-run it.
      commandToCopy?: string,
      // Captures the pane's rendered screen for the auto-recorded evidence, so
      // the report keeps clean output instead of the raw pipe-pane slice.
      captureScreen?: () => string | undefined,
      // Reads the pane's current prompt line so the trailing prompt is
      // stripped exactly before line-based checks (see stripTrailingPrompt).
      readPromptLine?: () => string | undefined,
      // Sidecar with a pane: paste + guarded Enter + wait, again. True when
      // the command ran to the end (verify again); false = back to the bar.
      rerun?: () => Promise<boolean>,
      // True while the pane is not back at the prompt this step's command
      // was pasted at (paneLooksBusy) — a failed check is then "not final".
      paneBusy?: () => boolean,
    ): Promise<void> => {
      if (!step.expect) return;

      let expand = false;

      while (true) {
        const output = captureSinceStepStart();
        if (output === undefined || !controller) {
          console.log(
            '    ⚠️  Verify requires an attached capture — press [t] to attach a tmux pane.',
          );
          return;
        }

        if (!output.trim()) {
          console.log(
            '    ℹ️  Nothing captured from the pane since this step started — run the command there first, then [v].',
          );
        }
        console.log('    🔍 Checking expected output...');
        const { assertResult, detailed } = controller.verifyOutput(
          step,
          site.tag.step,
          output,
          commandToCopy,
          readPromptLine?.(),
          rollbackTagOf(site),
        );

        if (!assertResult || !detailed) return;
        verifyResults.set(site.key, assertResult.pass);
        outputRecorded = true;

        console.log(
          renderVerifyOutcome(detailed, displayExpect ?? step.expect, {
            expand,
          }),
        );

        if (assertResult.pass) {
          captureVerifiedEvidence(site, output, captureScreen);
          verifyPassedStep = site.key;
          console.log(
            advanceOnPass
              ? '    ✅ Verify passed.'
              : '    ✅ Verify passed. The step is not done yet: ↵ completes it ([v] re-checks).',
          );
          return;
        }

        // A `$NAME` still in a failing check survived interpolation, so it is
        // not an operation variable and was compared as literal text.
        const literalShellVars = [
          ...new Set(
            detailed.checks
              .filter((c) => !c.pass)
              .flatMap((c) => findShellVarRefs(c.needle ?? c.expected)),
          ),
        ];
        if (literalShellVars.length > 0) {
          console.log(
            `    ℹ️  ${literalShellVars.map((n) => `$${n}`).join(', ')} compared literally — expect does not expand shell variables; use \${VAR} with a variables:/--var value.`,
          );
        }

        const action = await promptAssertFailureAction(site, {
          allowReVerify: true,
          allowMore: !expand,
          commandToCopy,
          allowRerun: !!rerun,
          stillRunning: paneBusy,
        });
        if (action === 'rerun' && rerun) {
          expand = false;
          if (await rerun()) continue;
          return;
        }
        if (action === 'more') {
          expand = true;
          continue;
        }
        if (action === 'reverify') {
          expand = false;
          continue;
        }
        if (action === 'rollback' && !site.context) {
          await doRollback(step, site.index);
        } else if (action === 'stop') {
          // Back to the step bar — the run goes on; the step is not done.
          console.log('    ↩  Back to the step — not marked done.');
        }
        return;
      }
    };

    // Finalize the run exactly once: close readline + logger, write the
    // structured step log and the human-readable report. Shared by the normal
    // `finally` and the Ctrl+C handler (which process.exit()s, bypassing the
    // finally) so both paths leave the same durable record.
    let finalized = false;
    const finalizeRun = (): void => {
      if (finalized) return;
      finalized = true;
      rl.close();
      if (!process.stdin.destroyed) process.stdin.unref();
      const finalState = executor.getState();
      const endStatus =
        finalState.status === 'cancelled'
          ? 'cancelled'
          : finalState.failedSteps > 0
            ? 'failed'
            : finalState.waitingSteps > 0
              ? 'paused'
              : 'completed';
      logger.close({
        status: endStatus,
        steps_completed: finalState.completedSteps,
      });
      try {
        const events = readEvents(logger.path);
        const folded = foldEvents(events);
        sessionManager.updateStepLog(state.context.sessionId, folded.steps);
        const reportPath = getRunReportPath(
          operationFile,
          state.context.sessionId,
        );
        writeFileSync(
          reportPath,
          renderReport(events, folded, dirname(reportPath)),
          'utf-8',
        );
        console.log(`📄 Report: ${reportPath}`);
      } catch {
        // reporting is best-effort
      }
    };

    // Ctrl+C must SAVE like `abort`/`[q]`, not hard-quit unsaved. Cancel the
    // executor, finalize the run record, persist the session as `paused`, and
    // print the resume hint — the same outcome as the cancelled→pause bridge in
    // execute(). Registered on both process (raw-mode reader re-raises SIGINT)
    // and the readline interface (Ctrl+C at a question() prompt). Guarded so a
    // double-signal doesn't double-print.
    let aborting = false;
    const onAbortSignal = (): void => {
      if (aborting) return;
      aborting = true;
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {
          // best effort — terminal may already be restored
        }
      }
      process.stdout.write('^C\n');
      executor.cancel();
      finalizeRun();
      sessionManager.pauseSession(state.context.sessionId);
      console.log('\n⏸️  Run aborted — progress saved.');
      console.log(
        `\n💡 Resume this session:\n   samaritan resume ${state.context.sessionId}`,
      );
      console.log('   List saved sessions:   samaritan sessions');
      process.exit(130);
    };
    process.on('SIGINT', onAbortSignal);
    rl.on('SIGINT', onAbortSignal);

    // The step numbers of one walked list (the run's steps, or a rollback's
    // entries): ONE number per step, the manual's label (`flat[k].label`).
    // Every picker, message, event note and the report use it via `ref`.
    const makeStepNav = (
      flat: FlatStep[],
      noun: string,
      siteOf: (k: number) => StepSite,
    ) => {
      const pickableSteps = toPositioned(flat);
      const ref = (k: number): string => stepRef(pickableSteps, k, noun);
      const labelOf = (k: number): string =>
        pickableSteps[k]?.label ?? String(k + 1);

      // The [b] / [j] / completion-rollback step picker. The answer is a
      // number, an id, or part of a name/id: several matches narrow the list
      // to them and ask again, a miss asks again, Enter cancels. Re-asking is
      // TTY-only: piped stdin gets one answer (readline batch gotcha).
      const pickStep = async (
        title: string,
        allowed: number[],
        statusOf?: (k: number) => string | undefined,
      ): Promise<number | undefined> => {
        let offered = allowed;
        console.log(`\n    ${title}`);
        for (const row of renderStepPickerRows(
          pickableSteps,
          offered,
          statusOf,
        ))
          console.log(row);
        for (;;) {
          const ans = (await question(STEP_PICK_PROMPT)).trim();
          if (!ans) {
            console.log('    ↩  Cancelled.');
            return undefined;
          }
          const pick = resolveStepPick(ans, pickableSteps, offered);
          if (!('error' in pick)) return pick.index;
          if (pick.matches) {
            offered = pick.matches;
            console.log(`    🔎 ${pick.matches.length} steps match "${ans}":`);
            for (const row of renderStepPickerRows(
              pickableSteps,
              offered,
              statusOf,
            ))
              console.log(row);
          } else {
            console.log(`    ⚠️  ${pick.error}`);
          }
          if (!process.stdin.isTTY || rlClosed) return undefined;
        }
      };

      // Record a step as skipped in the black box so the report/step_log shows
      // it (StepRecord.status 'skipped'). Used by [j] jump and run --from-step.
      // A rollback entry also ends with its `rollback_step` (the envelope).
      // `reason`: skipped by its `if:` / `ask_if:` (never by the operator).
      const logSkip = (k: number, reason?: string): void => {
        const site = siteOf(k);
        if (reason) conditionSkipped.add(site.key);
        else conditionSkipped.delete(site.key);
        logger.emit({
          type: 'step_skip',
          ...site.tag,
          label: labelOf(k),
          name: flat[k].step.name,
          ...(reason ? { reason } : {}),
          // A rollback entry skipped by its condition is never started: its
          // record still says what was not run.
          ...(reason && site.context ? skippedEntryWhat(flat[k].step) : {}),
        });
        if (site.context && !isSectionHeading(flat[k].step))
          logger.emit({
            type: 'rollback_step',
            ...site.tag,
            outcome: 'skipped',
            ...(reason ? { reason } : {}),
            actor: state.context.operator,
          });
      };
      return { ref, labelOf, pickStep, logSkip };
    };

    // Set when an approval is rejected, in the run or in a rollback walked
    // from it: the run stops there (fail closed) and is saved, so `resume`
    // asks for the approval again. Nothing after the rejected step runs.
    let stoppedByRejection: string | undefined;
    const stopForRejection = (site: StepSite, what: string): void => {
      stoppedByRejection = what;
      logger.emit({
        type: 'run_stopped',
        reason: 'approval_rejected',
        ...site.tag,
        actor: state.context.operator,
      });
      if (site.context)
        logger.emit({
          type: 'rollback_step',
          ...site.tag,
          outcome: 'rejected',
          actor: state.context.operator,
        });
      // The RUN's executor: a rejection inside a rollback stops the run too.
      executor.cancel();
      persistProgress();
      console.log(
        `\n⛔ Approval rejected at ${what}${site.context ? ' (in a rollback)' : ''} — the run stops here; nothing after it runs.`,
      );
      console.log(
        site.context
          ? '   Once it is approved, resume this session: the run is back at the step the rollback started from, and the rollback can be run again.'
          : '   Once it is approved, resume this session: the approval is asked again.',
      );
    };

    // The latest verify result per step / rollback entry (site key), for the
    // `verified` field of a rollback entry's `rollback_step`.
    const verifyResults = new Map<string, boolean>();

    // ONE loop for everything the operator walks: the run's steps, and each
    // rollback's entries ([r], nearest-upstream, [g]). A rollback entry gets
    // what a step gets (approval, evidence, verify, confirm, [p]/[y]/[!],
    // [b]/[j], --pic focus, needs, sub-step labels) because it IS walked as a
    // step; its events carry the rollback's context (StepSite) so they fold
    // into the rollback record. There is no rollback of a rollback.
    const walkSteps = async (track: StepTrack): Promise<WalkEnd> => {
      // The walked list's executor, steps, graph and progress-save shadow
      // the run's: for the forward walk they ARE the run's.
      const { executor, flat: flatSteps, depGraph } = track;
      const persistProgress = track.persist;
      const inRollback = !!track.context;
      const noun = inRollback ? 'Rollback' : 'Step';
      const stepIsCompleted = (idx: number): boolean =>
        executor.getState().steps[idx]?.status === 'completed';
      const steps = executor.getState().steps;
      const { ref, labelOf, pickStep, logSkip } = makeStepNav(
        flatSteps,
        noun,
        track.site,
      );
      let end: WalkEnd = 'done';

      // In a rollback, `q` (or `a`, the old rollback key) aborts the
      // rollback, not the run.
      const barKeys = inRollback
        ? new Set([...IMMEDIATE_ACTION_CHARS, 'a'])
        : IMMEDIATE_ACTION_CHARS;
      const isQuitHere = (c: string): boolean =>
        isQuit(c) || (inRollback && (c === 'a' || c === 'abort'));
      // What a `q` here ends (the abort question names it).
      const walkKind: AbortTarget = inRollback ? 'rollback' : 'run';
      const quitMenuItem = {
        key: 'q',
        label: inRollback ? 'abort rollback' : 'quit',
      };
      const rollbackMenuItems = inRollback
        ? []
        : [{ key: 'r', label: 'rollback' }, ...globalRollbackMenuItem];
      // `r` / `g` on a rollback entry: refused, the bar asks again.
      const rollbackRefused = (c: string): boolean => {
        if (!inRollback || !(isRollback(c) || isGlobalRollback(c)))
          return false;
        console.log(
          '    ⚠️  This is a rollback entry: a rollback has no rollback of its own. q aborts the rollback.',
        );
        return true;
      };
      // promptAction for a bar that is asked once: a refused key asks again,
      // and so does a single-letter abort the operator did not confirm.
      // `r` / `g` run here: the choice comes back only once a rollback ran
      // (then the run moves on, as before). Declined, or nothing to roll
      // back, asks again: it used to move on to the next step unrun.
      const promptBarAction = async (
        hints: Array<{ key: string; label: string }>,
        commandToCopy: string | undefined,
        step: Step,
        i: number,
      ): Promise<string> => {
        for (;;) {
          const choice = await promptAction(hints, commandToCopy);
          if (rollbackRefused(choice)) continue;
          if (isQuitHere(choice) && !(await abortGoesAhead(choice, walkKind)))
            continue;
          if (isGlobalRollback(choice) && !(await doGlobalRollback(i)))
            continue;
          if (isRollback(choice) && !(await doRollback(step, i))) continue;
          return choice;
        }
      };
      const abortWalk = (k: number): void => {
        if (inRollback)
          logger.emit({
            type: 'rollback_step',
            ...track.site(k).tag,
            outcome: 'aborted',
            actor: state.context.operator,
          });
        executor.cancel();
        console.log(
          inRollback
            ? '\n    ⛔ Rollback aborted by operator.'
            : '\n⛔ Execution aborted by operator.',
        );
      };
      // A step / entry is done. A rollback entry also ends with its
      // `rollback_step` (outcome + verify), the envelope reports read.
      const emitStepComplete = (s: StepSite): void => {
        logger.emit({ type: 'step_complete', ...s.tag });
        if (s.context && !isSectionHeading(flatSteps[s.index].step)) {
          const verified = verifyResults.get(s.key);
          logger.emit({
            type: 'rollback_step',
            ...s.tag,
            outcome: 'executed',
            actor: state.context.operator,
            ...(verified !== undefined ? { verified } : {}),
          });
        }
      };

      // A condition that does not hold skips the step AND, for a section
      // (a step with sub-steps), everything under it. Returns the last flat
      // index skipped, so the loop continues after it.
      // A rollback entry's `if:` reads the entries of its own list: the one
      // just before (section headings are not work) and earlier ones by id.
      const walkStatus = (k: number): string =>
        statusForCondition(executor.getState().steps[k].status);
      const isEntry = (k: number): boolean =>
        !flatSteps[k].filteredByEnv && !isSectionHeading(flatSteps[k].step);
      const previousEntryStatus = (i: number): string | undefined => {
        for (let k = i - 1; k >= 0; k--) if (isEntry(k)) return walkStatus(k);
        return undefined;
      };
      const earlierEntryStatus = (
        i: number,
        id: string,
      ): string | undefined => {
        for (let k = i - 1; k >= 0; k--)
          if (flatSteps[k].step.id === id) return walkStatus(k);
        return undefined;
      };
      const skipForCondition = (i: number, reason: string): number => {
        executor.skipStep(i);
        logSkip(i, reason);
        const prefix = `${labelOf(i)}.`;
        let last = i;
        for (
          let k = i + 1;
          k < flatSteps.length && flatSteps[k].label.startsWith(prefix);
          k++
        ) {
          last = k;
          if (flatSteps[k].filteredByEnv) continue;
          executor.skipStep(k);
          logSkip(k, `section ${ref(i)} skipped`);
        }
        persistProgress();
        return last;
      };

      // run --from-step marks steps before the start index as skipped in the
      // executor BEFORE this loop runs (which never visits them). Log those
      // skips up front so they appear in the report. Resume marks prior steps
      // 'completed' instead, so this only fires for a startup jump.
      const startIndex = executor.getState().currentStepIndex;
      for (let k = 0; k < startIndex && !inRollback; k++) {
        // Env-filtered steps were auto-skipped silently — exclude them from
        // the report's initial skip list to keep the log clean.
        // One its condition skipped before a resume is logged, with why.
        if (
          steps[k].status === 'skipped' &&
          !flatSteps[k].filteredByEnv &&
          !conditionSkipped.has(track.site(k).key)
        )
          logSkip(k);
      }

      // Where to come back to once the step being run out of order is done:
      // [b] → "re-run only" (#117) and a `needs` prerequisite run before the
      // step that needs it. The steps in between keep their status. A stack
      // (innermost last), recorded on every navigation event so `resume`
      // comes back too (`pendingReturns`).
      const returns: ReturnFrame[] = [...(track.returns ?? [])];
      const returnStack = (): ReturnFrame[] => returns.map((f) => ({ ...f }));
      // A step that needs others → the prerequisites already run for it in
      // this detour (each is offered once, so a skipped one cannot bounce
      // the loop back forever).
      const prerequisitesRun = new Map<number, number[]>();
      // A prerequisite being run → the step that needs it (report note).
      const prerequisiteOf = new Map<number, number>();
      // Resumed in the middle of a detour: the step waiting for its needs
      // still says which ran first (the prerequisite's own note is in the
      // record already).
      for (const f of returns)
        if (f.needs)
          prerequisitesRun.set(
            f.to,
            prerequisitesGoneTo(readLoggedEvents(), f.to),
          );

      stepLoop: for (let i = startIndex; i < steps.length; i++) {
        // An approval rejected here, or in a rollback walked from here,
        // stops the run (fail closed): nothing after it runs.
        if (stoppedByRejection) {
          end = 'rejected';
          break;
        }
        // A paste armed for [y] never carries over to another step (or back
        // to this one via [b]).
        armedEnter = undefined;
        // Wait until the loop has moved PAST the step run out of order (done,
        // skipped or rolled back), then go straight back. A return already
        // behind the loop (a [j] past it) is dropped.
        while (
          returns.length > 0 &&
          i > (returns.at(-1) as ReturnFrame).revisiting
        ) {
          const frame = returns.pop() as ReturnFrame;
          // Jumped past it: nothing to come back to.
          if (i > frame.to) continue;
          const back = frame.to;
          if (i === back) {
            // The step run out of order sat right before this one: the loop
            // is back already. Recorded, so `resume` has no return pending.
            logger.emit({
              type: 'user_input',
              action: 'rerun_return',
              ...track.site(back).tag,
              actor: state.context.operator,
              notes: `back at ${ref(back)}`,
              return_stack: returnStack(),
            });
            console.log(`\n    ↪  Back at ${ref(back)}.`);
            continue;
          }
          executor.returnToStep(back);
          persistProgress();
          logger.emit({
            type: 'user_input',
            action: 'rerun_return',
            ...track.site(back).tag,
            actor: state.context.operator,
            notes: `back at ${ref(back)}`,
            return_stack: returnStack(),
          });
          console.log(
            `\n    ↪  Back at ${ref(back)}. The steps in between keep their status.`,
          );
          i = back - 1;
          continue stepLoop;
        }
        const { step } = steps[i];
        const site = track.site(i);
        // Heading uses the single-env manual's dotted number (`Step 10.2`)
        // plus the flat progress position, so the sidecar maps 1:1 onto the
        // `generate manual --env` output the operator has open.
        const position = describeStepPosition(
          flatSteps.map((f) => ({ ...f, name: f.step.name })),
          i,
          noun,
        );
        const stepNum = position.heading;
        const typeLabel = step.type.toUpperCase();

        // Env-filtered steps: authored step numbers are preserved in flatSteps
        // even when a step is excluded by its `when` field.  Auto-skip silently
        // so the report only shows work that was relevant to this environment.
        if (flatSteps[i].filteredByEnv) {
          executor.skipStep(i);
          persistProgress();
          continue;
        }

        // Focus mode (`run --pic <name>`): auto-skip steps assigned to a
        // DIFFERENT operator so the focused operator only walks their own (and
        // shared, no-PIC) steps. Section-header parents are structural — never
        // filtered. Reuses the same skip plumbing as [j]/--from-step so the
        // step lands in the report as ⏭ (skipped). `--no-skip-others` keeps
        // other operators' steps visible (they're annotated below instead).
        if (
          focusPic &&
          skipOthers &&
          !isSectionHeading(step) &&
          !stepBelongsToFocus(step, focusPic)
        ) {
          console.log(`\n${DIVIDER}`);
          console.log(`${stepNum} ${typeLabel}: ${step.name}`);
          console.log(
            `    ⏭  Skipped (assigned to ${step.pic}; focus: ${focusPic})`,
          );
          executor.skipStep(i);
          logSkip(i);
          persistProgress();
          continue;
        }

        // `if:` — decided before anything about the step is offered (its
        // needs, its command). False → skipped with the expression and the
        // values it read as the recorded reason. In a rollback, `success()`
        // reads the entry just before and `steps.<id>` an earlier entry of
        // this list, else a forward step.
        const machine = evaluateIf(step.if, {
          previous: inRollback
            ? previousEntryStatus(i)
            : previousForwardStatus(i),
          stepStatus: inRollback
            ? (id) => earlierEntryStatus(i, id) ?? forwardStatusById(id)
            : forwardStatusById,
          variable: (name) => conditionVars(step.variables)[name],
        });
        if (!machine.run) {
          console.log(`\n${DIVIDER}`);
          console.log(`${stepNum} ${typeLabel}: ${step.name}`);
          console.log(`    ⏭  Skipped — condition not met: ${machine.reason}`);
          i = skipForCondition(i, machine.reason);
          continue;
        }

        // `needs`: a prerequisite this run has not completed (skipped by [j]
        // or --from-step, never reached, skipped by hand) is run first, then
        // the loop comes back here. Run-once: a completed prerequisite is
        // never run again, so a value it recorded stays the one it recorded.
        // Skipped ≠ completed. The operator may start anyway ([y]).
        let needsNote: { action: string; notes: string } | undefined;
        // A sub-step its own condition left out is no gap in the section
        // needed; one `needs` names itself is.
        const needIsMet = (k: number): boolean =>
          stepIsCompleted(k) ||
          (conditionSkipped.has(track.site(k).key) &&
            !depGraph.resolvedRefs[i].some((r) => r.targets.includes(k)));
        const missing = unmetNeeds(depGraph, i, needIsMet);
        if (missing.length > 0) {
          const alreadyRun = prerequisitesRun.get(i);
          const runnable = prerequisitesToRun(depGraph, i, needIsMet).filter(
            (k) => !flatSteps[k].filteredByEnv,
          );
          const next = runnable.find((k) => !alreadyRun?.includes(k));
          const missingLabels = missing
            .map((k) => `${ref(k)} (${steps[k].status})`)
            .join(', ');
          const goToPrerequisite = (target: number): void => {
            prerequisitesRun.set(i, [...(alreadyRun ?? []), target]);
            prerequisiteOf.set(target, i);
            returns.push({ to: i, revisiting: target, needs: true });
            executor.revisitStep(target);
            persistProgress();
            logger.emit({
              type: 'user_input',
              action: 'needs_goto',
              ...site.tag,
              target,
              actor: state.context.operator,
              notes: `running ${ref(target)} first (needed by ${ref(i)})`,
              return_stack: returnStack(),
            });
            console.log(
              `    ⛓  Running ${ref(target)} first. ${ref(i)} comes next.`,
            );
          };
          if (next !== undefined && alreadyRun) {
            // Back from one prerequisite with another still to run: the
            // operator already chose to run them first.
            console.log(`\n${DIVIDER}`);
            console.log(`${stepNum} ${typeLabel}: ${step.name}`);
            console.log(`    ⛓  Still needs: ${missingLabels}`);
            goToPrerequisite(next);
            i = next - 1;
            continue;
          }
          console.log(`\n${DIVIDER}`);
          console.log(`${stepNum} ${typeLabel}: ${step.name}`);
          console.log(`    ⛓  This step needs: ${missingLabels}`);
          const unreachable = missing.filter((k) => flatSteps[k].filteredByEnv);
          if (unreachable.length > 0)
            console.log(
              `    ⚠️  Not in this environment (when:): ${unreachable.map(ref).join(', ')}`,
            );
          const offer = next ?? runnable[0];
          let answer = '';
          if (rlClosed) {
            // stdin is gone: run what can run (once each), then go on.
            answer = next !== undefined ? '' : 'y';
          } else {
            for (;;) {
              answer = (
                await question(
                  offer !== undefined
                    ? `    Start anyway? [y=start without it / Enter=run ${ref(offer)} first, then come back]: `
                    : '    Start anyway? [y=start without it / q=quit]: ',
                )
              )
                .trim()
                .toLowerCase();
              if (
                isQuitHere(answer) &&
                !(await abortGoesAhead(answer, walkKind))
              )
                continue;
              if (
                offer !== undefined ||
                answer === 'y' ||
                answer === 'yes' ||
                isQuitHere(answer)
              )
                break;
              if (rlClosed) {
                answer = 'y';
                break;
              }
            }
          }
          if (isQuitHere(answer)) {
            abortWalk(i);
            break;
          }
          if (offer !== undefined && answer !== 'y' && answer !== 'yes') {
            goToPrerequisite(offer);
            i = offer - 1;
            continue;
          }
          needsNote = {
            action: 'needs_override',
            notes: `⚠️ Started without its needs: ${missingLabels}`,
          };
        } else if (prerequisitesRun.has(i)) {
          needsNote = {
            action: 'needs_satisfied',
            notes: `⛓ Its needs ran first: ${(prerequisitesRun.get(i) ?? []).map(ref).join(', ')}`,
          };
        }
        prerequisitesRun.delete(i);
        const neededBy = prerequisiteOf.get(i);
        prerequisiteOf.delete(i);
        if (neededBy !== undefined && !needsNote)
          needsNote = {
            action: 'needs_prerequisite',
            notes: `⛓ Run first: ${ref(neededBy)} needs it`,
          };

        const resolvedCommand = tryResolve(step.command, step.variables);
        // A script-only step has no inline command; its runnable action is
        // `bash <path>`. runnableCommand is what the operator can copy/paste
        // ([c]/[p]) and defaults to the inline command when present.
        const scriptRunHint = step.script
          ? tryResolve(`bash ${step.script}`, step.variables)
          : undefined;
        const runnableCommand = resolvedCommand ?? scriptRunHint;
        const resolvedInstruction = tryResolve(
          step.instruction,
          step.variables,
        );
        // Resolve ${VAR} in `expect` for DISPLAY (the "Expected:" line and the
        // verify checklist) via the same shared helper the manuals and mock-run
        // use — so the criteria the operator reads matches the resolved command
        // instead of leaking raw ${VAR}. The assertion path interpolates
        // separately (sessionState) inside controller.verifyOutput.
        const resolvedExpect = step.expect
          ? substituteExpectVars(
              step.expect,
              { ...getBuiltinVariables({ startTime: runStartedAt }), ...vars },
              step.variables,
            )
          : undefined;

        // `sessions` shows where the run is by the manual's number, also
        // when it is aborted before any step completes.
        if (!inRollback)
          sessionManager.setCurrentStepLabel(
            state.context.sessionId,
            labelOf(i),
          );

        // What is on the clipboard now: [e] offers what is copied after this.
        clipboardAtStepStart = lookAtClipboard();

        // Emit step_start for every step so the report can reconstruct the timeline
        logger.emit({
          type: 'step_start',
          ...site.tag,
          label: labelOf(i),
          name: step.name,
          pic: step.pic,
          reviewer: step.reviewer,
          // A rollback entry's record lists what it asked for, as the old
          // rollback record did (command, or its instruction).
          ...(inRollback
            ? {
                // The pane it is shown for (`tmux pane …:app.0`) when one
                // is attached, as the rollback record always said.
                session:
                  attachedPaneTarget(step.session ?? 'default') ??
                  step.session ??
                  'default',
                ...(runnableCommand
                  ? { command: runnableCommand }
                  : resolvedInstruction
                    ? { command: resolvedInstruction, instruction: true }
                    : {}),
                ...(isSectionHeading(step) ? { section: true } : {}),
              }
            : {}),
        });
        // What `needs` did on the way here, as a note on this step's record.
        if (needsNote)
          logger.emit({
            type: 'user_input',
            action: needsNote.action,
            ...site.tag,
            actor: state.context.operator,
            notes: needsNote.notes,
          });

        console.log(`\n${DIVIDER}`);
        console.log(`${stepNum} ${typeLabel}: ${step.name}`);
        if (position.parent) console.log(`    Section  : ${position.parent}`);
        const returnFrame = returns.at(-1);
        console.log(
          returnFrame && i === returnFrame.revisiting
            ? returnFrame.needs
              ? `    Next     : back to ${ref(returnFrame.to)} (it needs this step)`
              : returnFrame.inserted
                ? `    Next     : back to ${ref(returnFrame.to)} (new in the runbook since the run started)`
                : `    Next     : back to ${ref(returnFrame.to)} (re-running this step only)`
            : position.next
              ? `    Next     : ${position.next} (${position.remaining} remaining)`
              : '    Next     : — last step',
        );
        if (step.description)
          console.log(`    ${tryResolve(step.description, step.variables)}`);
        if (step.pic) {
          // Under focus mode, mark whether this step is the operator's own.
          // (Other operators' steps are only reachable here with
          // `--no-skip-others`; otherwise they're auto-skipped above.)
          const focusTag = focusPic
            ? stepBelongsToFocus(step, focusPic)
              ? '  ★ your step'
              : '  (assigned elsewhere)'
            : '';
          console.log(`    PIC      : ${step.pic}${focusTag}`);
        } else if (focusPic) {
          console.log('    PIC      : (shared — no PIC)');
        }
        if (step.reviewer) console.log(`    Reviewer : ${step.reviewer}`);
        if (step.session) console.log(`    Session  : ${step.session}`);
        const evidenceLine = evidenceHeaderLine(step.evidence, {
          enforced: requireEvidence,
        });
        if (evidenceLine) console.log(`    ${evidenceLine}`);
        if (step.ticket)
          console.log(
            `    Ticket   : ${Array.isArray(step.ticket) ? step.ticket.join(', ') : step.ticket}`,
          );

        // `resume` picked this step up again after the run stopped on it:
        // say what was done on it before (a command sent from samaritan may
        // already have run), once, and record it on the step for report.md.
        if (
          !inRollback &&
          resumed?.recap &&
          resumed.recap.index === i &&
          !resumedRecapShown
        ) {
          resumedRecapShown = true;
          console.log('');
          for (const line of recapLines(resumed.recap)) {
            console.log(`    ${line}`);
          }
          logger.emit({
            type: 'user_input',
            action: 'resumed_after_abort',
            ...site.tag,
            actor: state.context.operator,
            notes: recapNote(resumed.recap),
            pasted: resumed.recap.pastedAt !== undefined,
            enter_sent: resumed.recap.enterSentAt !== undefined,
            ...(resumed.recap.verify
              ? { verified: resumed.recap.verify.pass }
              : {}),
          });
        }

        // `ask_if:` — a person decides, before the command is shown or
        // [p]/[y]/[!] is offered. Default (Enter) is no: skipped.
        if (step.ask_if) {
          const asked = tryResolve(step.ask_if, step.variables) ?? '';
          if (!(await askIfHolds(asked, site.tag))) {
            i = skipForCondition(i, `ask_if: ${asked} — answered no`);
            continue;
          }
        }

        // A section heading has no work of its own: show any instruction as
        // context, then auto-advance to its sub-steps. A parent WITH work (a
        // command, an approval, a gate) goes on below like any other step.
        if (isSectionHeading(step)) {
          if (resolvedInstruction) console.log(`\n    ${resolvedInstruction}`);
          console.log('    ▶  (section — sub-steps follow)');
          await executor.executeStepManually(i, 'section header');
          persistProgress();
          emitStepComplete(site);
          continue;
        }

        // In sidecar mode, automatic steps go through the manual-style loop
        // (display command, operator runs it, [v] to verify). In other modes,
        // automatic steps are handled by the send/verify branch.
        const isSidecarAutomatic =
          step.type === 'automatic' && mode === 'sidecar';

        if (step.type === 'automatic' && !isSidecarAutomatic) {
          if (resolvedCommand)
            console.log(`\n${renderCodeBlock(resolvedCommand)}`);
          else if (step.script) {
            console.log(`\n    Script: ${step.script}`);
            const scriptBody = readScriptContent(step.script);
            if (scriptBody) console.log(renderCodeBlock(scriptBody));
            else console.log(`    ⚠️  Script file not found: ${step.script}`);
          }

          if (controller && step.session && resolvedCommand) {
            // tmux-backed automatic step
            const choice = await promptBarAction(
              [
                { key: '↵', label: 'send' },
                { key: 'c', label: 'copy' },
                { key: 's', label: 'skip' },
                ...rollbackMenuItems,
                quitMenuItem,
              ],
              resolvedCommand,
              step,
              i,
            );
            if (isQuitHere(choice)) {
              abortWalk(i);
              break;
            }
            // [g] / [r] already ran inside promptBarAction.
            if (isGlobalRollback(choice)) break;
            if (isRollback(choice)) continue;
            if (isSkip(choice)) {
              executor.skipStep(i);
              // Logged, or the report shows an operator skip as an unfinished step.
              logSkip(i);
              console.log('    ⏭  Skipped.');
              continue;
            }
            await controller.sendCommand(
              step.session,
              resolvedCommand,
              i,
              rollbackTagOf(site),
            );
            await executor.executeStepManually(
              i,
              `sent via tmux [${step.session}]`,
            );
            persistProgress();
            console.log(`    📤 Sent to tmux pane [${step.session}].`);

            // Run verify if defined
            if (step.command && step.expect) {
              console.log(
                `    🔍 Checking expected output for: ${resolvedCommand ?? step.command}`,
              );
              const { state: vState, assertResult } =
                await controller.runVerify(
                  step,
                  site.tag.step,
                  rollbackTagOf(site),
                );
              if (assertResult) {
                verifyResults.set(site.key, assertResult.pass);
                console.log(renderAssertOutcome(assertResult));
                if (!assertResult.pass) {
                  const askAction = () =>
                    promptAssertFailureAction(site, {
                      commandToCopy: resolvedCommand,
                      quitKey: true,
                    });
                  let action = await askAction();
                  // A rollback that did not run (declined, none to run)
                  // asks again instead of moving on to the next step.
                  while (action === 'rollback' && !(await doRollback(step, i)))
                    action = await askAction();
                  if (action === 'rollback') continue;
                  if (action === 'stop') {
                    console.log('    ❌ Stopping due to failed assertion.');
                    break;
                  }
                }
              }
              console.log(`    ✅ Verify: ${vState}`);
              logger.emit({
                type: 'user_input',
                action: 'verify_ok',
                ...site.tag,
                actor: state.context.operator,
              });
            }
            emitStepComplete(site);
          } else {
            // prompt-only automatic step
            const choice = await promptBarAction(
              [
                { key: '↵', label: 'confirm' },
                ...(resolvedCommand ? [{ key: 'c', label: 'copy' }] : []),
                { key: 's', label: 'skip' },
                ...rollbackMenuItems,
                quitMenuItem,
              ],
              resolvedCommand,
              step,
              i,
            );
            if (isQuitHere(choice)) {
              abortWalk(i);
              break;
            }
            // [g] / [r] already ran inside promptBarAction.
            if (isGlobalRollback(choice)) break;
            if (isRollback(choice)) continue;
            if (isSkip(choice)) {
              executor.skipStep(i);
              // Logged, or the report shows an operator skip as an unfinished step.
              logSkip(i);
              console.log('    ⏭  Skipped.');
              continue;
            }
            await executor.executeStepManually(i, 'confirmed');
            persistProgress();
            logger.emit({
              type: 'user_input',
              action: 'confirmed',
              ...site.tag,
              actor: state.context.operator,
            });
            emitStepComplete(site);
            console.log('    ✅ Step marked complete.');
          }
        } else if (step.type === 'manual' || isSidecarAutomatic) {
          if (resolvedInstruction) console.log(`\n    ${resolvedInstruction}`);
          if (resolvedCommand) {
            if (isSidecarAutomatic) {
              // Sidecar: display command prominently — operator runs it themselves
              // (or [p] pastes it when a pane is attached — say so up front).
              const sessionName = step.session ?? 'default';
              console.log(
                `\n    ${runCommandHeader({ paneTarget: attachedPaneTarget(sessionName), canRun: paneCanRun(sessionName) })}`,
              );
              console.log(renderCodeBlock(resolvedCommand));
            } else {
              console.log('\n    Command reference:');
              console.log(renderCodeBlock(resolvedCommand));
            }
          } else if (step.script) {
            // A script-only step: show the path + embedded content, and the
            // `bash <path>` invocation the operator runs (or [c]/[p] to copy).
            console.log(`\n    Script: ${step.script}`);
            const scriptBody = readScriptContent(step.script);
            if (scriptBody) console.log(renderCodeBlock(scriptBody));
            else console.log(`    ⚠️  Script file not found: ${step.script}`);
            if (isSidecarAutomatic)
              console.log(
                `\n    ${runCommandHeader({
                  paneTarget: attachedPaneTarget(step.session ?? 'default'),
                  canRun: paneCanRun(step.session ?? 'default'),
                  script: true,
                })}`,
              );
            else console.log('\n    Run:');
            if (runnableCommand) console.log(renderCodeBlock(runnableCommand));
          }
          // The report's record of the command, whatever the step's type:
          // without it a `[p]` / `[y]` of a manual step left no trace there.
          // A rollback entry's `step_start` carries its command already.
          if (mode === 'sidecar' && runnableCommand && !inRollback)
            logger.emit({
              type: 'command_displayed',
              ...site.tag,
              session: step.session ?? 'default',
              command: runnableCommand,
            });

          // Baseline the capture offset at the start of each step.
          // Uses captureRef so [t] can swap the backend and this closure stays fresh.
          const sessionName = step.session ?? 'default';
          // Repair a stolen/closed pipe BEFORE baselining, so this step's
          // output is captured in full. A new step also forgets the previous
          // paste anchor: its command has not been pasted yet.
          repairCapture(sessionName);
          captureRef.interrupted = false;
          captureRef.pasteAnchor = undefined;
          outputRecorded = false;
          captureRef.stepOffset = captureRef.backend?.hasTarget(sessionName)
            ? captureRef.backend.currentOffset(sessionName)
            : 0;
          const captureSinceStepStart = (): string | undefined => {
            const { backend } = captureRef;
            if (!backend || !backend.hasTarget(sessionName)) return undefined;
            if (repairCapture(sessionName)) captureRef.interrupted = true;
            // [v] judges only output after this step's last [p] paste: text
            // from an earlier attempt (or a resumed run from a previous day)
            // is stale. Without a paste (the operator typed the command) the
            // step-start baseline applies.
            const from = captureRef.pasteAnchor
              ? Math.max(
                  captureRef.stepOffset,
                  captureRef.pasteAnchor.pipeOffset,
                )
              : captureRef.stepOffset;
            const slice = backend.readOutput(sessionName, from);
            if (!captureRef.interrupted) return slice;
            // The pipe missed part of this step: read the pane's scrollback
            // from the line the command was pasted on (a deterministic anchor),
            // falling back to the last echo of the command when there was no
            // paste or the anchor scrolled off — that older fallback may
            // include an earlier attempt's output.
            const history = backend.captureHistory?.(sessionName);
            const fromPaste = sliceFromPaneLine(
              history?.text ?? '',
              captureRef.pasteAnchor?.startLine,
              history?.baseLine,
              runnableCommand,
            );
            if (fromPaste !== undefined) {
              console.log(
                '    ℹ️  Pipe capture was interrupted this step — reading the pane scrollback from the paste point.',
              );
              return fromPaste.trimEnd();
            }
            const echoed = sliceFromLastCommandEcho(
              history?.text ?? '',
              runnableCommand,
            );
            if (echoed === undefined) return slice;
            // Screen rows below the prompt are padding, not output — trim so
            // the prompt is the last line again (stripTrailingPrompt).
            console.log(
              '    ℹ️  Pipe capture was interrupted this step — reading the pane scrollback from the last echo of the command (no paste anchor; an earlier attempt may be included).',
            );
            return echoed.trimEnd();
          };

          // [p] — paste the resolved command (or `bash <script>` for a
          // script-only step) into the attached pane WITHOUT executing it (no
          // Enter). Operator reviews it, then presses Enter there or [y] here
          // (guarded — see pressArmedEnter), then [v] to verify. Multi-line
          // commands paste without asking: bracketed paste lands them as one
          // un-run block. Only available once a pane is attached (spawn-own
          // session or [t]/--attach). True when something was pasted.
          const pasteStepCommand = async (
            // 'run' / 'rerun': the guarded Enter follows at once, so the
            // message does not ask the operator to press anything.
            purpose: 'paste' | 'run' | 'rerun' = 'paste',
          ): Promise<boolean> => {
            const backend = captureRef.backend;
            if (
              !runnableCommand ||
              !backend?.hasTarget(sessionName) ||
              !backend.pasteCommand
            ) {
              console.log(
                '    ⚠️  No tmux pane attached — press [t] to attach a pane first.',
              );
              return false;
            }
            if (blockedByUnrunPaste()) return false;
            if (stillRunning(backend, sessionName)) {
              console.log(
                `    ⏳ ${backend.describeTarget(sessionName)} is not back at its prompt: the last command may still be running, and a paste would go to it.`,
              );
              // What the guard compared, so a false alarm is visible.
              console.log(
                busyRowsLine(
                  lastRun?.watch.promptRow,
                  backend.paneState?.(sessionName),
                ),
              );
              if (!(await askDefaultNo('    Paste anyway? [y/N]: '))) {
                console.log(
                  '    ↩  Nothing pasted. Wait for it, or [v] to check it.',
                );
                return false;
              }
              lastRun = undefined;
            }
            const beforePaste = backend.paneState?.(sessionName);
            // Anchor [v] to this paste: only output after it counts.
            const previousAnchor = captureRef.pasteAnchor;
            recordPasteAnchor(backend, sessionName, beforePaste);
            outputRecorded = false;
            if (!backend.pasteCommand(sessionName, runnableCommand)) {
              captureRef.pasteAnchor = previousAnchor;
              console.log(
                `    🛑 Nothing pasted: tmux did not accept it for ${backend.describeTarget(sessionName)}. If that pane was closed, press [t] to attach another one.`,
              );
              return false;
            }
            const pending: PendingPaste = {
              backend,
              sessionName,
              command: runnableCommand,
              where: site.where,
              name: step.name,
            };
            lastPaste = pending;
            // Recorded as a user_input breadcrumb (not command_sent): sidecar
            // never executes, so folding it into the step's command list would
            // render a misleading duplicate "Command sent" row in the report.
            logger.emit({
              type: 'user_input',
              action: 'send_to_pane',
              ...site.tag,
              session: sessionName,
              command: runnableCommand,
              actor: state.context.operator,
            });
            const { armed, landed } = await armAfterPaste(
              backend,
              sessionName,
              runnableCommand,
              site.where,
              beforePaste,
            );
            pending.landed = landed;
            const target = backend.describeTarget(sessionName);
            if (purpose !== 'paste')
              console.log(
                armed
                  ? `    ⌨️  Pasted${purpose === 'rerun' ? ' again' : ''} into ${target}.`
                  : `    ⌨️  Pasted${purpose === 'rerun' ? ' again' : ''} into ${target}, but could not confirm it is on the input line — press Enter there to run, then [v] to verify.`,
              );
            else
              console.log(
                armed
                  ? `    ⌨️  Pasted into ${target} — review it there, then [y] to run it${step.expect ? ' (verify follows)' : ''}.`
                  : `    ⌨️  Pasted into ${target} — review it, press Enter there to run, then [v] to verify.`,
              );
            return true;
          };
          // `run.capture_output`: at completion, record the command's output
          // when no verify recorded it since the last paste. Only output that
          // belongs to THIS step's command: pasted, or its echo is in the
          // pane; an un-run paste has none.
          const recordOutputAtCompletion = (): void => {
            if (!captureOutput || outputRecorded || !runnableCommand) return;
            if (unrunPaste(lastPaste)?.where === site.where) return;
            const backend = captureRef.backend;
            const raw = captureSinceStepStart();
            if (!backend || raw === undefined) return;
            if (
              !captureRef.pasteAnchor &&
              !commandEchoedIn(raw, runnableCommand)
            )
              return;
            const partial = paneLooksBusy(
              captureRef.pasteAnchor,
              backend.paneState?.(sessionName),
            );
            logger.emit({
              type: 'pane_captured',
              ...site.tag,
              session: sessionName,
              source: COMPLETION_CAPTURE,
              output: commandOutputOf(
                raw,
                runnableCommand,
                backend.promptLine?.(sessionName),
              ).trim(),
              ...(partial ? { partial: true } : {}),
            });
          };
          // [y] — the guarded Enter for this step's armed paste, then wait for
          // the command to finish. `undefined` = Enter not sent.
          const runArmedStepPaste = async (): Promise<
            'prompt' | 'quiet' | 'gone' | 'key' | undefined
          > => {
            const backend = captureRef.backend;
            const watch = pressArmedEnter(site);
            if (!watch || !backend) return undefined;
            return waitForCommand(backend, sessionName, watch, !!step.expect);
          };
          // `y=re-run` on a failed verify: paste the same command again and
          // press the same guarded Enter — one key instead of Enter (back to the bar), [p],
          // [y]. Offered only when both writes are possible on this pane.
          const canRerun = (): boolean => {
            return !!runnableCommand && paneCanRun(sessionName);
          };
          const rerunStepCommand = async (): Promise<boolean> => {
            if (!(await pasteStepCommand('rerun'))) return false;
            if (!isArmedAt(site.where)) return false;
            const end = await runArmedStepPaste();
            return end === 'prompt' || end === 'quiet';
          };
          // After a verify: with run.advance_on_pass a PASS completes the step.
          const verifyThenMaybeAdvance = async (): Promise<boolean> => {
            verifyPassedStep = undefined;
            await verifyStep();
            return advanceOnPass && verifyPassedStep === site.key;
          };
          const verifyStep = (): Promise<void> =>
            verifyManualOutput(
              step,
              site,
              captureSinceStepStart,
              resolvedExpect,
              runnableCommand,
              () => captureRef.backend?.captureScreen?.(sessionName),
              () => captureRef.backend?.promptLine?.(sessionName),
              canRerun() ? rerunStepCommand : undefined,
              () =>
                paneLooksBusy(
                  captureRef.pasteAnchor,
                  captureRef.backend?.paneState?.(sessionName),
                ),
            );
          // Stray-Enter guard: ↵ on a sidecar step whose command was neither
          // pasted nor seen in the pane since the step started (typically the
          // second Enter after a verify PASS landing on the NEXT step). A
          // command typed by hand is echoed, so it never asks. Other output
          // is no proof: an earlier step's command still printing (a rollout,
          // a polling loop) used to let a stray ↵ complete this step, or a
          // rollback entry, with nothing sent.
          // `resume`: this step's command ran before the run stopped and its
          // output, still in the pane, passed its expect (see below).
          let verifiedBeforeStop = false;
          const confirmDoneWithNothingRun = async (): Promise<boolean> => {
            const backend = captureRef.backend;
            if (verifiedBeforeStop) return true;
            if (
              mode !== 'sidecar' ||
              !runnableCommand ||
              captureRef.pasteAnchor ||
              !backend?.hasTarget(sessionName)
            )
              return true;
            if (verifyResults.get(site.key) === true) return true;
            const output = captureSinceStepStart();
            if (
              output === undefined ||
              commandEchoedIn(output, runnableCommand)
            )
              return true;
            console.log(
              `\n    ⚠️  Nothing was pasted or run in ${backend.describeTarget(sessionName)} since this step started.`,
            );
            if (output.trim())
              console.log(
                "    The pane printed output since, but not this step's command: an earlier command may still be running.",
              );
            if (!(await confirmKey('    Mark done anyway? [y / n=go back]: ')))
              return false;
            logger.emit({
              type: 'user_input',
              action: 'done_without_run',
              ...site.tag,
              actor: state.context.operator,
            });
            return true;
          };

          let manualNotes = '';
          // [r] ran this step's rollback from the bar (the run then moves on).
          let rolledBack = false;
          // Set by the [b] back / [j] jump actions: the index to navigate to.
          // Handled right after the inner loop so step execution is bypassed.
          // navIsJump distinguishes a forward jump (skip intermediate steps)
          // from a backward rewind (reset later steps to pending).
          let navTarget: number | undefined;
          let navIsJump = false;
          // [b] → re-run only the picked step, then come back (#117).
          let navRerunOnly = false;
          const earlierPaste = unrunPaste(lastPaste);
          if (earlierPaste && earlierPaste.where !== site.where) {
            console.log(
              `\n    ⚠️  ${earlierPaste.backend.describeTarget(earlierPaste.sessionName)} still has the paste from "${earlierPaste.name}" on its input line, not run: ${pastePreview(earlierPaste.command)}`,
            );
          }
          const stepConfirm = normalizeConfirm(
            step.confirm,
            (text) => tryResolve(text, step.variables) ?? text,
          );
          // Set when run.advance_on_pass completes the step after a PASS: the
          // next pass through the bar acts as ↵ without reading a key, so
          // every completion gate below still applies.
          let advance = false;
          // `resume` on a step whose command samaritan had sent before the
          // run stopped: it may have run. Before anyone runs it again, check
          // the output it left in the pane's scrollback against this step's
          // expect (the same verify as [v]). A PASS lets ↵ complete the step
          // without running the command twice; anything else is the normal
          // step, with the recap above it. Once per resume.
          if (
            !inRollback &&
            resumed?.recap?.index === i &&
            !resumedVerifyDone &&
            (resumed.recap.enterSentAt || resumed.recap.pastedAt) &&
            step.expect
          ) {
            resumedVerifyDone = true;
            const backend = captureRef.backend;
            const fromScrollback = (): string | undefined => {
              const history = captureRef.backend?.captureHistory?.(sessionName);
              return sliceFromLastCommandEcho(
                history?.text ?? '',
                runnableCommand,
              )?.trimEnd();
            };
            // The echo of the command plus at least one more line (its
            // output, or the prompt it returned to). A lone line is the
            // command still un-run on the input line.
            const left = backend?.hasTarget(sessionName)
              ? fromScrollback()
              : undefined;
            if (!backend?.hasTarget(sessionName)) {
              console.log(
                '    ℹ️  Attach the pane it ran in ([t]), then [v] checks the output it left there.',
              );
            } else if (!left || left.split('\n').length < 2) {
              console.log(
                '    ℹ️  No output of it is left in the pane to check. Look at the system before running it again.',
              );
            } else {
              console.log(
                "    🔍 Checking the output it left in the pane against this step's expect...",
              );
              verifyPassedStep = undefined;
              await verifyManualOutput(
                step,
                site,
                fromScrollback,
                resolvedExpect,
                runnableCommand,
                () => captureRef.backend?.captureScreen?.(sessionName),
                () => captureRef.backend?.promptLine?.(sessionName),
              );
              if (verifyPassedStep === site.key) {
                verifiedBeforeStop = true;
                advance = advanceOnPass;
                console.log(
                  '    ↻  It already ran and passed: no need to run it again.',
                );
              }
            }
          }
          while (true) {
            // Stopped from inside this bar (a rejection in a rollback walked
            // from a failed verify): nothing more on this step.
            if (executor.getState().status === 'cancelled') break;
            const evidenceForStep = stepEvidence(site);
            if (stepConfirm && !advance) {
              console.log(
                `\n    ☑️  Confirm before done: ${stepConfirm.prompt}${stepConfirm.result === 'required' ? ' (result required)' : ''}`,
              );
            }
            if (step.expect && !advance) {
              console.log(
                `\n    Expected: ${renderExpectDescription(resolvedExpect)}`,
              );
            }
            // Compact bar: the usual flow keys + `?` for the rest. Every key
            // works whether shown or not (see src/lib/step-actions.ts).
            const barContext = {
              sidecar: mode === 'sidecar',
              armed: isArmedAt(site.where),
              hasCommand: !!runnableCommand,
              hasExpect: !!step.expect,
              paneAttached: !!captureRef.backend?.hasTarget(sessionName),
              canRun: canRerun(),
              hasEvidence: evidenceForStep.length > 0,
              evidenceMissing: needsEvidenceGate(site, step),
              canGoBack: i > 0,
              canJump: i < steps.length - 1,
              hasGlobalRollback: hasGlobalRollback && !inRollback,
              inRollback,
            };
            const hints = stepActionHints(barContext);
            const legend =
              flowLegendShown || advance
                ? undefined
                : sidecarFlowLegend(barContext);
            if (legend) {
              flowLegendShown = true;
              console.log(`\n    ${legend}`);
            }
            if (!advance) console.log(`\n${renderKeyHints(hints.primary)}`);
            const input = advance ? '' : await readActionKey(barKeys);
            if (advance) {
              advance = false;
              console.log('    ⏩ Completing the step (run.advance_on_pass).');
            }
            const inputChoice = input.trim().toLowerCase();
            if (inputChoice === '?' || inputChoice === 'more') {
              console.log(renderKeyHints(hints.more));
              continue;
            }
            if (isQuitHere(inputChoice)) {
              if (!(await abortGoesAhead(inputChoice, walkKind))) continue;
              abortWalk(i);
              manualNotes = '';
              break;
            }
            if (rollbackRefused(inputChoice)) continue;
            if (
              runnableCommand &&
              (inputChoice === 'c' || inputChoice === 'copy')
            ) {
              await copyCommand(runnableCommand);
              continue;
            }
            if (inputChoice === 'n' || inputChoice === 'note') {
              const note = (await readMultiline('    Note: '))?.trim();
              if (note) {
                logger.emit({
                  type: 'user_input',
                  action: 'note',
                  ...site.tag,
                  actor: state.context.operator,
                  notes: note,
                });
                console.log('    📝 Note recorded.');
              }
              continue;
            }
            if (inputChoice === 'e' || inputChoice === 'evidence') {
              await captureEvidence(
                site,
                step.evidence,
                captureSinceStepStart,
                () => captureRef.backend?.captureScreen?.(sessionName),
              );
              continue;
            }
            if (
              evidenceForStep.length &&
              (inputChoice === 'x' || inputChoice === 'remove')
            ) {
              await removeStepEvidence(site);
              continue;
            }
            if (
              step.expect &&
              (inputChoice === 'v' || inputChoice === 'verify')
            ) {
              advance = await verifyThenMaybeAdvance();
              continue;
            }
            if (
              mode === 'sidecar' &&
              (inputChoice === 't' || inputChoice === 'attach')
            ) {
              // [t] — attach (or swap) a tmux pane for capture. Offer a
              // numbered picker of existing panes by name; typing a raw
              // target (e.g. mysession:deploy.0 or %3) still works. The
              // answer is resolved against a fresh list-panes (resolvePanePick).
              const targetAns = await pickTmuxPane(question);
              if (!targetAns) {
                console.log('    ↩  Cancelled.');
                continue;
              }
              if (!validateTmuxTarget(targetAns)) {
                console.log(
                  `    ⚠️  "${targetAns}" is not a valid tmux pane. Skipping.`,
                );
                continue;
              }
              const newCapture = new TmuxPaneCapture(
                `${state.context.sessionId}-${i}`,
                targetAns,
              );
              const newPaneId = newCapture.resolvePaneId();
              if (isOwnPane(newPaneId)) {
                console.log(
                  '    ⚠️  That is the pane samaritan runs in — pick the pane where you run commands.',
                );
                continue;
              }
              // Only once the new pane is accepted: a refused pick keeps the
              // capture it has. Tear down a previous TmuxPaneCapture (never
              // a spawn-own TmuxSession).
              if (captureRef.backend && captureRef.backend !== tmuxSession) {
                captureRef.backend.teardown();
              }
              const { previousOwner } = newCapture.attach();
              if (previousOwner)
                console.warn(`  ${paneTakeoverWarning(previousOwner)}`);
              captureRef.backend = newCapture;
              captureRef.interrupted = false;
              // A different pane: its command has not been pasted yet.
              captureRef.pasteAnchor = undefined;
              sessionManager.setAttachTarget(
                state.context.sessionId,
                newPaneId ?? targetAns,
              );
              // Re-baseline the step offset on the new backend
              captureRef.stepOffset = newCapture.currentOffset(sessionName);
              logger.emit({
                type: 'capture_attach',
                target: targetAns,
                actor: state.context.operator,
              });
              console.log(
                `    🔗 Attached capture to: ${newCapture.describeTarget(sessionName)}`,
              );
              continue;
            }
            if (
              mode === 'sidecar' &&
              runnableCommand &&
              (inputChoice === 'p' || inputChoice === 'send')
            ) {
              // [p] — paste without Enter (see pasteStepCommand).
              await pasteStepCommand();
              continue;
            }
            if (
              mode === 'sidecar' &&
              (inputChoice === 'y' || inputChoice === 'run')
            ) {
              // [y] — press Enter in the pane for THIS step's [p] paste, only
              // while the pane provably still holds it unrun (pressArmedEnter),
              // then wait for it to finish and auto-verify `expect`.
              const end = await runArmedStepPaste();
              if (step.expect && (end === 'prompt' || end === 'quiet'))
                advance = await verifyThenMaybeAdvance();
              continue;
            }
            if (mode === 'sidecar' && runnableCommand && inputChoice === '!') {
              // [!] — paste + the same guarded Enter in one key (the command
              // is already on screen above). Its own key, not `y`: a `y`
              // meant for a y/n prompt must never start a command.
              if (!isArmedAt(site.where)) {
                if (!(await pasteStepCommand('run'))) continue;
                if (!isArmedAt(site.where)) continue;
              }
              const end = await runArmedStepPaste();
              if (step.expect && (end === 'prompt' || end === 'quiet'))
                advance = await verifyThenMaybeAdvance();
              continue;
            }
            if (i > 0 && (inputChoice === 'b' || inputChoice === 'back')) {
              // [b] — go back to an earlier (already-processed) step and re-run
              // from there. Single sub-prompt (number) keeps within the readline
              // batch-stdin constraint (Gotcha #3).
              const picked = await pickStep(
                'Go back to which step?',
                Array.from({ length: i }, (_, k) => k),
                (k) => steps[k].status,
              );
              if (picked === undefined) continue;
              navTarget = picked;
              // With steps in between, a rewind would reset all of them (and
              // a [j] back over them would record them skipped). Offer to
              // re-run only the picked step and come back here instead.
              if (navTarget < i - 1) {
                navRerunOnly = await confirmKey(
                  `    Re-run only ${ref(navTarget)}, then come back to ${ref(i)}? [y / n=rewind: everything from ${noun} ${labelOf(navTarget)} to ${noun} ${labelOf(i)} runs again]: `,
                );
              }
              break;
            }
            if (
              i < steps.length - 1 &&
              (inputChoice === 'j' || inputChoice === 'jump')
            ) {
              // [j] — jump forward to a later step. Steps in between are marked
              // skipped (see executor.jumpToStep). Single sub-prompt (number)
              // keeps within the readline batch-stdin constraint (Gotcha #3).
              const picked = await pickStep(
                'Jump to which step? (steps in between are marked skipped)',
                Array.from(
                  { length: steps.length - i - 1 },
                  (_, k) => i + 1 + k,
                ),
                (k) => steps[k].status,
              );
              if (picked === undefined) continue;
              navTarget = picked;
              navIsJump = true;
              break;
            }
            if (
              hasGlobalRollback &&
              !inRollback &&
              isGlobalRollback(inputChoice)
            ) {
              if (await doGlobalRollback(i)) {
                manualNotes = '';
                break;
              }
              continue;
            }
            // [r] runs here: nothing ran (declined, none to roll back) stays
            // on the bar; it used to move on to the next step, not done.
            if (!inRollback && isRollback(inputChoice)) {
              if (!(await doRollback(step, i))) continue;
              rolledBack = true;
              break;
            }
            // A known action key that does not apply here ([v] without
            // expect, [p] without a command, …) used to fall through to
            // "done". Say why and stay on the bar.
            const unavailable = unavailableKeyMessage(inputChoice, barContext);
            if (unavailable) {
              console.log(`    ⚠️  ${unavailable}`);
              continue;
            }
            // ↵ / notes / `s` while the command `[y]` started from THIS step
            // is still in front (the operator stopped waiting): a stray key
            // there would finish or skip a step whose command has not
            // finished. A passed verify already saw its output.
            const leaving = input.trim().toLowerCase();
            if (
              !isRollback(leaving) &&
              leaving !== 'abort' &&
              verifyResults.get(site.key) !== true &&
              stillRunning(captureRef.backend, sessionName, site.where)
            ) {
              console.log(
                `\n    ⏳ The command started in ${captureRef.backend?.describeTarget(sessionName)} is not back at its prompt — it may still be running.`,
              );
              const yes = await askDefaultNo(
                isSkip(leaving)
                  ? '    Skip anyway? [y/N]: '
                  : '    Mark done anyway? [y/N]: ',
              );
              if (yes === false) {
                console.log(
                  '    ↩  Back to the step. Wait for it, or [v] to check it.',
                );
                continue;
              }
            }
            // About to complete this step (any non-action input = confirm or
            // free-text notes). If it requires evidence and none is captured,
            // refuse inline and stay on THIS bar — no sub-menu, no step
            // re-entry. Skip/rollback/abort still fall through to break.
            const pending = input.trim().toLowerCase();
            if (
              !isSkip(pending) &&
              !isRollback(pending) &&
              pending !== 'abort' &&
              needsEvidenceGate(site, step)
            ) {
              console.log(
                `\n    ${evidenceGateMessage(!!captureRef.backend?.hasTarget(sessionName), wantedEvidenceTypes(step.evidence))}`,
              );
              continue; // re-render only the bar; header/command stay put
            }
            if (
              !isSkip(pending) &&
              !isRollback(pending) &&
              pending !== 'abort' &&
              !(await confirmDoneWithUnrunPaste(site))
            ) {
              continue;
            }
            if (pending === '' && !(await confirmDoneWithNothingRun())) {
              continue;
            }
            if (
              !isSkip(pending) &&
              !isRollback(pending) &&
              pending !== 'abort' &&
              !(await askConfirm(site, stepConfirm))
            ) {
              continue;
            }
            manualNotes = input;
            break;
          }

          // If the loop exited via [q]/quit, executor was already cancelled.
          if (executor.getState().status === 'cancelled') break;

          // [b] back / [j] jump: navigate to the chosen step and re-enter it,
          // bypassing the step-execution block below. Setting i = t - 1 lets the
          // outer for's i++ land exactly on the target. jumpToStep skips ahead
          // (marks intermediate steps skipped); goToStep rewinds.
          if (navTarget !== undefined) {
            if (navIsJump) {
              executor.jumpToStep(navTarget);
              // Record the jumped-over steps (current step i through the target)
              // as skipped in the black box, so the report reflects them.
              for (let k = i; k < navTarget; k++) logSkip(k);
            } else if (navRerunOnly) {
              executor.revisitStep(navTarget);
              // Back here once it is done; an outer return stays below it.
              returns.push({ to: i, revisiting: navTarget });
            } else {
              executor.goToStep(navTarget);
              returns.length = 0;
            }
            persistProgress();
            logger.emit({
              type: 'user_input',
              action: navIsJump ? 'jump' : navRerunOnly ? 'rerun' : 'back',
              ...site.tag,
              actor: state.context.operator,
              notes: navIsJump
                ? `jumped to ${ref(navTarget)}`
                : navRerunOnly
                  ? `re-running ${ref(navTarget)} only, then back to ${ref(i)}`
                  : `re-running from ${ref(navTarget)}`,
              return_stack: returnStack(),
            });
            console.log(
              navIsJump
                ? `    ⏭  Jumping to ${ref(navTarget)} — steps in between marked skipped.`
                : navRerunOnly
                  ? `    ↩  Re-running ${ref(navTarget)} only. ${ref(i)} comes next.`
                  : `    ↩  Going back to ${ref(navTarget)} — re-running from there.`,
            );
            i = navTarget - 1;
            continue;
          }

          const choice = manualNotes.trim().toLowerCase();
          if (choice === 'abort') {
            abortWalk(i);
            break;
          }
          // The step's rollback ran from the bar: the run moves on.
          if (rolledBack) continue;
          if (isSkip(choice)) {
            executor.skipStep(i);
            // Logged, or the report shows an operator skip as an unfinished step.
            logSkip(i);
            console.log('    ⏭  Skipped.');
            continue;
          }
          recordOutputAtCompletion();
          // Evidence-required completion is gated inline in the action loop
          // above (stay-on-the-bar warning) — nothing to check here.
          await executor.executeStepManually(
            i,
            manualNotes.trim() || 'confirmed',
          );
          persistProgress();
          logger.emit({
            type: 'user_input',
            action: 'confirmed',
            ...site.tag,
            actor: state.context.operator,
            notes: manualNotes.trim() || undefined,
          });
          emitStepComplete(site);
          console.log('    ✅ Step marked complete.');
        } else if (step.type === 'approval') {
          if (resolvedInstruction) console.log(`\n    ${resolvedInstruction}`);
          // An approval is a gate, and a gate that cannot tell never passes:
          // only `approve` completes it. `reject` stops the run (resumable:
          // `resume` asks again). `s` skips it only when the step says
          // `approval.allow_skip: true`. Anything else (a bare ↵, a typo)
          // asks again. Evidence and notes happen on this same bar.
          const allowSkip = step.approval?.allow_skip === true;
          while (true) {
            if (executor.getState().status === 'cancelled') break stepLoop;
            const choice = await promptAction(
              [
                { key: 'approve↵', label: 'approve' },
                { key: 'reject↵', label: 'reject (stops the run)' },
                { key: 'e', label: 'evidence' },
                { key: 'n', label: 'note' },
                ...(inRollback
                  ? []
                  : [
                      { key: 'r↵', label: 'rollback' },
                      ...(hasGlobalRollback
                        ? [{ key: 'g↵', label: 'global rollback' }]
                        : []),
                    ]),
                ...(allowSkip ? [{ key: 's', label: 'skip' }] : []),
                quitMenuItem,
              ],
              undefined,
              APPROVAL_ACTION_KEYS,
            );
            if (choice === 'e' || choice === 'evidence') {
              await captureEvidence(site, step.evidence, () => undefined);
              continue;
            }
            if (choice === 'n' || choice === 'note') {
              const note = (await readMultiline('    Note: '))?.trim();
              if (note) {
                logger.emit({
                  type: 'user_input',
                  action: 'note',
                  ...site.tag,
                  actor: state.context.operator,
                  notes: note,
                });
                console.log('    📝 Note recorded.');
              }
              continue;
            }
            if (isQuitHere(choice) || choice === 'abort') {
              if (!(await abortGoesAhead(choice, walkKind))) continue;
              abortWalk(i);
              break stepLoop;
            }
            if (rollbackRefused(choice)) continue;
            // [r] / [g] roll back and come back to THIS bar: the approval
            // is still undecided, so the run must not move past it.
            if (hasGlobalRollback && isGlobalRollback(choice)) {
              if (await doGlobalRollback(i)) break stepLoop;
              continue;
            }
            if (isRollback(choice)) {
              await doRollback(step, i);
              continue;
            }
            if (choice === 'approve') {
              if (needsEvidenceGate(site, step)) {
                console.log(
                  `\n    ${evidenceGateMessage(false, wantedEvidenceTypes(step.evidence))}`,
                );
                continue;
              }
              await recordApprovalDecision(site, step, true);
              await executor.executeStepManually(i, 'approved');
              persistProgress();
              emitStepComplete(site);
              console.log('    ✅ Approved.');
              break;
            }
            if (choice === 'reject') {
              await recordApprovalDecision(site, step, false);
              stopForRejection(site, ref(i));
              end = 'rejected';
              break stepLoop;
            }
            if (isSkip(choice)) {
              if (!allowSkip) {
                console.log(
                  '    ⚠️  This approval cannot be skipped: type approve or reject, or q to stop. (A step that may be skipped says approval.allow_skip: true.)',
                );
                continue;
              }
              executor.skipStep(i);
              // Logged, or the report shows an operator skip as an unfinished step.
              logSkip(i);
              persistProgress();
              console.log('    ⏭  Skipped (approval.allow_skip).');
              break;
            }
            console.log(
              `    ⚠️  Not a decision${choice ? ` ("${choice}")` : ''}: type approve or reject, then ↵.`,
            );
          }
        } else {
          await executor.executeStepManually(i, 'confirmed');
          persistProgress();
          emitStepComplete(site);
        }
      }

      if (stoppedByRejection) return 'rejected';
      if (end === 'done' && executor.getState().status === 'cancelled')
        return 'aborted';
      return end;
    };

    try {
      const { pickStep } = makeStepNav(flatSteps, 'Step', forwardSite);
      await walkSteps({
        executor,
        flat: flatSteps,
        site: forwardSite,
        depGraph,
        persist: persistProgress,
        returns: resumed?.returns,
      });

      // Finishing the last step must not close the door on rollback: offer
      // [r]/[g] on a completion screen. Shown only when something can be rolled
      // back and stdin is still readable (piped/scripted runs end as before).
      const finalSteps = executor.getState().steps;
      const rollbackable = finalSteps.flatMap((s, idx) =>
        s.status === 'completed' &&
        filterRollbackByEnv(s.step.rollback ?? [], targetEnv).length > 0
          ? [idx]
          : [],
      );
      const ranToEnd =
        executor.getState().status !== 'cancelled' &&
        finalSteps.every((s) => s.status !== 'pending');
      if (
        ranToEnd &&
        !rlClosed &&
        (hasGlobalRollback || rollbackable.length > 0)
      ) {
        const lastIndex = finalSteps.length - 1;
        while (true) {
          console.log(`\n${DIVIDER}`);
          console.log('✅ All steps done.');
          console.log(
            `\n${renderKeyHints([
              { key: '↵', label: 'finish' },
              ...(rollbackable.length
                ? [{ key: 'r', label: 'roll back a step' }]
                : []),
              ...globalRollbackMenuItem,
            ])}`,
          );
          const choice = (await readActionKey(COMPLETION_KEYS))
            .trim()
            .toLowerCase();
          if (hasGlobalRollback && isGlobalRollback(choice)) {
            if (await doGlobalRollback(lastIndex)) break;
            continue;
          }
          if (rollbackable.length && isRollback(choice)) {
            const picked = await pickStep(
              'Roll back which step?',
              rollbackable,
            );
            if (picked !== undefined)
              await doRollback(finalSteps[picked].step, picked, false);
            if (stoppedByRejection) break;
            continue;
          }
          break;
        }
      }

      console.log(`\n${DIVIDER}`);
    } finally {
      process.removeListener('SIGINT', onAbortSignal);
      rl.removeListener('SIGINT', onAbortSignal);
      // Always write the structured step log and a human-readable Markdown
      // report beside the operation — the durable run record, available even
      // without --report. Best-effort: never fail the run on reporting.
      finalizeRun();
    }

    return logger.path;
  }

  private async parseOperationFile(
    filePath: string,
    group?: string,
  ): Promise<Operation> {
    if (!existsSync(filePath)) {
      throw new Error(`Operation file not found: ${filePath}`);
    }
    // Sessions are inherited once, here, for everything a run reads: the
    // flat steps, `[r]`, `[g]` (plan + aggregated step rollbacks) and resume.
    return withInheritedSessions(await parseOperationForGroup(filePath, group));
  }

  private parseVariables(variableStrings: string[]): Record<string, any> {
    const variables: Record<string, any> = {};
    for (const varString of variableStrings) {
      const [key, value] = varString.split('=', 2);
      if (!key || value === undefined) {
        throw new Error(
          `Invalid variable format: ${varString}. Use KEY=VALUE format.`,
        );
      }
      try {
        variables[key] = JSON.parse(value);
      } catch {
        variables[key] = value;
      }
    }
    return variables;
  }

  private displayOperationSummary(
    operation: Operation,
    environment: any,
    context: any,
    mode: ExecutionMode,
    /** Steps left out because their `when:` names other environments. */
    notForThisEnv = 0,
  ): void {
    console.log(`\n📋 Operation Summary:`);
    console.log(`   Name: ${operation.name} v${operation.version}`);
    console.log(
      `   Description: ${summarizeDescription(operation.description)}`,
    );
    console.log(
      `   Environment: ${environment.name} (${environment.description})`,
    );
    // steps-scope: `operation` is the flat execOperation (sub-steps included)
    console.log(
      `   Steps: ${operation.steps.length - notForThisEnv}${notForThisEnv > 0 ? ` (${notForThisEnv} only for other environments)` : ''}`,
    );
    console.log(`   Execution mode: ${mode}`);
    console.log(`   Dry run: ${context.dryRun ? 'Yes' : 'No'}`);

    if (environment.approval_required) {
      console.log(`   ⚠️  Approval required for this environment`);
    }
    if (environment.validation_required) {
      console.log(`   ✅ Validation required for this environment`);
    }

    console.log('');
  }

  private setupEventHandlers(executor: OperationExecutor, options: any): void {
    if (options.verbose) {
      executor.on('step_started', (event) => {
        console.log(
          `▶️  [${event.stepIndex + 1}] Starting: ${event.step?.name}`,
        );
      });
      executor.on('step_completed', (event) => {
        console.log(
          `✅ [${event.stepIndex + 1}] Completed: ${event.step?.name}`,
        );
        if (event.result?.duration) {
          console.log(`    Duration: ${event.result.duration}ms`);
        }
      });
      executor.on('step_failed', (event) => {
        console.log(`❌ [${event.stepIndex + 1}] Failed: ${event.step?.name}`);
        console.log(`    Error: ${event.error}`);
      });
      executor.on('step_skipped', (event) => {
        console.log(`⏭️  [${event.stepIndex + 1}] Skipped: ${event.step?.name}`);
      });
      executor.on('approval_required', (event) => {
        console.log(
          `⏸️  [${event.stepIndex + 1}] Approval required: ${event.step?.name}`,
        );
      });
    }

    executor.on('operation_paused', () => {
      console.log('\n⏸️  Operation paused');
    });
    // A dry run completes nothing: its own summary says what it did.
    if (!options.dryRun) {
      executor.on('operation_completed', () => {
        console.log('\n🎉 Operation completed successfully!');
      });
    }
    executor.on('operation_failed', (event) => {
      console.log(`\n💥 Operation failed: ${event.error}`);
    });
  }
}

/**
 * Attach a sidecar capture to an operator-owned pane (`run --attach`, `resume`):
 * validates the target, attaches, warns on a takeover from another live run,
 * and remembers the pane on the session so a later `resume` re-attaches.
 * Returns undefined when the target is not a live tmux pane.
 */
/**
 * The `[t]` picker: list panes by name, read the answer, and resolve it
 * against `list-panes` read AGAIN at that moment — the printed list is a
 * snapshot. `r` re-lists; a pane that closed meanwhile re-lists with a
 * warning. Returns the target to attach (a pane id for a listed pane), or ''
 * to cancel.
 */
async function pickTmuxPane(
  question: (prompt: string) => Promise<string>,
): Promise<string> {
  let shown = listTmuxPanes();
  if (shown.length === 0)
    return (await question('    Tmux pane target (Enter to cancel): ')).trim();
  while (true) {
    console.log('\n    Available tmux panes:');
    shown.forEach((p, idx) => {
      console.log(renderPaneRow(p, idx));
    });
    const answer = await question(
      '    Select pane [number, name or target · r=refresh · Enter=cancel]: ',
    );
    const live = listTmuxPanes();
    const pick = resolvePanePick(answer, shown, live);
    if (pick.kind === 'cancel') return '';
    if (pick.kind === 'target') return pick.target;
    if (pick.kind === 'pane') return pick.pane.id;
    if (pick.kind === 'gone')
      console.log(
        `    ⚠️  ${pick.pane.name} (${pick.pane.id}) is gone — the pane list changed. Current panes:`,
      );
    shown = live;
    if (shown.length === 0)
      return (
        await question('    Tmux pane target (Enter to cancel): ')
      ).trim();
  }
}

/**
 * The banner's one-line description: an operation's `description` is often a
 * page of usage notes, which pushed the first step off the screen.
 */
export function summarizeDescription(description: string | undefined): string {
  const lines = (description ?? '').split('\n').map((line) => line.trim());
  const first = lines.findIndex((line) => line !== '');
  if (first === -1) return '';
  const end = lines.findIndex((line, idx) => idx > first && line === '');
  const paragraph = lines.slice(first, end === -1 ? undefined : end).join(' ');
  const more = end !== -1 && lines.slice(end).some((line) => line !== '');
  return more ? `${paragraph} […]` : paragraph;
}

function attachSidecarPane(
  sessionId: string,
  target: string,
  verb: 'Attached' | 'Re-attached',
  sessions?: Operation['sessions'],
): TmuxPaneCapture | undefined {
  if (!validateTmuxTarget(target)) return undefined;
  const capture = new TmuxPaneCapture(sessionId, target);
  const paneId = capture.resolvePaneId();
  if (isOwnPane(paneId)) {
    console.warn(
      `⚠️  "${target}" is the pane samaritan itself runs in — attach the pane where you run commands (press [t] to pick one).\n`,
    );
    return undefined;
  }
  const { previousOwner } = capture.attach();
  // Save the stable pane id, never the positional target: after a pane closes
  // `work:0.0` can renumber onto a different pane (even samaritan's own).
  sessionManager.setAttachTarget(sessionId, paneId ?? target);
  console.log(`🔗 ${verb} capture to tmux pane: ${target}`);
  const names = Object.keys(sessions ?? {});
  if (names.length > 0) {
    // One attached pane serves every step: `sessions:` are not spawned and a
    // step's `session:` does not pick a different pane.
    console.log(
      `   ℹ️  sessions: (${names.join(', ')}) are not spawned with an attached pane — every step's [v]/[p] uses this pane. Press [t] to switch panes for a step.`,
    );
    // Their `env` is only set in panes samaritan spawns: say so, by name,
    // so nobody runs kubectl here believing KUBECONFIG came from the YAML.
    const envNames = [
      ...new Set(
        Object.values(sessions ?? {}).flatMap((c) => Object.keys(c?.env ?? {})),
      ),
    ];
    if (envNames.length > 0) {
      console.log(
        `   ⚠️  Their env is NOT set in this pane: ${envNames.join(', ')}. Export it here yourself if the steps need it.`,
      );
    }
  }
  if (previousOwner) console.warn(paneTakeoverWarning(previousOwner));
  console.log('');
  return capture;
}

/** True when `paneId` is the tmux pane this samaritan process runs in. */
function isOwnPane(paneId: string | undefined): boolean {
  return !!paneId && paneId === process.env.TMUX_PANE;
}

/** `samaritan session <id> (pid N)` — names the run that owns a pane's pipe. */
function describePaneOwner(owner: PaneOwner): string {
  return `samaritan session ${owner.captureId} (pid ${owner.pid})`;
}

/** Warning printed when attaching takes a pane over from another live run. */
function paneTakeoverWarning(owner: PaneOwner): string {
  return `⚠️  This pane was captured by ${describePaneOwner(owner)} — tmux allows one capture per pane, so that run's [v] now re-attaches and warns. Use one samaritan run per pane.`;
}

/**
 * The pane a sidecar run captures from instead of spawning `sessions:`:
 * `--attach`, else the one saved on a resumed session. Non-sidecar runs never
 * attach. One rule for `setupCapture` and the fail-fast name check.
 */
function sidecarAttachTarget(
  mode: ExecutionMode,
  attach: string | undefined,
  savedAttach?: string,
): string | undefined {
  return mode === 'sidecar' ? (attach ?? savedAttach) : undefined;
}

/**
 * Throw when `run.tmux_session` references a `${VAR}` this run can't resolve
 * — but only when the run will actually bootstrap `sessions:` (not when an
 * attached pane replaces them).
 */
export function assertTmuxSessionResolvable(
  operation: Operation,
  vars: Record<string, any>,
  attachTarget: string | undefined,
): void {
  const hasSessions = Object.keys(operation.sessions ?? {}).length > 0;
  if (!hasSessions || attachTarget) return;
  const missing = listUnresolvedTmuxSessionVars(
    operation.run?.tmux_session,
    vars,
  );
  if (missing.length > 0) {
    throw new Error(
      `run.tmux_session "${operation.run?.tmux_session}" references undefined variable(s): ${missing.join(', ')}\n` +
        `  Define them in variables: / common_variables:, or pass --var ${missing[0]}=<value>.`,
    );
  }
}

// ─── CLI commands ─────────────────────────────────────────────────────────────

const VALID_MODES: ExecutionMode[] = [
  'sidecar',
  'manual',
  'automatic',
  'hybrid',
];

const runCommand = new Command('run')
  .description('Execute an operation')
  .argument(
    '[operation]',
    'Operation file path (only --mock --from-run may leave it out: the file the run recorded)',
  )
  .option('-e, --env <environment>', 'Target environment')
  .option('--environment <environment>', 'Target environment (alias for --env)')
  .option(
    '-g, --group <group>',
    'Run one group of an operation that defines groups',
  )
  .option('--auto-approve', 'Auto-approve all manual steps and approvals')
  .option(
    '--dry-run',
    "Run and send nothing: print each step's resolved command and session, then the `validate --env` findings (lint included) and what was not checked. Exit 1 only on a validate error",
  )
  .option(
    '--mock',
    'Replay each step expect against its evidence.results output (no tmux); non-zero exit on failure',
  )
  .option(
    '--from-run <session-or-run>',
    'With --mock: replay against the outputs a recorded run captured (session id, run directory or events.jsonl) instead of evidence.results; environment and group come from the run',
  )
  .option(
    '--fail-on-skipped',
    'With --mock: exit 1 when a step with an expect was skipped (no or unreadable evidence) or nothing was evaluated',
  )
  .option(
    '--min-evaluated <n>',
    'With --mock: exit 1 when fewer than <n> steps had their expect evaluated',
  )
  .option(
    '-m, --mode <mode>',
    'Execution mode: sidecar | manual | automatic | hybrid',
    'sidecar',
  )
  .option(
    '--attach <tmux-target>',
    'Attach to an existing tmux pane for sidecar capture (e.g. mysession:0.0)',
  )
  .option(
    '--var <key=value>',
    'Override variable values',
    (value, previous: string[] = []) => [...previous, value],
  )
  .option(
    '--no-prompt',
    'Never ask for variables nothing defines: warn and leave them unresolved (a run only asks on a terminal)',
  )
  .option('-v, --verbose', 'Verbose output')
  .option('--continue-on-error', 'Continue execution even if steps fail')
  .option(
    '--report <dir>',
    'Write an extra copy of the evidence report to directory (format: --report-format)',
  )
  .addOption(
    new Option(
      '--report-format <format>',
      'Format of the --report copy; html is one self-contained file with screenshot/photo evidence embedded (default: markdown)',
    ).choices(REPORT_FORMATS),
  )
  .option(
    '--from-step <step>',
    'Start at this step: its number in the manual (e.g. 2.7), its id, or its name; earlier steps are recorded as skipped',
  )
  .option(
    '--no-require-evidence',
    'Allow completing a step whose evidence.required is true without capturing evidence',
  )
  .option(
    '--pic [name]',
    "Focus on steps assigned to this PIC (default: $USER); other operators' steps are auto-skipped",
  )
  .option(
    '--no-skip-others',
    "In --pic focus mode, keep other operators' steps visible/runnable instead of auto-skipping",
  )
  .action(async (operation: string | undefined, options: RunOptions) => {
    try {
      if (options.fromRun !== undefined && !options.mock) {
        console.error(
          '❌ --from-run replays a recorded run without executing anything: add --mock.',
        );
        process.exit(1);
      }
      if (
        options.mode &&
        !VALID_MODES.includes(options.mode as ExecutionMode)
      ) {
        console.error(
          `❌ Invalid mode "${options.mode}". Must be one of: ${VALID_MODES.join(' | ')}`,
        );
        process.exit(1);
      }
      if (options.reportFormat && !options.report) {
        console.error(
          '❌ --report-format sets the format of the --report copy; add --report <dir>.',
        );
        process.exit(1);
      }
      const runner = new OperationRunner();
      if (options.fromRun !== undefined) {
        await runner.runReplay(operation, options);
      } else if (operation === undefined) {
        console.error("error: missing required argument 'operation'");
        process.exit(1);
      } else if (options.mock) {
        await runner.runMock(operation, options);
      } else {
        await runner.runOperation(operation, options);
      }
    } catch (error: any) {
      console.error(`❌ Execution failed: ${describeParseError(error)}`);
      process.exit(1);
    }
  });

const resumeCommand = new Command('resume')
  .description('Resume a paused or failed operation session')
  .argument(
    '<session-id>',
    'Session ID to resume, or a unique leading part of it (as `sessions` prints it)',
  )
  .option('-v, --verbose', 'Verbose output')
  .option('--auto-approve', 'Auto-approve remaining manual steps')
  .option(
    '--from-step <step>',
    'Resume from this step: its number in the manual (e.g. 2.7), its id, or its name',
  )
  .option(
    '--attach <tmux-target>',
    'Sidecar: capture from this tmux pane (default: the pane the run was attached to)',
  )
  .option(
    '--no-require-evidence',
    'Allow completing a step whose evidence.required is true without capturing evidence',
  )
  .option(
    '--pic [name]',
    "Focus on steps assigned to this PIC (default: $USER); other operators' steps are auto-skipped (not persisted — re-supply on resume)",
  )
  .option(
    '--no-skip-others',
    "In --pic focus mode, keep other operators' steps visible/runnable instead of auto-skipping",
  )
  .action(async (sessionId: string, options: ResumeOptions) => {
    try {
      const runner = new OperationRunner();
      await runner.resumeSession(sessionId, options);
    } catch (error: any) {
      console.error(`❌ Resume failed: ${error.message}`);
      process.exit(1);
    }
  });

export { prepareFlatOperation, resumeCommand, runCommand };
