import {
  createEvidenceRequirements,
  EvidenceCollector,
} from '../evidence/collector';
import type { EvidenceItem } from '../models/evidence';
import type { Operation, Step } from '../models/operation';
import { getBuiltinVariables } from './builtin-variables';
import {
  conditionSkipReason,
  evaluateCondition,
  parseCondition,
} from './condition';
import { mergeStepVariables } from './step-resolution';

/**
 * Execution status for operations and steps
 */
export type ExecutionStatus =
  | 'pending' // Not started
  | 'running' // Currently executing
  | 'completed' // Successfully completed
  | 'failed' // Failed execution
  | 'skipped' // Skipped (conditional)
  | 'cancelled' // User cancelled
  | 'waiting' // Waiting for approval/manual input
  | 'paused'; // Execution paused

/**
 * Step execution result
 */
export interface StepExecutionResult {
  stepId: string;
  status: ExecutionStatus;
  startTime: Date;
  endTime?: Date;
  duration?: number;
  output?: string;
  exitCode?: number;
  error?: string;
  evidence?: EvidenceItem[];
  manualNotes?: string;
}

/**
 * Operation execution context
 */
export interface ExecutionContext {
  operationId: string;
  environment: string;
  variables: Record<string, any>;
  operator: string;
  sessionId: string;
  dryRun: boolean;
  autoMode: boolean; // true = automatic where possible, false = all manual
}

/**
 * Step execution state
 */
export interface StepExecutionState {
  step: Step;
  status: ExecutionStatus;
  result?: StepExecutionResult;
  evidenceCollector?: EvidenceCollector;
  retryCount: number;
  lastError?: string;
}

/**
 * Operation execution state
 */
export interface OperationExecutionState {
  operation: Operation;
  context: ExecutionContext;
  status: ExecutionStatus;
  currentStepIndex: number;
  steps: StepExecutionState[];
  startTime: Date;
  endTime?: Date;
  totalSteps: number;
  completedSteps: number;
  failedSteps: number;
  skippedSteps: number;
  waitingSteps: number;
}

/**
 * Execution event types for monitoring
 */
export type ExecutionEventType =
  | 'operation_started'
  | 'operation_completed'
  | 'operation_failed'
  | 'operation_paused'
  | 'step_started'
  | 'step_completed'
  | 'step_failed'
  | 'step_skipped'
  | 'evidence_required'
  | 'evidence_collected'
  | 'approval_required'
  | 'user_input_required';

/**
 * Execution event data
 */
export interface ExecutionEvent {
  type: ExecutionEventType;
  timestamp: Date;
  operationId: string;
  stepId?: string;
  stepIndex?: number;
  step?: Step;
  result?: StepExecutionResult;
  error?: string;
  reason?: string;
  evidence?: any;
  data?: any;
  message?: string;
}

/**
 * Operation executor - manages execution of SAMARITAN operations
 */
export class OperationExecutor {
  private state: OperationExecutionState;
  /**
   * Steps that do not apply to this run's environment (`when:`). They stay in
   * the step list (step numbers and recorded indices are stable) but are not
   * part of the run: not in `totalSteps`, and passing one is not a skip.
   */
  private excluded = new Set<number>();
  private eventHandlers: Map<
    ExecutionEventType,
    Array<(event: ExecutionEvent) => void>
  > = new Map();

  constructor(operation: Operation, context: ExecutionContext) {
    this.state = {
      operation,
      context,
      status: 'pending',
      currentStepIndex: 0,
      // steps-scope: the run hands the executor a flat operation
      // (prepareFlatOperation): sub-steps are entries of this list
      steps: operation.steps.map((step) => ({
        step,
        status: 'pending',
        retryCount: 0,
      })),
      startTime: new Date(),
      // steps-scope: the run's operation is flat (sub-steps are entries)
      totalSteps: operation.steps.length,
      completedSteps: 0,
      failedSteps: 0,
      skippedSteps: 0,
      waitingSteps: 0,
    };

    // Initialize evidence collectors for steps that require evidence
    this.initializeEvidenceCollectors();
  }

