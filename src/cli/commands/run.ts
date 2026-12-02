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
  cleanTerminalOutput,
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
import { findShellVarRefs } from '../../lib/expect-lint';
import { buildEffectiveRollback } from '../../lib/global-rollback';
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
  generateReport,
  REPORT_EXTENSIONS,
  REPORT_FORMATS,
  type ReportFormat,
  renderReport,
} from '../../lib/report-generator';
import {
  type InterruptedStepRecap,
  interruptedStepRecap,
  type RecordedStep,
  type RunbookMismatch,
  recapLines,
  recapNote,
  recordedStatusOf,
  runbookMismatches,
} from '../../lib/resume-state';
import {
  filterRollbackByEnv,
  findNearestRollbackSource,
} from '../../lib/rollback';
import { withInheritedSessions } from '../../lib/session-inheritance';
import {
  buildStepRecords,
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
} from '../../lib/session-persistence';
import { SessionState } from '../../lib/session-state';
import {
  evidenceGateMessage,
  runCommandHeader,
  sidecarFlowLegend,
  stepActionHints,
  unavailableKeyMessage,
} from '../../lib/step-actions';
import { buildStepDepGraph, unmetNeeds } from '../../lib/step-deps';
import {
  childStepLabel,
  describeStepPosition,
  type PositionedStep,
  renderStepPickerRows,
  resolveStepPick,
  STEP_PICK_PROMPT,
  stepRef,
} from '../../lib/step-position';
import {
  mergeStepVariables,
  mergeStepVariant,
  shouldRenderStepForEnvironment,
  substituteExpectVars,
  substituteVariables,
} from '../../lib/step-resolution';
import {
  attachHintLines,
  bootstrapSessions,
  listTmuxPanes,
  TmuxPaneCapture,
  type TmuxSession,
  validateTmuxTarget,
} from '../../lib/tmux-session';
import {
  flattenRollbackSteps,
  renderAssertOutcome,
  renderCodeBlock,
  renderKeyHints,
  renderVerifyOutcome,
  StepController,
} from '../../lib/tui';
import {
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
import { parseOperationForGroup } from '../../operations/parser';
import { OperationValidator } from './validate';

/** What an operator-driven rollback achieved (recorded on `rollback_complete`). */
type RollbackStatus = 'completed' | 'partial' | 'not_executed';

// Single-key answers for a y/n confirmation (fire without Enter on a TTY).
const CONFIRM_KEYS: ReadonlySet<string> = new Set(['y', 'n']);
// Single-key actions on the all-steps-done completion screen.
const COMPLETION_KEYS: ReadonlySet<string> = new Set(['r', 'g']);
// Single-key actions on an operator-driven rollback step.
const ROLLBACK_ACTION_KEYS: ReadonlySet<string> = new Set([
  'p',
  'y',
  'c',
  'v',
  's',
  'a',
]);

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

interface FlatStep {
  step: Step;
  /** The name as written in the YAML; `needs` references match this one. */
  authoredName?: string;
  label: string;
  filteredByEnv?: boolean;
}

interface RunOptions {
  env?: string;
  group?: string;
  environment?: string;
  autoApprove?: boolean;
  dryRun?: boolean;
  mock?: boolean;
  failOnSkipped?: boolean;
  minEvaluated?: string;
  mode?: ExecutionMode;
  attach?: string;
  variables?: string[];
  /** `--var KEY=VALUE` (Commander names the option `var`). */
  var?: string[];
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

/** The flat step list as a run shows it, recorded on `session_start`. */
function recordedStepsOf(flatSteps: FlatStep[]): RecordedStep[] {
  return flatSteps.map((f) => ({ label: f.label, name: f.step.name }));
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

/** True when a step has at least one displayable content field of its own. */
function stepHasOwnContent(step: Step): boolean {
  return !!(
    step.command ||
    step.instruction ||
    step.script ||
    step.expect != null ||
    step.evidence
  );
}

/**
 * Flatten ALL steps (preserving authored step numbers) while marking those
 * excluded by the target environment so the run loop can auto-skip them
 * silently.  This replaces the old two-pass "filterStepsByEnv →
 * flattenStepsForExecution" approach, fixing the bug where `--from-step N`
 * referred to the post-filter position instead of the authored step N.
 *
 * Filtering rules (consistent with shouldRenderStepForEnvironment):
 *  - A step is self-filtered when its `when` list exists, is non-empty, and
 *    does not include `targetEnv`.
 *  - inheritFiltered propagates a parent's filter down to its children.
 *  - A parent whose children are ALL env-filtered is ALSO marked filteredByEnv
 *    UNLESS the parent itself carries own-content fields (Issue 1 fix).
 *
 * Each step is resolved with `mergeStepVariant(step, targetEnv)` here, once,
 * so everything downstream — display, `[p]`, `[v]`, evidence, rollback —
 * sees the same `variants.<env>` overrides `generate manual --env` renders.
 */
function flattenAndMarkForEnv(
  steps: Step[],
  targetEnv: string,
  prefix = '',
  inheritFiltered = false,
): FlatStep[] {
  const result: FlatStep[] = [];
  steps.forEach((authored, i) => {
    const step = mergeStepVariant(authored, targetEnv);
    const label = childStepLabel(prefix, i);
    const selfFiltered =
      inheritFiltered || !shouldRenderStepForEnvironment(step, targetEnv);

    if (step.sub_steps && step.sub_steps.length > 0) {
      const childResults = flattenAndMarkForEnv(
        step.sub_steps,
        targetEnv,
        label,
        selfFiltered,
      );
      const allChildrenFiltered =
        childResults.length > 0 && childResults.every((c) => c.filteredByEnv);
      const parentFiltered =
        selfFiltered || (allChildrenFiltered && !stepHasOwnContent(step));
      result.push({ step, label, filteredByEnv: parentFiltered || undefined });
      result.push(...childResults);
    } else {
      result.push({ step, label, filteredByEnv: selfFiltered || undefined });
    }
  });
  return result;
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

    if (result.failed > 0) {
      process.exit(1);
    }
    if (options.minEvaluated !== undefined) {
      const min = Number(options.minEvaluated);
      if (!Number.isInteger(min) || min < 0) {
        throw new Error('--min-evaluated needs a whole number ≥ 0');
      }
      if (result.evaluated < min) {
        console.log(
          `❌ --min-evaluated ${min}: only ${result.evaluated} expect(s) evaluated`,
        );
        process.exit(1);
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
      process.exit(1);
    }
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

    // A dry run reports condition errors with the other validate findings.
    if (!options.dryRun) {
      this.assertConditions(operation, targetEnv, resolvedVars, absFile);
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

    const context = {
      operationId: operation.id,
      environment: targetEnv,
      variables: resolvedVars,
      operator,
      sessionId: session.id,
      dryRun: options.dryRun || false,
      autoMode: executionMode === 'automatic' || options.autoApprove || false,
    };

    const { flatSteps, execOperation } = this.prepareFlatOperation(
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
        let tmuxSession: TmuxSession | undefined;
        let captureBackend: CaptureBackend | undefined;

        if (executionMode === 'sidecar' && options.attach) {
          // Sidecar + --attach: validate and attach to operator's pane
          captureBackend = attachSidecarPane(
            context.sessionId,
            options.attach,
            'Attached',
            operation.sessions,
          );
          if (!captureBackend) {
            console.warn(
              `⚠️  --attach target "${options.attach}" is not a valid tmux pane; continuing without capture.\n`,
            );
          }
        } else if (
          operation.sessions &&
          Object.keys(operation.sessions).length > 0
        ) {
          console.log('🖥️  Bootstrapping tmux sessions...');
          try {
            tmuxSession = await bootstrapSessions(
              context.sessionId,
              operation.sessions,
            );
            captureBackend = tmuxSession;
            console.log(
              `   Sessions: ${Object.keys(operation.sessions).join(', ')}`,
            );
            if (executionMode === 'sidecar') {
              for (const line of attachHintLines(
                `samaritan-${context.sessionId}`,
                !!process.env.TMUX,
              ))
                console.log(`   ${line}`);
            }
            console.log('');
          } catch (err: any) {
            console.warn(
              `⚠️  tmux bootstrap failed (${err.message}); falling back to prompt-only mode.\n`,
            );
          }
        } else if (executionMode === 'sidecar' && process.env.TMUX) {
          console.log(
            '💡 Tip: press [t] during a step to attach a tmux pane for [v] verify.\n',
          );
        }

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
    const priorEvents = readRunEvents(session.operation_file, session.id);
    const startIndex =
      options.fromStep !== undefined
        ? resolveFromStep(options.fromStep, flatSteps)
        : session.current_step_index;
    const mismatches = runbookMismatches(
      priorEvents,
      recordedStepsOf(flatSteps),
      startIndex,
    );
    if (mismatches.length > 0) {
      throw new Error(
        runbookChangedMessage(
          mismatches,
          session.operation_file,
          session.environment,
          session.group,
          mismatches.find((m) => m.index === startIndex)?.recorded ??
            flatSteps[startIndex]?.step.name,
        ),
      );
    }

    const executor = new OperationExecutor(execOperation, context);
    executor.excludeSteps(envFilteredIndices(flatSteps));
    sessionManager.associateExecutor(session.id, executor);

    this.setupEventHandlers(executor, { verbose: options.verbose });

    const resumeMode: ExecutionMode =
      (session.mode as ExecutionMode | undefined) ?? 'sidecar';
    // Same precedence as `run`: a sidecar run attached to the operator's pane
    // (`--attach` / `[t]`, saved on the session, or `resume --attach`)
    // re-attaches it — it must not come back on spawned `sessions:` windows.
    const attachTarget =
      resumeMode === 'sidecar'
        ? (options.attach ?? session.attach_target)
        : undefined;

    // Bootstrap tmux if the operation uses sessions
    let tmuxSession: TmuxSession | undefined;
    if (
      !attachTarget &&
      operation.sessions &&
      Object.keys(operation.sessions).length > 0
    ) {
      console.log('\n🖥️  Bootstrapping tmux sessions...');
      try {
        tmuxSession = await bootstrapSessions(session.id, operation.sessions);
        console.log(
          `   Sessions: ${Object.keys(operation.sessions).join(', ')}`,
        );
        if (resumeMode === 'sidecar') {
          for (const line of attachHintLines(
            `samaritan-${session.id}`,
            !!process.env.TMUX,
          ))
            console.log(`   ${line}`);
        }
        console.log('');
      } catch (err: any) {
        console.warn(
          `⚠️  tmux bootstrap failed (${err.message}); continuing without tmux.\n`,
        );
      }
    }

    // Sidecar: re-attach the pane the run was capturing from (`--attach` /
    // `[t]`, saved on the session), or the one given with `resume --attach`.
    let captureBackend: CaptureBackend | undefined = tmuxSession;
    if (attachTarget) {
      captureBackend = attachSidecarPane(
        session.id,
        attachTarget,
        options.attach ? 'Attached' : 'Re-attached',
        operation.sessions,
      );
      if (!captureBackend) {
        console.warn(
          options.attach
            ? `⚠️  --attach target "${attachTarget}" is not a valid tmux pane; continuing without capture.\n`
            : `⚠️  Saved tmux pane "${attachTarget}" no longer exists — press [t] to attach a pane for [v] verify.\n`,
        );
      }
    }

    console.log(
      `\n▶️  Resuming at ${stepRef(toPositioned(flatSteps), startIndex)}\n`,
    );
    // Each earlier step keeps the status the run recorded (a skipped step
    // stays skipped, so `needs` still gates on it); env-filtered steps are
    // excluded from the counts, as in an uninterrupted run.
    const recap = interruptedStepRecap(priorEvents, startIndex);
    executor.resumeFromIndex(startIndex, recordedStatusOf(priorEvents));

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
      recap ? { recap } : undefined,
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
    // All steps are included in flatSteps (with filteredByEnv flag) so that
    // authored step numbers are stable — `--from-step N` always means the Nth
    // step the author wrote, not the Nth step after env filtering.
    // A run always has one environment (and one group), so every `${VAR}` in
    // a step NAME can be resolved up front: the heading, `Next :`, the [b]/[j]
    // picker, `step_start` and so report.md all show `Deploy web-server`, not
    // `Deploy ${APP}`. The authored name is kept for `needs` matching.
    // `operation` comes from `parseOperationFile`, which already applied
    // `withInheritedSessions`: a sub-step's or rollback entry's `session` is
    // the one `[p]` uses, the manual shows and lint checks.
    const flatSteps = flattenAndMarkForEnv(operation.steps, targetEnv).map(
      (flat) => {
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
      },
    );
    return {
      flatSteps,
      execOperation: { ...operation, steps: flatSteps.map((f) => f.step) },
    };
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
    resumed?: { recap: InterruptedStepRecap },
  ): Promise<string> {
    const rl = createReadlineInterface({
      input: process.stdin,
      output: process.stdout,
    });
    // readline (terminal mode) echoes and edits the line itself, which needs
    // raw mode. The single-key readers leave the terminal cooked, where the
    // kernel echoed the answer too: every typed answer showed up twice.
    const question = (prompt: string): Promise<string> =>
      new Promise((resolve) => {
        const tty = !!process.stdin.isTTY;
        if (tty) process.stdin.setRawMode(true);
        rl.question(prompt, (answer) => {
          if (tty) process.stdin.setRawMode(false);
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

    // When the last bare Enter was acted on, for the double-Enter debounce.
    let lastBareEnterAt = 0;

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
        const finish = (value: string) => {
          settled = true;
          // Only CONSECUTIVE Enters count as a double press: any other key
          // (r, then a rollback choice, …) means the operator moved on.
          if (value !== '') lastBareEnterAt = 0;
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
            finish(buffer);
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
        const finish = (value: string | undefined) => {
          settled = true;
          if (pendingEnter) clearTimeout(pendingEnter);
          lastBareEnterAt = 0;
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
                () => finish(buffer.text),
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
      step: number,
      context?: string,
      indent = '    ',
    ): Promise<boolean> => {
      const stale = unrunPaste(lastPaste);
      if (!stale || stale.step !== step || stale.context !== context) {
        return true;
      }
      console.log(
        `\n${indent}⚠️  The command pasted into ${stale.backend.describeTarget(stale.sessionName)} was not run. It is still on the pane's input line: ${pastePreview(stale.command)}`,
      );
      if (!(await confirmKey(`${indent}Mark done anyway? [y / n=go back]: `))) {
        return false;
      }
      logger.emit({
        type: 'user_input',
        action: 'paste_not_run',
        step,
        actor: state.context.operator,
        command: stale.command,
        ...(context ? { context } : {}),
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
      step: number,
      confirm: ResolvedConfirm | undefined,
      context?: string,
    ): Promise<boolean> => {
      if (!confirm) return true;
      const base = {
        type: 'user_input' as const,
        step,
        actor: state.context.operator,
        prompt: confirm.prompt,
        ...(context ? { context } : {}),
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
    // iterates. Drives forward-gating and dependents-aware [r] rollback. Built
    // once; the topology never changes during a run. v1 honors `needs` on
    // TOP-LEVEL steps only (matching validate), so sub-step entries (labels with
    // a letter suffix, e.g. "1a") have their outgoing needs cleared here.
    const depGraph = buildStepDepGraph(
      executor.getState().steps.map((s, idx) => {
        const flat = flatSteps[idx];
        const isTopLevel = /^\d+$/.test(flat?.label ?? '');
        // `needs` names a step as the author wrote it (`Deploy ${APP}`), so
        // the graph matches on the authored name, not the resolved one.
        const authored = flat?.authoredName
          ? { ...s.step, name: flat.authoredName }
          : s.step;
        return isTopLevel ? authored : { ...authored, needs: undefined };
      }),
    );
    const stepIsCompleted = (idx: number): boolean =>
      executor.getState().steps[idx]?.status === 'completed';

    // Persist progress after each interactive step action. The executor emits
    // step_completed BEFORE it advances currentStepIndex, so the event-driven
    // save in SessionManager records a stale index — this explicit sync
    // persists the post-advance state so `samaritan resume` continues at the
    // right step instead of repeating the one just completed.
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
        buildStepRecords(readEvents(logger.path)),
      );
    };

    // Record an approve/reject decision: prompt for an optional rationale,
    // log it to the audit stream, and persist an ApprovalRecord. Shared by
    // both branches so the audit/approval shape stays in one place.
    const recordApprovalDecision = async (
      stepIndex: number,
      step: { id?: string },
      approved: boolean,
    ): Promise<void> => {
      const rationale = (await question('    Rationale (optional): ')).trim();
      logger.emit({
        type: 'user_input',
        action: approved ? 'approved' : 'rejected',
        step: stepIndex,
        actor: state.context.operator,
        ...(rationale ? { rationale } : {}),
      });
      sessionManager.addApprovalRecord(state.context.sessionId, {
        step_id: step.id ?? String(stepIndex),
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
    // The step whose latest [v] passed, for advance_on_pass.
    let verifyPassedStep: number | undefined;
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
    /** After a [p] paste: snapshot the pane and arm [y]. True when armed. */
    const armAfterPaste = async (
      backend: CaptureBackend,
      sessionName: string,
      command: string,
      where: string,
      beforePaste: PaneState | undefined,
    ): Promise<boolean> => {
      armedEnter = undefined;
      if (!backend.paneState || !backend.sendEnter) return false;
      const offset = await waitForPaneQuiet(backend, sessionName);
      const armed = armEnter(command, backend.paneState(sessionName), offset);
      if ('reason' in armed) {
        console.log(`    ℹ️  [y] not offered: ${armed.reason}.`);
        return false;
      }
      armedEnter = {
        ...armed,
        where,
        sessionName,
        backend,
        promptRow: beforePaste?.cursorLine,
      };
      return true;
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
    const pressArmedEnter = (
      where: string,
      step: number,
      context?: string,
    ): RunWatch | undefined => {
      const armed = armedEnter;
      if (!armed || armed.where !== where) {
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
        step,
        session: armed.backend.describeTarget(armed.sessionName),
        command: armed.command,
        actor: state.context.operator,
        ...(context ? { context } : {}),
      });
      console.log(
        `    ⏎  Enter sent to ${armed.backend.describeTarget(armed.sessionName)}.`,
      );
      return {
        promptRow: armed.promptRow,
        shell: armed.state.currentCommand,
        offsetAtEnter: armed.offset,
      };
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
      console.log(
        `    ⏳ Running…${verifyNext ? ' verify follows when it finishes' : ''} · any key: stop waiting`,
      );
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
          if (result === 'running') continue;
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
          else console.log('    ✔  Finished.');
          return result;
        }
        console.log(
          '    ↩  Stopped waiting — press [v] once the command is done.',
        );
        return 'key';
      } finally {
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
      stepIndex: number,
      context?: string,
    ): Promise<boolean> => {
      console.log(`\n    ❓ Condition: ${text}`);
      const holds = await confirmKey(
        '    Does it hold? [y=yes, run it / N=no, skip it]: ',
      );
      logger.emit({
        type: 'condition_answered',
        step: stepIndex,
        condition: text,
        answer: holds,
        actor: state.context.operator,
        ...(context ? { context } : {}),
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

    // Resolve ${VAR} in a rollback tree (command/instruction, recursively) so
    // what is sent, pasted, shown and logged is what actually runs — never a
    // literal `${REGION}`. `ownerVars` are the owning step's variables.
    const resolveRollbackTree = (
      rbSteps: RollbackStep[],
      ownerVars?: Record<string, any>,
    ): RollbackStep[] =>
      rbSteps.map((rb) => {
        const scope = { ...ownerVars, ...rb.variables };
        return {
          ...rb,
          name: tryResolve(rb.name, scope),
          command: tryResolve(rb.command, scope),
          instruction: tryResolve(rb.instruction, scope),
          sub_steps: rb.sub_steps
            ? resolveRollbackTree(rb.sub_steps, scope)
            : undefined,
        };
      });

    // Rollback delivery. Only a non-sidecar run with spawn-own tmux sessions
    // sends rollback commands itself (send + Enter, like its forward steps).
    // Everything else — sidecar (`--attach`, `[t]`, spawn-own) and manual
    // without tmux — is OPERATOR-DRIVEN, exactly like a forward step: each
    // command is shown, `[p]` pastes it into the attached pane (bracketed, no
    // Enter), `[v]` verifies its `expect`, and the operator confirms it ran.
    // The recorded status reflects what was confirmed, never an assumed success.
    const autoSendsRollback = (): boolean =>
      mode !== 'sidecar' && !!tmuxSession && !!controller;

    const runRollback = async (
      rbSteps: RollbackStep[],
      stepIndex: number,
      context: 'rollback' | 'global' | 'nearest',
      ownerVars?: Record<string, any>,
    ): Promise<RollbackStatus> => {
      const resolved = resolveRollbackTree(rbSteps, ownerVars);
      // A conditional entry is decided one entry at a time, with the answer
      // recorded: only the operator-driven path can do that.
      const conditional = flattenRollbackSteps(resolved).some(
        (rb) => rb.if !== undefined || !!rb.ask_if,
      );
      if (conditional && autoSendsRollback()) {
        console.log(
          '    ↩  This rollback has conditions (if:/ask_if:): each entry is shown for you to run.',
        );
      }
      if (autoSendsRollback() && controller && !conditional) {
        console.log(`    🔄 Sending rollback to tmux...`);
        await controller.runRollbackSteps(
          resolved,
          stepIndex,
          state.context.operator,
          context,
        );
        console.log('    ↩  Rollback sent.');
        return 'completed';
      }
      return runOperatorRollback(resolved, stepIndex, context, ownerVars);
    };

    const runOperatorRollback = async (
      resolved: RollbackStep[],
      stepIndex: number,
      context: 'rollback' | 'global' | 'nearest',
      ownerVars?: Record<string, any>,
    ): Promise<RollbackStatus> => {
      const entries = flattenRollbackSteps(resolved).filter(
        (rb) => rb.command || rb.instruction,
      );
      logger.emit({
        type: 'rollback_start',
        step: stepIndex,
        triggered_by: state.context.operator,
        context,
      });
      let executed = 0;
      let skipped = 0;
      let notApplicable = 0;
      let aborted = false;
      // Status of each entry so far, for the next entry's `if:`.
      const entryStatus: string[] = [];

      for (let k = 0; k < entries.length; k++) {
        const rb = entries[k];
        const cmd = rb.command;
        const entryVars = { ...ownerVars, ...rb.variables };
        // `if:` / `ask_if:` — before the entry's command is shown or [p]/[y]
        // offered. `success()` reads the entry just before; `steps.<id>`
        // reads an earlier entry of this list, else a forward step.
        const machine = evaluateIf(rb.if, {
          previous: k > 0 ? entryStatus[k - 1] : undefined,
          stepStatus: (id) => {
            for (let j = k - 1; j >= 0; j--) {
              if (entries[j].id === id) return entryStatus[j];
            }
            return forwardStatusById(id);
          },
          variable: (name) => conditionVars(rb.variables, ownerVars)[name],
        });
        const entryHeader = `\n    ↩  Rollback ${k + 1}/${entries.length}${rb.name ? `: ${rb.name}` : ''}`;
        let headerShown = false;
        let conditionReason: string | undefined;
        if (!machine.run) {
          console.log(entryHeader);
          console.log(`    ⏭  Skipped — condition not met: ${machine.reason}`);
          conditionReason = machine.reason;
        } else if (rb.ask_if) {
          console.log(entryHeader);
          headerShown = true;
          const asked = tryResolve(rb.ask_if, entryVars) ?? '';
          if (!(await askIfHolds(asked, stepIndex, context))) {
            conditionReason = `ask_if: ${asked} — answered no`;
          }
        }
        if (conditionReason) {
          logger.emit({
            type: 'rollback_step',
            step: stepIndex,
            context,
            index: k,
            outcome: 'skipped',
            reason: conditionReason,
            ...(rb.name ? { name: rb.name } : {}),
            command: cmd ?? rb.instruction,
            ...(cmd ? {} : { instruction: true }),
            actor: state.context.operator,
          });
          entryStatus[k] = 'skipped';
          notApplicable += 1;
          continue;
        }
        const sessionName = rb.session ?? 'default';
        repairCapture(sessionName);
        const backend = captureRef.backend;
        const canCapture = !!backend?.hasTarget(sessionName);
        const target = canCapture
          ? (backend as CaptureBackend).describeTarget(sessionName)
          : undefined;
        const offset = canCapture
          ? (backend as CaptureBackend).currentOffset(sessionName)
          : 0;
        const canPaste = !!(cmd && canCapture && backend?.pasteCommand);
        // [y] only ever presses Enter for a paste made from THIS entry.
        const rbWhere = `rollback:${context}:${stepIndex}:${k}`;
        armedEnter = undefined;
        const rbExpect = rb.expect
          ? substituteExpectVars(
              rb.expect,
              {
                ...getBuiltinVariables({ startTime: runStartedAt }),
                ...vars,
              },
              { ...ownerVars, ...rb.variables },
            )
          : undefined;

        if (!headerShown) console.log(entryHeader);
        if (rb.instruction) console.log(`    ${rb.instruction}`);
        if (cmd) console.log(renderCodeBlock(cmd));
        if (rbExpect)
          console.log(`    Expected: ${renderExpectDescription(rbExpect)}`);
        logger.emit({
          type: 'command_displayed',
          step: stepIndex,
          session: target ?? sessionName,
          command: cmd ?? rb.instruction,
          context,
          ...(rb.name ? { name: rb.name } : {}),
          ...(cmd ? {} : { instruction: true }),
        });

        let outcome: 'executed' | 'skipped' | 'aborted' | undefined;
        let verified: boolean | undefined;
        while (!outcome) {
          console.log(
            `\n${renderKeyHints([
              ...(isArmedAt(rbWhere) ? [{ key: 'y', label: 'run it' }] : []),
              { key: '↵', label: cmd ? 'done — I ran it' : 'done' },
              ...(canPaste ? [{ key: 'p', label: 'paste into pane' }] : []),
              ...(cmd ? [{ key: 'c', label: 'copy' }] : []),
              ...(rbExpect && canCapture
                ? [{ key: 'v', label: 'verify' }]
                : []),
              { key: 's', label: 'skip' },
              { key: 'a', label: 'abort rollback' },
            ])}`,
          );
          let choice = (await readActionKey(ROLLBACK_ACTION_KEYS))
            .trim()
            .toLowerCase();
          if (choice === 'p' && canPaste && cmd && backend?.pasteCommand) {
            if (blockedByUnrunPaste()) continue;
            const beforePaste = backend.paneState?.(sessionName);
            backend.pasteCommand(sessionName, cmd);
            lastPaste = {
              backend,
              sessionName,
              command: cmd,
              step: stepIndex,
              context,
            };
            logger.emit({
              type: 'user_input',
              action: 'send_to_pane',
              step: stepIndex,
              session: target ?? sessionName,
              command: cmd,
              actor: state.context.operator,
              context,
            });
            const armed = await armAfterPaste(
              backend,
              sessionName,
              cmd,
              rbWhere,
              beforePaste,
            );
            console.log(
              armed
                ? `    ⌨️  Pasted into ${target} — review it there, then [y] to run it${rbExpect && canCapture ? ' (verify follows)' : ''}.`
                : `    ⌨️  Pasted into ${target} — review it, press Enter there to run, then ${rbExpect ? '[v] to verify or ' : ''}↵ here.`,
            );
            continue;
          }
          if (choice === 'y') {
            const verifyNext = !!(rbExpect && canCapture && controller);
            const watch = pressArmedEnter(rbWhere, stepIndex, context);
            if (!watch || !backend) continue;
            const end = await waitForCommand(
              backend,
              sessionName,
              watch,
              verifyNext,
            );
            if (end === 'key' || end === 'gone' || !verifyNext) continue;
            choice = 'v'; // auto-verify: fall through to the [v] branch
          }
          if (choice === 'c' && cmd) {
            await copyCommand(cmd, '    ');
            continue;
          }
          if (choice === 'v' && rbExpect && canCapture && controller) {
            const raw = (backend as CaptureBackend).readOutput(
              sessionName,
              offset,
            );
            try {
              const { detailed } = controller.verifyOutput(
                { name: rb.name ?? 'rollback', expect: rbExpect } as Step,
                stepIndex,
                raw,
                cmd,
                backend?.promptLine?.(sessionName),
                context,
              );
              if (detailed) {
                verified = detailed.pass;
                console.log(renderVerifyOutcome(detailed, rbExpect));
              }
            } catch (err: any) {
              console.log(`    ⚠️  Could not verify: ${err.message}`);
            }
            continue;
          }
          if (choice === 's' || choice === 'skip') outcome = 'skipped';
          else if (choice === 'a' || choice === 'abort') outcome = 'aborted';
          else if (
            (await confirmDoneWithUnrunPaste(stepIndex, context)) &&
            (await askConfirm(
              stepIndex,
              normalizeConfirm(rb.confirm, (text) =>
                substituteVariables(
                  text,
                  {
                    ...getBuiltinVariables({ startTime: runStartedAt }),
                    ...vars,
                  },
                  { ...ownerVars, ...rb.variables },
                ),
              ),
              context,
            ))
          ) {
            outcome = 'executed';
          }
        }

        logger.emit({
          type: 'rollback_step',
          step: stepIndex,
          context,
          index: k,
          outcome,
          actor: state.context.operator,
          ...(verified !== undefined ? { verified } : {}),
        });
        entryStatus[k] = outcome === 'executed' ? 'completed' : 'skipped';
        if (outcome === 'executed') executed += 1;
        else if (outcome === 'skipped') skipped += 1;
        else {
          aborted = true;
          break;
        }
      }

      const total = entries.length;
      // Entries whose condition did not hold were not part of this rollback:
      // it is complete when every entry that applied was run.
      const applicable = total - notApplicable;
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
        ...(aborted ? { aborted: true } : {}),
      });
      console.log(
        applicable === 0 && notApplicable > 0
          ? `    ↩  Nothing rolled back — no entry's condition held (${notApplicable} skipped by condition).`
          : status === 'completed'
            ? `    ↩  Rollback complete — ${executed}/${applicable} step(s) run by the operator${notApplicableNote}.`
            : `    ⚠️  Rollback NOT complete — ${executed}/${applicable} step(s) confirmed run${skipped ? `, ${skipped} skipped` : ''}${notApplicableNote}${aborted ? ', aborted' : ''}.`,
      );
      return status;
    };

    const doRollback = async (step: Step, i: number): Promise<void> => {
      // Filter rollback entries to those applicable to the current environment.
      const envRollback = filterRollbackByEnv(step.rollback ?? [], targetEnv);
      const stateSteps = executor.getState().steps;

      if (envRollback.length > 0) {
        console.log('    🔄 Initiating rollback...');
        await runRollback(envRollback, i, 'rollback', step.variables);
        return;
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
        return;
      }
      const sourceStep = stateSteps[nearest.stepIndex].step;
      const label = flatSteps[nearest.stepIndex].label;
      console.log('\n    This step has no rollback.');
      for (const rb of flattenRollbackSteps(
        resolveRollbackTree(nearest.rollback, sourceStep.variables),
      )) {
        if (rb.command) console.log(`      $ ${rb.command}`);
      }
      const ans = (
        await question(
          `    Nearest rollback comes from step [${label}] "${sourceStep.name}" — run it? [y/N]: `,
        )
      )
        .trim()
        .toLowerCase();
      if (ans === 'y' || ans === 'yes') {
        await runRollback(nearest.rollback, i, 'nearest', sourceStep.variables);
        return;
      }
      console.log('    ↩  Skipped.');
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
      const rbSteps = filterRollbackByEnv(
        buildEffectiveRollback(operation.rollback, completed),
        targetEnv,
      );
      if (rbSteps.length === 0) {
        console.log(
          '    ℹ️  Nothing to roll back globally (no rollback plan and no completed steps with rollback).',
        );
        return false;
      }

      console.log(
        '\n    🔄 Global rollback will run the following (reverse order):',
      );
      for (const rb of flattenRollbackSteps(resolveRollbackTree(rbSteps))) {
        const cmd = rb.command
          ? `$ ${rb.command}`
          : rb.instruction
            ? `(manual) ${rb.instruction}`
            : '';
        const label = rb.name ?? '';
        console.log(
          `      • ${label}${label && cmd ? ' — ' : ''}${cmd}`.trimEnd(),
        );
      }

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
      stepIndex: number,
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
        const keys = new Set(['o', 'r']);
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
          'r=rollback',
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
          const reason = await question('    Reason for override: ');
          logger.emit({
            type: 'user_input',
            action: 'override',
            step: stepIndex,
            actor: state.context.operator,
            reason: reason.trim(),
          });
          console.log('    ⚠️  Override accepted.');
          return 'override';
        }
        if (isRollback(oc)) return 'rollback';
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
        return 'stop';
      }
    };

    const promptAction = async (
      hints: Array<{ key: string; label: string }>,
      commandToCopy?: string,
    ): Promise<string> => {
      console.log(`\n${renderKeyHints(hints)}`);
      const ans = await readActionKey();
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
      stepIndex: number,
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
        step_id: String(stepIndex),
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
        step: stepIndex,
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

    const stepEvidence = (stepIndex: number): EvidenceItem[] =>
      (
        sessionManager.getSession(state.context.sessionId)?.evidence ?? []
      ).filter((e) => e.step_id === String(stepIndex));

    // Whether step i requires evidence, none has been captured yet, and
    // enforcement is enabled (default on; --no-require-evidence disables it).
    const needsEvidenceGate = (stepIndex: number, s: Step): boolean =>
      requireEvidence &&
      !!s.evidence?.required &&
      stepEvidence(stepIndex).length === 0;

    // Remove a previously captured evidence item from the current step — lists
    // the step's evidence, lets the operator pick one, and deletes any copied
    // file from the session's evidence directory along with the session record.
    const removeStepEvidence = async (stepIndex: number): Promise<void> => {
      const items = stepEvidence(stepIndex);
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
        step: stepIndex,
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
    const autoVerifiedSteps = new Set<number>();

    // Close the loop between expect and evidence: a PASSING [v] verify records
    // the verified pane output as command_output evidence (once per step), so
    // the output you checked also becomes the output you keep.
    const captureVerifiedEvidence = (
      stepIndex: number,
      output: string,
      captureScreen?: () => string | undefined,
    ): void => {
      if (autoVerifiedSteps.has(stepIndex) || !output.trim()) return;
      autoVerifiedSteps.add(stepIndex);

      // Prefer the pane's rendered SCREEN (capture-pane -p -J) over the raw
      // pipe-pane slice used for assertion: the screen is clean text with no
      // ANSI/cursor-move/redraw noise, so the report reads well. Fall back to a
      // cleaned copy of the raw slice when the backend can't produce a screen.
      const screen = captureScreen?.();
      const evidenceOutput = (screen ?? cleanTerminalOutput(output)).trim();
      if (!evidenceOutput) return;

      const item = buildVerifiedEvidenceItem(
        stepIndex,
        evidenceOutput,
        state.context.operator,
      );

      sessionManager.addEvidence(state.context.sessionId, item);
      logger.emit({
        type: 'evidence_captured',
        step: stepIndex,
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
      stepIndex: number,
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
          stepIndex,
          output,
          commandToCopy,
          readPromptLine?.(),
        );

        if (!assertResult || !detailed) return;

        console.log(
          renderVerifyOutcome(detailed, displayExpect ?? step.expect, {
            expand,
          }),
        );

        if (assertResult.pass) {
          captureVerifiedEvidence(stepIndex, output, captureScreen);
          verifyPassedStep = stepIndex;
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

        const action = await promptAssertFailureAction(stepIndex, {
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
        if (action === 'rollback') {
          await doRollback(step, stepIndex);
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

    try {
      const steps = executor.getState().steps;
      // ONE step number in the run: the manual's (`flatSteps[k].label`).
      // Every picker, message, event note and the report use it via `ref`.
      const pickableSteps = toPositioned(flatSteps);
      const ref = (k: number): string => stepRef(pickableSteps, k);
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
      const logSkip = (k: number, reason?: string): void => {
        logger.emit({
          type: 'step_skip',
          step: k,
          label: labelOf(k),
          name: flatSteps[k].step.name,
          ...(reason ? { reason } : {}),
        });
      };

      // A condition that does not hold skips the step AND, for a section
      // (a step with sub-steps), everything under it. Returns the last flat
      // index skipped, so the loop continues after it.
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
      for (let k = 0; k < startIndex; k++) {
        // Env-filtered steps were auto-skipped silently — exclude them from
        // the report's initial skip list to keep the log clean.
        if (steps[k].status === 'skipped' && !flatSteps[k].filteredByEnv)
          logSkip(k);
      }

      // Steps whose unmet-needs gate we've already bounced off once — prevents an
      // infinite go-back loop under piped/EOF stdin (empty answer = go back).
      const gatedBackOnce = new Set<number>();

      // Set by [b] → "re-run only": the step to come back to once the revisited
      // step is done. The steps in between keep their status (#117).
      let returnTo: number | undefined;
      let revisiting = -1;

      stepLoop: for (let i = startIndex; i < steps.length; i++) {
        // A paste armed for [y] never carries over to another step (or back
        // to this one via [b]).
        armedEnter = undefined;
        // Wait until the loop has moved PAST the revisited step (done, skipped
        // or rolled back), then go straight back.
        if (returnTo !== undefined && i > revisiting) {
          if (i < returnTo) {
            const back = returnTo;
            returnTo = undefined;
            executor.returnToStep(back);
            persistProgress();
            logger.emit({
              type: 'user_input',
              action: 'rerun_return',
              step: back,
              actor: state.context.operator,
              notes: `back at ${ref(back)}`,
            });
            console.log(
              `\n    ↪  Back at ${ref(back)}. The steps in between keep their status.`,
            );
            i = back - 1;
            continue;
          }
          returnTo = undefined;
        }
        const { step } = steps[i];
        // Heading uses the single-env manual's dotted number (`Step 10.2`)
        // plus the flat progress position, so the sidecar maps 1:1 onto the
        // `generate manual --env` output the operator has open.
        const position = describeStepPosition(
          flatSteps.map((f) => ({ ...f, name: f.step.name })),
          i,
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
          !(step.sub_steps && step.sub_steps.length > 0) &&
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
        // values it read as the recorded reason.
        const machine = evaluateIf(step.if, {
          previous: previousForwardStatus(i),
          stepStatus: forwardStatusById,
          variable: (name) => conditionVars(step.variables)[name],
        });
        if (!machine.run) {
          console.log(`\n${DIVIDER}`);
          console.log(`${stepNum} ${typeLabel}: ${step.name}`);
          console.log(`    ⏭  Skipped — condition not met: ${machine.reason}`);
          i = skipForCondition(i, machine.reason);
          continue;
        }

        // Forward gating: if this step's `needs` aren't all completed (e.g. a
        // dependency was skipped by [j] jump or --from-step), warn and offer to
        // go back. Skipped ≠ completed. Operator agency: [y] proceeds anyway.
        const missing = unmetNeeds(depGraph, i, stepIsCompleted);
        if (missing.length > 0) {
          const firstUnmet = missing[0];
          const missingLabels = missing
            .map((k) => `${steps[k].step.name} (${steps[k].status})`)
            .join(', ');
          console.log(`\n${DIVIDER}`);
          console.log(`${stepNum} ${typeLabel}: ${step.name}`);
          console.log(`    ⚠️  This step needs: ${missingLabels}`);
          const proceed = (
            await question(
              `    Start anyway? [y=proceed / Enter=go back to "${steps[firstUnmet].step.name}"]: `,
            )
          )
            .trim()
            .toLowerCase();
          if (proceed === 'y' || proceed === 'yes') {
            logger.emit({
              type: 'user_input',
              action: 'needs_override',
              step: i,
              actor: state.context.operator,
              notes: `unmet needs: ${missingLabels}`,
            });
          } else if (gatedBackOnce.has(i)) {
            // Already went back from this gate once and returned unsatisfied —
            // proceed to avoid an infinite bounce (piped/EOF stdin).
            logger.emit({
              type: 'user_input',
              action: 'needs_override',
              step: i,
              actor: state.context.operator,
              notes: `unmet needs (auto-proceed after go-back): ${missingLabels}`,
            });
          } else {
            gatedBackOnce.add(i);
            logger.emit({
              type: 'user_input',
              action: 'back',
              step: i,
              actor: state.context.operator,
              notes: `go back to unmet dependency: ${steps[firstUnmet].step.name}`,
            });
            executor.goToStep(firstUnmet);
            persistProgress();
            i = firstUnmet - 1;
            continue;
          }
        }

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
        sessionManager.setCurrentStepLabel(state.context.sessionId, labelOf(i));

        // What is on the clipboard now: [e] offers what is copied after this.
        clipboardAtStepStart = lookAtClipboard();

        // Emit step_start for every step so the report can reconstruct the timeline
        logger.emit({
          type: 'step_start',
          step: i,
          label: labelOf(i),
          name: step.name,
          pic: step.pic,
          reviewer: step.reviewer,
        });

        console.log(`\n${DIVIDER}`);
        console.log(`${stepNum} ${typeLabel}: ${step.name}`);
        if (position.parent) console.log(`    Section  : ${position.parent}`);
        console.log(
          returnTo !== undefined && i === revisiting
            ? `    Next     : back to ${ref(returnTo)} (re-running this step only)`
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
        if (resumed && resumed.recap.index === i && !resumedRecapShown) {
          resumedRecapShown = true;
          console.log('');
          for (const line of recapLines(resumed.recap)) {
            console.log(`    ${line}`);
          }
          logger.emit({
            type: 'user_input',
            action: 'resumed_after_abort',
            step: i,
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
          if (!(await askIfHolds(asked, i))) {
            i = skipForCondition(i, `ask_if: ${asked} — answered no`);
            continue;
          }
        }

        // Parent steps (those with sub_steps) are section headers — show any
        // instruction as context then auto-advance; the sub_steps follow.
        if (step.sub_steps && step.sub_steps.length > 0) {
          if (resolvedInstruction) console.log(`\n    ${resolvedInstruction}`);
          console.log('    ▶  (section — sub-steps follow)');
          await executor.executeStepManually(i, 'section header');
          persistProgress();
          logger.emit({ type: 'step_complete', step: i });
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
            const choice = await promptAction(
              [
                { key: '↵', label: 'send' },
                { key: 'c', label: 'copy' },
                { key: 's', label: 'skip' },
                { key: 'r', label: 'rollback' },
                ...globalRollbackMenuItem,
                { key: 'q', label: 'quit' },
              ],
              resolvedCommand,
            );
            if (isQuit(choice)) {
              executor.cancel();
              console.log('\n⛔ Execution aborted by operator.');
              break;
            }
            if (isGlobalRollback(choice)) {
              if (await doGlobalRollback(i)) break;
              continue;
            }
            if (isRollback(choice)) {
              await doRollback(step, i);
              continue;
            }
            if (isSkip(choice)) {
              executor.skipStep(i);
              // Logged, or the report shows an operator skip as an unfinished step.
              logSkip(i);
              console.log('    ⏭  Skipped.');
              continue;
            }
            await controller.sendCommand(step.session, resolvedCommand, i);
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
                await controller.runVerify(step, i);
              if (assertResult) {
                console.log(renderAssertOutcome(assertResult));
                if (!assertResult.pass) {
                  const action = await promptAssertFailureAction(i, {
                    commandToCopy: resolvedCommand,
                    quitKey: true,
                  });
                  if (action === 'rollback') {
                    await doRollback(step, i);
                    continue;
                  }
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
                step: i,
                actor: state.context.operator,
              });
            }
            controller.completeStep(i);
          } else {
            // prompt-only automatic step
            const choice = await promptAction(
              [
                { key: '↵', label: 'confirm' },
                ...(resolvedCommand ? [{ key: 'c', label: 'copy' }] : []),
                { key: 's', label: 'skip' },
                { key: 'r', label: 'rollback' },
                ...globalRollbackMenuItem,
                { key: 'q', label: 'quit' },
              ],
              resolvedCommand,
            );
            if (isQuit(choice)) {
              executor.cancel();
              console.log('\n⛔ Execution aborted by operator.');
              break;
            }
            if (isGlobalRollback(choice)) {
              if (await doGlobalRollback(i)) break;
              continue;
            }
            if (isRollback(choice)) {
              await doRollback(step, i);
              continue;
            }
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
              step: i,
              actor: state.context.operator,
            });
            logger.emit({ type: 'step_complete', step: i });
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
              logger.emit({
                type: 'command_displayed',
                step: i,
                session: sessionName,
                command: resolvedCommand,
              });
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
            if (isSidecarAutomatic && runnableCommand) {
              const sessionName = step.session ?? 'default';
              logger.emit({
                type: 'command_displayed',
                step: i,
                session: sessionName,
                command: runnableCommand,
              });
            }
          }

          // Baseline the capture offset at the start of each step.
          // Uses captureRef so [t] can swap the backend and this closure stays fresh.
          const sessionName = step.session ?? 'default';
          // Repair a stolen/closed pipe BEFORE baselining, so this step's
          // output is captured in full. A new step also forgets the previous
          // paste anchor: its command has not been pasted yet.
          repairCapture(sessionName);
          captureRef.interrupted = false;
          captureRef.pasteAnchor = undefined;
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
            const beforePaste = backend.paneState?.(sessionName);
            // Anchor [v] to this paste: only output after it counts.
            recordPasteAnchor(backend, sessionName, beforePaste);
            backend.pasteCommand(sessionName, runnableCommand);
            lastPaste = {
              backend,
              sessionName,
              command: runnableCommand,
              step: i,
            };
            // Recorded as a user_input breadcrumb (not command_sent): sidecar
            // never executes, so folding it into the step's command list would
            // render a misleading duplicate "Command sent" row in the report.
            logger.emit({
              type: 'user_input',
              action: 'send_to_pane',
              step: i,
              session: sessionName,
              command: runnableCommand,
              actor: state.context.operator,
            });
            const armed = await armAfterPaste(
              backend,
              sessionName,
              runnableCommand,
              `step:${i}`,
              beforePaste,
            );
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
          // [y] — the guarded Enter for this step's armed paste, then wait for
          // the command to finish. `undefined` = Enter not sent.
          const runArmedStepPaste = async (): Promise<
            'prompt' | 'quiet' | 'gone' | 'key' | undefined
          > => {
            const backend = captureRef.backend;
            const watch = pressArmedEnter(`step:${i}`, i);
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
            if (!isArmedAt(`step:${i}`)) return false;
            const end = await runArmedStepPaste();
            return end === 'prompt' || end === 'quiet';
          };
          // After a verify: with run.advance_on_pass a PASS completes the step.
          const verifyThenMaybeAdvance = async (): Promise<boolean> => {
            verifyPassedStep = undefined;
            await verifyStep();
            return advanceOnPass && verifyPassedStep === i;
          };
          const verifyStep = (): Promise<void> =>
            verifyManualOutput(
              step,
              i,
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
          // Stray-Enter guard: ↵ on a sidecar step whose pane shows nothing
          // pasted and nothing run since the step started (typically the
          // second Enter after a verify PASS landing on the NEXT step). A
          // command typed by hand produces output, so it never asks.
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
            const output = captureSinceStepStart();
            if (output === undefined || output.trim()) return true;
            console.log(
              `\n    ⚠️  Nothing was pasted or run in ${backend.describeTarget(sessionName)} since this step started.`,
            );
            if (!(await confirmKey('    Mark done anyway? [y / n=go back]: ')))
              return false;
            logger.emit({
              type: 'user_input',
              action: 'done_without_run',
              step: i,
              actor: state.context.operator,
            });
            return true;
          };

          let manualNotes = '';
          // Set by the [b] back / [j] jump actions: the index to navigate to.
          // Handled right after the inner loop so step execution is bypassed.
          // navIsJump distinguishes a forward jump (skip intermediate steps)
          // from a backward rewind (reset later steps to pending).
          let navTarget: number | undefined;
          let navIsJump = false;
          // [b] → re-run only the picked step, then come back (#117).
          let navRerunOnly = false;
          const earlierPaste = unrunPaste(lastPaste);
          if (earlierPaste && earlierPaste.step !== i) {
            console.log(
              `\n    ⚠️  ${earlierPaste.backend.describeTarget(earlierPaste.sessionName)} still has the paste from "${steps[earlierPaste.step]?.step.name ?? ref(earlierPaste.step)}" on its input line, not run: ${pastePreview(earlierPaste.command)}`,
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
            resumed?.recap.index === i &&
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
                i,
                fromScrollback,
                resolvedExpect,
                runnableCommand,
                () => captureRef.backend?.captureScreen?.(sessionName),
                () => captureRef.backend?.promptLine?.(sessionName),
              );
              if (verifyPassedStep === i) {
                verifiedBeforeStop = true;
                advance = advanceOnPass;
                console.log(
                  '    ↻  It already ran and passed: no need to run it again.',
                );
              }
            }
          }
          while (true) {
            const evidenceForStep = stepEvidence(i);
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
              armed: isArmedAt(`step:${i}`),
              hasCommand: !!runnableCommand,
              hasExpect: !!step.expect,
              paneAttached: !!captureRef.backend?.hasTarget(sessionName),
              canRun: canRerun(),
              hasEvidence: evidenceForStep.length > 0,
              evidenceMissing: needsEvidenceGate(i, step),
              canGoBack: i > 0,
              canJump: i < steps.length - 1,
              hasGlobalRollback,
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
            const input = advance ? '' : await readActionKey();
            if (advance) {
              advance = false;
              console.log('    ⏩ Completing the step (run.advance_on_pass).');
            }
            const inputChoice = input.trim().toLowerCase();
            if (inputChoice === '?' || inputChoice === 'more') {
              console.log(renderKeyHints(hints.more));
              continue;
            }
            if (isQuit(inputChoice)) {
              executor.cancel();
              console.log('\n⛔ Execution aborted by operator.');
              manualNotes = '';
              break;
            }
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
                  step: i,
                  actor: state.context.operator,
                  notes: note,
                });
                console.log('    📝 Note recorded.');
              }
              continue;
            }
            if (inputChoice === 'e' || inputChoice === 'evidence') {
              await captureEvidence(
                i,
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
              await removeStepEvidence(i);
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
              // Tear down a previous TmuxPaneCapture (never tear down a spawn-own TmuxSession)
              if (captureRef.backend && captureRef.backend !== tmuxSession) {
                captureRef.backend.teardown();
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
              if (!isArmedAt(`step:${i}`)) {
                if (!(await pasteStepCommand('run'))) continue;
                if (!isArmedAt(`step:${i}`)) continue;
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
                  `    Re-run only ${ref(navTarget)}, then come back to ${ref(i)}? [y / n=rewind: everything from Step ${labelOf(navTarget)} to Step ${labelOf(i)} runs again]: `,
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
            if (hasGlobalRollback && isGlobalRollback(inputChoice)) {
              if (await doGlobalRollback(i)) {
                manualNotes = '';
                break;
              }
              continue;
            }
            // A known action key that does not apply here ([v] without
            // expect, [p] without a command, …) used to fall through to
            // "done". Say why and stay on the bar.
            const unavailable = unavailableKeyMessage(inputChoice, barContext);
            if (unavailable) {
              console.log(`    ⚠️  ${unavailable}`);
              continue;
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
              needsEvidenceGate(i, step)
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
              !(await confirmDoneWithUnrunPaste(i))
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
              !(await askConfirm(i, stepConfirm))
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
              revisiting = navTarget;
              // Keep the furthest point if a re-run nests another re-run.
              returnTo = Math.max(returnTo ?? i, i);
            } else {
              executor.goToStep(navTarget);
              returnTo = undefined;
            }
            persistProgress();
            logger.emit({
              type: 'user_input',
              action: navIsJump ? 'jump' : navRerunOnly ? 'rerun' : 'back',
              step: i,
              actor: state.context.operator,
              notes: navIsJump
                ? `jumped to ${ref(navTarget)}`
                : navRerunOnly
                  ? `re-running ${ref(navTarget)} only, then back to ${ref(returnTo ?? i)}`
                  : `re-running from ${ref(navTarget)}`,
            });
            console.log(
              navIsJump
                ? `    ⏭  Jumping to ${ref(navTarget)} — steps in between marked skipped.`
                : navRerunOnly
                  ? `    ↩  Re-running ${ref(navTarget)} only. ${ref(returnTo ?? i)} comes next.`
                  : `    ↩  Going back to ${ref(navTarget)} — re-running from there.`,
            );
            i = navTarget - 1;
            continue;
          }

          const choice = manualNotes.trim().toLowerCase();
          if (choice === 'abort') {
            executor.cancel();
            console.log('\n⛔ Execution aborted by operator.');
            break;
          }
          if (isRollback(choice)) {
            await doRollback(step, i);
            continue;
          }
          if (isSkip(choice)) {
            executor.skipStep(i);
            // Logged, or the report shows an operator skip as an unfinished step.
            logSkip(i);
            console.log('    ⏭  Skipped.');
            continue;
          }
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
            step: i,
            actor: state.context.operator,
            notes: manualNotes.trim() || undefined,
          });
          logger.emit({ type: 'step_complete', step: i });
          console.log('    ✅ Step marked complete.');
        } else if (step.type === 'approval') {
          if (resolvedInstruction) console.log(`\n    ${resolvedInstruction}`);
          // Loop the approval bar so evidence capture (and the evidence-
          // required nudge) happen inline on the SAME bar — no sub-menu.
          while (true) {
            const choice = await promptAction([
              { key: 'approve', label: 'approve' },
              { key: 'reject', label: 'reject' },
              { key: 'e', label: 'evidence' },
              { key: 'r', label: 'rollback' },
              ...globalRollbackMenuItem,
              { key: 's', label: 'skip' },
            ]);
            if (choice === 'e' || choice === 'evidence') {
              await captureEvidence(i, step.evidence, () => undefined);
              continue;
            }
            if (isGlobalRollback(choice)) {
              if (await doGlobalRollback(i)) break stepLoop;
              continue stepLoop;
            }
            if (isRollback(choice)) {
              await doRollback(step, i);
              continue stepLoop;
            }
            if (choice === 'approve') {
              if (needsEvidenceGate(i, step)) {
                console.log(
                  `\n    ${evidenceGateMessage(false, wantedEvidenceTypes(step.evidence))}`,
                );
                continue;
              }
              await recordApprovalDecision(i, step, true);
              await executor.executeStepManually(i, 'approved');
              persistProgress();
              logger.emit({ type: 'step_complete', step: i });
              console.log('    ✅ Approved.');
              break;
            }
            if (choice === 'reject') {
              await recordApprovalDecision(i, step, false);
              executor.skipStep(i);
              persistProgress();
              console.log('    ❌ Rejected — step skipped.');
              break;
            }
            executor.skipStep(i);
            // Logged, or the report shows an operator skip as an unfinished step.
            logSkip(i);
            console.log('    ⏭  Skipped.');
            break;
          }
        } else {
          await executor.executeStepManually(i, 'confirmed');
          persistProgress();
          logger.emit({ type: 'step_complete', step: i });
        }
      }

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
              await doRollback(finalSteps[picked].step, picked);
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

// ─── CLI commands ─────────────────────────────────────────────────────────────

const VALID_MODES: ExecutionMode[] = [
  'sidecar',
  'manual',
  'automatic',
  'hybrid',
];

const runCommand = new Command('run')
  .description('Execute an operation')
  .argument('<operation>', 'Operation file path')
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
  .action(async (operation: string, options: RunOptions) => {
    try {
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
      if (options.mock) {
        await runner.runMock(operation, options);
      } else {
        await runner.runOperation(operation, options);
      }
    } catch (error: any) {
      console.error(`❌ Execution failed: ${error.message}`);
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

export { resumeCommand, runCommand };