  /**
   * Get current execution state
   */
  getState(): OperationExecutionState {
    return { ...this.state };
  }

  /**
   * Get execution summary
   */
  getSummary() {
    const {
      status,
      totalSteps,
      completedSteps,
      failedSteps,
      skippedSteps,
      waitingSteps,
    } = this.state;
    const progress =
      totalSteps > 0 ? Math.round((completedSteps / totalSteps) * 100) : 0;

    return {
      operationId: this.state.operation.id,
      operationName: this.state.operation.name,
      environment: this.state.context.environment,
      status,
      progress,
      totalSteps,
      completedSteps,
      failedSteps,
      skippedSteps,
      waitingSteps,
      currentStep: this.getCurrentStep()?.step.name,
      duration: this.getExecutionDuration(),
      lastError: this.getLastError(),
    };
  }

  /**
   * Execute operation (alias for start)
   */
  async execute(): Promise<void> {
    return this.start();
  }

  /**
   * Initialize operation state for interactive step-by-step execution.
   * Does not run steps; caller iterates via executeStepManually() then calls finalizeOperation().
   */
  startInteractive(): void {
    if (this.state.status !== 'pending') {
      throw new Error(`Cannot start operation in ${this.state.status} state`);
    }
    this.state.status = 'running';
    this.state.startTime = new Date();
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Started operation: ${this.state.operation.name}`,
    });
  }

  /**
   * Leave steps that do not apply to this environment out of the run's
   * counts. Call before starting; `skipStep` on one then only moves past it.
   */
  excludeSteps(indices: number[]): void {
    for (const i of indices) {
      if (i < 0 || i >= this.state.steps.length) continue;
      this.excluded.add(i);
    }
    this.state.totalSteps = this.state.steps.length - this.excluded.size;
  }

  /** Lower the counter for a step's status (excluded steps were never counted). */
  private uncount(index: number): void {
    if (this.excluded.has(index)) return;
    const s = this.state.steps[index];
    if (s.status === 'completed') {
      this.state.completedSteps = Math.max(0, this.state.completedSteps - 1);
    } else if (s.status === 'failed') {
      this.state.failedSteps = Math.max(0, this.state.failedSteps - 1);
    } else if (s.status === 'skipped') {
      this.state.skippedSteps = Math.max(0, this.state.skippedSteps - 1);
    } else if (s.status === 'waiting') {
      this.state.waitingSteps = Math.max(0, this.state.waitingSteps - 1);
    }
  }

  /**
   * Resume interactive execution from a specific step index (cross-process resume).
   * Each preceding step gets the status the run recorded for it
   * (`recordedStatus`, folded from `events.jsonl`): a skipped step stays
   * skipped, so `needs` gating still sees it. A step with no record (jumped
   * over by `resume --from-step`, or an older log) counts as completed.
   *
   * `returns`: the run stopped while it ran an earlier step out of order (a
   * `needs` prerequisite, `[b]` re-run only) and still has to come back to
   * `recordedUpTo`. The steps after `stepIndex` up to there keep their
   * recorded status too (no record: still pending), and the steps being run
   * out of order (`pending`) start over as pending.
   */
  resumeFromIndex(
    stepIndex: number,
    recordedStatus: (
      index: number,
    ) => 'completed' | 'failed' | 'skipped' | 'pending' | undefined = () =>
      undefined,
    returns: { recordedUpTo?: number; pending?: number[] } = {},
  ): void {
    if (this.state.status !== 'pending') {
      throw new Error(`Cannot resume operation in ${this.state.status} state`);
    }
    const upTo = Math.max(stepIndex, returns.recordedUpTo ?? 0);
    const reopened = new Set([stepIndex, ...(returns.pending ?? [])]);
    for (let i = 0; i < upTo && i < this.state.steps.length; i++) {
      if (this.excluded.has(i)) {
        this.state.steps[i].status = 'skipped';
        continue;
      }
      if (reopened.has(i)) continue;
      const recorded = recordedStatus(i);
      if (i >= stepIndex && recorded === undefined) continue;
      const status = recorded ?? 'completed';
      this.state.steps[i].status = status;
      if (status === 'completed') this.state.completedSteps++;
      else if (status === 'skipped') this.state.skippedSteps++;
      else if (status === 'failed') this.state.failedSteps++;
    }
    this.state.currentStepIndex = stepIndex;
    this.state.status = 'running';
    this.state.startTime = new Date();
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Resumed operation at step ${stepIndex + 1}: ${this.state.operation.name}`,
    });
  }

  /**
   * Start operation execution
   */
  async start(): Promise<void> {
    if (this.state.status !== 'pending') {
      throw new Error(`Cannot start operation in ${this.state.status} state`);
    }

    this.state.status = 'running';
    this.state.startTime = new Date();

    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Started operation: ${this.state.operation.name}`,
    });

    try {
      await this.executeSteps();

      if (this.state.waitingSteps > 0) {
        this.state.status = 'paused';
        this.state.endTime = new Date();

        this.emitEvent({
          type: 'operation_paused',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          message: `Operation paused: ${this.state.waitingSteps} step(s) require manual interaction`,
        });
      } else if (this.state.failedSteps === 0) {
        this.state.status = 'completed';
        this.state.endTime = new Date();

        this.emitEvent({
          type: 'operation_completed',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          message: `Operation completed successfully`,
        });
      } else {
        this.state.status = 'failed';
        this.state.endTime = new Date();

        this.emitEvent({
          type: 'operation_failed',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          message: `Operation failed with ${this.state.failedSteps} failed steps`,
        });
      }
    } catch (error) {
      this.state.status = 'failed';
      this.state.endTime = new Date();

      this.emitEvent({
        type: 'operation_failed',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        message: `Operation failed: ${(error as Error).message}`,
      });
    }
  }

  /**
   * Pause operation execution
   */
  pause(): void {
    if (this.state.status === 'running') {
      this.state.status = 'paused';

      this.emitEvent({
        type: 'operation_paused',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        message: 'Operation paused by user',
      });
    }
  }

  /**
   * Resume operation execution
   */
  async resume(): Promise<void> {
    if (this.state.status === 'paused') {
      this.state.status = 'running';
      await this.executeSteps();
    }
  }

  /**
   * Cancel operation execution
   */
  cancel(): void {
    this.state.status = 'cancelled';
    this.state.endTime = new Date();

    // Cancel current step if running
    const currentStep = this.getCurrentStep();
    if (currentStep && currentStep.status === 'running') {
      currentStep.status = 'cancelled';
    }
  }

  /**
   * Execute a specific step manually and update operation-level counters.
   * Used by the interactive CLI loop.
   */
  async executeStepManually(
    stepIndex: number,
    userInput?: string,
  ): Promise<StepExecutionResult> {
    const stepState = this.state.steps[stepIndex];
    if (!stepState) {
      throw new Error(`Step ${stepIndex} not found`);
    }

    // A step run again no longer counts under its old status (proved in
    // formal/Samaritan/Executor.lean: counters equal their tallies only if
    // every status change lowers the old counter first).
    this.uncount(stepIndex);
    const result = await this.executeStep(stepState, userInput);
    const counts = !this.excluded.has(stepIndex);

    if (result.status === 'completed') {
      if (counts) this.state.completedSteps++;
      this.state.currentStepIndex = stepIndex + 1;
    } else if (result.status === 'failed') {
      if (counts) this.state.failedSteps++;
    } else if (result.status === 'waiting') {
      if (counts) this.state.waitingSteps++;
    }

    return result;
  }

  /**
   * Mark a step as skipped explicitly (used by interactive mode).
   */
  skipStep(stepIndex: number): void {
    const stepState = this.state.steps[stepIndex];
    if (!stepState) return;
    // Skipping a step that already counted (done, or skipped before) must
    // not count it twice.
    this.uncount(stepIndex);
    stepState.status = 'skipped';
    if (!this.excluded.has(stepIndex)) this.state.skippedSteps++;
    this.state.currentStepIndex = stepIndex + 1;
    this.emitEvent({
      type: 'step_skipped',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      stepId: stepState.step.id ?? `step-${stepIndex}`,
      message: `Step skipped: ${stepState.step.name}`,
    });
  }

  /**
   * Move execution back to an earlier step for an interactive re-run (the `[b]`
   * action). Resets that step and every later step to 'pending', rewinding the
   * matching status counters, then points currentStepIndex at it so the loop
   * re-runs from there. Append-only audit events are NOT touched — the JSONL log
   * keeps the full history of the prior attempt.
   */
  goToStep(stepIndex: number): void {
    if (stepIndex < 0 || stepIndex >= this.state.steps.length) return;
    for (let k = stepIndex; k < this.state.steps.length; k++) {
      this.uncount(k);
      this.state.steps[k].status = 'pending';
    }
    this.state.currentStepIndex = stepIndex;
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Re-running from step ${stepIndex + 1}: ${this.state.operation.name}`,
    });
  }

  /**
   * Re-run ONE earlier step (the `[b]` → "re-run only" choice). Unlike
   * goToStep, only the target is reset to 'pending'. The steps between it and
   * where the operator was keep their status, so a later returnToStep does
   * not have to walk (or skip) them again.
   */
  revisitStep(stepIndex: number): void {
    if (stepIndex < 0 || stepIndex >= this.state.steps.length) return;
    this.uncount(stepIndex);
    this.state.steps[stepIndex].status = 'pending';
    this.state.currentStepIndex = stepIndex;
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Re-running step ${stepIndex + 1} only: ${this.state.operation.name}`,
    });
  }

  /**
   * Go back to where the operator was before revisitStep, leaving every
   * step's status as it is (neither skipped like jumpToStep nor reset like
   * goToStep).
   */
  returnToStep(stepIndex: number): void {
    if (stepIndex < 0 || stepIndex >= this.state.steps.length) return;
    this.state.currentStepIndex = stepIndex;
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Returned to step ${stepIndex + 1}: ${this.state.operation.name}`,
    });
  }

  /**
   * Jump forward to a later step (the `[j]` action / `run --from-step`). Every
   * still-'pending' step between the current index and the target is marked
   * 'skipped' (counters + step_skipped events), then currentStepIndex points at
   * the target so the loop re-enters there. The append-only JSONL audit log is
   * NOT touched — the skips are recorded as fresh events. Counterpart to
   * goToStep, which rewinds instead of skipping ahead.
   */
  jumpToStep(targetIndex: number): void {
    if (targetIndex < 0 || targetIndex >= this.state.steps.length) return;
    for (let k = this.state.currentStepIndex; k < targetIndex; k++) {
      const s = this.state.steps[k];
      if (s.status === 'pending') {
        s.status = 'skipped';
        if (!this.excluded.has(k)) this.state.skippedSteps++;
        this.emitEvent({
          type: 'step_skipped',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          stepId: s.step.id ?? `step-${k}`,
          message: `Step skipped (jumped over): ${s.step.name}`,
        });
      }
    }
    this.state.currentStepIndex = targetIndex;
    this.emitEvent({
      type: 'operation_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      message: `Jumped to step ${targetIndex + 1}: ${this.state.operation.name}`,
    });
  }

  /**
   * Finalize operation status after all steps have been processed.
   * Must be called after an interactive loop completes.
   */
  finalizeOperation(): void {
    this.state.endTime = new Date();

    if (this.state.status === 'cancelled') {
      return;
    }

    if (this.state.waitingSteps > 0) {
      this.state.status = 'paused';
      this.emitEvent({
        type: 'operation_paused',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        message: `Operation paused: ${this.state.waitingSteps} step(s) require manual interaction`,
      });
    } else if (this.state.failedSteps === 0) {
      this.state.status = 'completed';
      this.emitEvent({
        type: 'operation_completed',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        message: 'Operation completed successfully',
      });
    } else {
      this.state.status = 'failed';
      this.emitEvent({
        type: 'operation_failed',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        message: `Operation failed with ${this.state.failedSteps} failed step(s)`,
      });
    }
  }

  /**
   * Add evidence to a step
   */
  addEvidence(stepIndex: number, evidenceData: any): boolean {
    const stepState = this.state.steps[stepIndex];
    if (!stepState?.evidenceCollector) {
      return false;
    }

    const result = stepState.evidenceCollector.addEvidence(
      evidenceData.type,
      evidenceData.content,
      this.state.context.operator,
      evidenceData.options,
    );

    return result.success;
  }

  /**
   * Get current step being executed
   */
  getCurrentStep(): StepExecutionState | undefined {
    return this.state.steps[this.state.currentStepIndex];
  }

  /**
   * Register event handler
   */
  on(
    eventType: ExecutionEventType,
    handler: (event: ExecutionEvent) => void,
  ): void {
    if (!this.eventHandlers.has(eventType)) {
      this.eventHandlers.set(eventType, []);
    }
    this.eventHandlers.get(eventType)?.push(handler);
  }

  /**
   * Emit execution event
   */
  private emitEvent(event: ExecutionEvent): void {
    const handlers = this.eventHandlers.get(event.type);
    if (handlers) {
      for (const handler of handlers) {
        handler(event);
      }
    }
  }

  /**
   * Initialize evidence collectors for steps
   */
  private initializeEvidenceCollectors(): void {
    this.state.steps.forEach((stepState) => {
      const { step } = stepState;
      if (step.evidence?.required) {
        const requirements = createEvidenceRequirements(
          step.evidence.required,
          step.evidence.types,
          {
            description: `Evidence required for step: ${step.name}`,
          },
        );

        if (requirements) {
          stepState.evidenceCollector = new EvidenceCollector(
            step.id || `step-${this.state.steps.indexOf(stepState)}`,
            requirements,
          );
        }
      }
    });
  }

  /**
   * Execute all steps in sequence
   */
  private async executeSteps(): Promise<void> {
    while (this.state.currentStepIndex < this.state.steps.length) {
      if (this.state.status === 'paused' || this.state.status === 'cancelled') {
        break;
      }

      const stepState = this.state.steps[this.state.currentStepIndex];

      // Check if step should be skipped (conditional execution)
      const skipReason = await this.shouldSkipStep(stepState);
      if (skipReason !== undefined) {
        stepState.status = 'skipped';
        this.state.skippedSteps++;
        this.emitEvent({
          type: 'step_skipped',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          stepId: stepState.step.id,
          stepIndex: this.state.currentStepIndex,
          step: stepState.step,
          reason: skipReason,
          message: `Step skipped: ${stepState.step.name} (${skipReason})`,
        });
        this.state.currentStepIndex++;
        continue;
      }

      try {
        const result = await this.executeStep(stepState);

        if (result.status === 'completed') {
          this.state.completedSteps++;
        } else if (result.status === 'failed') {
          this.state.failedSteps++;

          // Check if we should continue on error
          if (!stepState.step.continue_on_error) {
            break; // Stop execution
          }
        } else if (result.status === 'waiting') {
          this.state.waitingSteps++;
          break; // Stop - step requires manual interaction before proceeding
        }
      } catch (error) {
        stepState.status = 'failed';
        stepState.lastError = (error as Error).message;
        this.state.failedSteps++;

        if (!stepState.step.continue_on_error) {
          break; // Stop execution
        }
      }

      this.state.currentStepIndex++;
    }
  }

  /**
   * Execute a single step
   */
  private async executeStep(
    stepState: StepExecutionState,
    userInput?: string,
  ): Promise<StepExecutionResult> {
    const { step } = stepState;
    stepState.status = 'running';

    const result: StepExecutionResult = {
      stepId: step.id || `step-${this.state.steps.indexOf(stepState)}`,
      status: 'running',
      startTime: new Date(),
    };

    this.emitEvent({
      type: 'step_started',
      timestamp: new Date(),
      operationId: this.state.operation.id,
      stepId: result.stepId,
      message: `Started step: ${step.name}`,
    });

    try {
      // Handle different step types
      switch (step.type) {
        case 'automatic':
          // userInput signals interactive confirmation from the CLI loop
          if (this.state.context.autoMode || userInput !== undefined) {
            result.status = 'completed'; // TODO: Execute command
            result.output =
              userInput !== undefined
                ? `Confirmed by operator: ${userInput}`
                : 'Command executed automatically';
            result.exitCode = 0;
          } else if (this.state.context.dryRun) {
            result.status = 'completed';
            result.output = `[dry-run] Would execute: ${step.command ?? step.name}`;
            result.exitCode = 0;
          } else {
            // Non-interactive, non-auto mode: block
            result.status = 'waiting';
            this.emitEvent({
              type: 'user_input_required',
              timestamp: new Date(),
              operationId: this.state.operation.id,
              stepId: result.stepId,
              message: `Manual execution required for: ${step.name}`,
            });
            return result;
          }
          break;

        case 'manual':
          if (userInput !== undefined) {
            result.status = 'completed';
            result.manualNotes = userInput;
          } else if (this.state.context.dryRun) {
            result.status = 'completed';
            result.manualNotes = '[dry-run] Would wait for manual completion';
          } else {
            result.status = 'waiting';
            this.emitEvent({
              type: 'user_input_required',
              timestamp: new Date(),
              operationId: this.state.operation.id,
              stepId: result.stepId,
              message: `Manual step: ${step.name}`,
            });
            return result;
          }
          break;

        case 'approval':
          if (userInput !== undefined) {
            result.status = 'completed';
            result.manualNotes = userInput;
          } else if (this.state.context.dryRun) {
            result.status = 'completed';
            result.manualNotes = '[dry-run] Would wait for approval';
          } else {
            result.status = 'waiting';
            this.emitEvent({
              type: 'approval_required',
              timestamp: new Date(),
              operationId: this.state.operation.id,
              stepId: result.stepId,
              message: `Approval required for: ${step.name}`,
            });
            return result;
          }
          break;

        default:
          result.status = 'completed';
      }

      // Handle evidence collection. A step the operator completed in the
      // interactive loop (`userInput`) passed THAT loop's evidence gate
      // (`needsEvidenceGate`, off with --no-require-evidence); its evidence
      // is stored on the session, never in this collector, which would
      // otherwise leave the step `waiting` and the run `paused`.
      if (
        step.evidence?.required &&
        stepState.evidenceCollector &&
        userInput === undefined
      ) {
        this.emitEvent({
          type: 'evidence_required',
          timestamp: new Date(),
          operationId: this.state.operation.id,
          stepId: result.stepId,
          message: `Evidence required for step: ${step.name}`,
        });

        // Check if evidence collection is complete
        if (!stepState.evidenceCollector.isComplete()) {
          result.status = 'waiting';
          return result;
        }

        result.evidence = stepState.evidenceCollector.getState().collected;
      }

      result.endTime = new Date();
      stepState.status = result.status;
      stepState.result = result;

      this.emitEvent({
        type: result.status === 'completed' ? 'step_completed' : 'step_failed',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        stepId: result.stepId,
        message: `Step ${result.status}: ${step.name}`,
      });

      return result;
    } catch (error) {
      result.status = 'failed';
      result.error = (error as Error).message;
      result.endTime = new Date();

      stepState.status = 'failed';
      stepState.lastError = result.error;
      stepState.result = result;

      this.emitEvent({
        type: 'step_failed',
        timestamp: new Date(),
        operationId: this.state.operation.id,
        stepId: result.stepId,
        message: `Step failed: ${step.name} - ${result.error}`,
      });

      return result;
    }
  }

  /**
   * Why this step is skipped by its condition, or undefined when it runs.
   * `if:` is evaluated like the interactive loop does (src/lib/condition.ts):
   * `success()`/`failure()` read the step just before, `steps.<id>.status`
   * any step, variables the run's plus the step's own. `ask_if:` needs a
   * person: no one can answer it here, so the step is skipped, never run.
   * An expression that cannot be evaluated skips the step too (fail closed).
   */
  private async shouldSkipStep(
    stepState: StepExecutionState,
  ): Promise<string | undefined> {
    const { step } = stepState;
    const steps = this.state.steps;
    const index = steps.indexOf(stepState);
    const asCondition = (status: ExecutionStatus): string =>
      status === 'completed' || status === 'failed' || status === 'skipped'
        ? status
        : 'pending';

    if (step.if !== undefined) {
      const vars = mergeStepVariables(
        {
          ...getBuiltinVariables({ startTime: this.state.startTime }),
          ...this.state.context.variables,
        },
        step.variables,
      );
      try {
        const result = evaluateCondition(parseCondition(step.if), {
          previous:
            index > 0 ? asCondition(steps[index - 1].status) : undefined,
          stepStatus: (id) => {
            const found = steps.find((s) => s.step.id === id);
            return found ? asCondition(found.status) : undefined;
          },
          variable: (name) => vars[name],
        });
        if (!result.value) return conditionSkipReason(step.if, result);
      } catch (error: any) {
        return `if: ${step.if.trim()} (not evaluated: ${error.message})`;
      }
    }
    if (step.ask_if) {
      return `ask_if: ${step.ask_if} — not attested (no operator to ask)`;
    }
    return undefined;
  }

  /**
   * Get execution duration in milliseconds
   */
  private getExecutionDuration(): number {
    const endTime = this.state.endTime || new Date();
    return endTime.getTime() - this.state.startTime.getTime();
  }

  /**
   * Get last error message
   */
  private getLastError(): string | undefined {
    const failedStep = this.state.steps.find((s) => s.status === 'failed');
    return failedStep?.lastError;
  }
}

/**
 * Create a new operation executor
 */
export function createExecutor(
  operation: Operation,
  context: ExecutionContext,
): OperationExecutor {
  return new OperationExecutor(operation, context);
}

/**
 * Execution utilities
 */
export const ExecutorUtils = {
  /**
   * Create execution context
   */
  createContext(
    operationId: string,
    environment: string,
    variables: Record<string, any>,
    operator: string,
    options: {
      dryRun?: boolean;
      autoMode?: boolean;
      sessionId?: string;
    } = {},
  ): ExecutionContext {
    return {
      operationId,
      environment,
      variables,
      operator,
      sessionId: options.sessionId || `session-${Date.now()}`,
      dryRun: options.dryRun || false,
      autoMode: options.autoMode !== false, // Default to true
    };
  },

  /**
   * Format execution duration
   */
  formatDuration(milliseconds: number): string {
    const seconds = Math.floor(milliseconds / 1000);
    const minutes = Math.floor(seconds / 60);
    const hours = Math.floor(minutes / 60);

    if (hours > 0) {
      return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
    } else if (minutes > 0) {
      return `${minutes}m ${seconds % 60}s`;
    } else {
      return `${seconds}s`;
    }
  },

  /**
   * Get status emoji for display
   */
  getStatusEmoji(status: ExecutionStatus): string {
    switch (status) {
      case 'pending':
        return '⏳';
      case 'running':
        return '🔄';
      case 'completed':
        return '✅';
      case 'failed':
        return '❌';
      case 'skipped':
        return '⏭️';
      case 'cancelled':
        return '🚫';
      case 'waiting':
        return '⏸️';
      case 'paused':
        return '⏸️';
      default:
        return '❓';
    }
  },
};
