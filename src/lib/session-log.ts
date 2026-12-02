import { readFileSync } from 'node:fs';
import type {
  RollbackCommandRecord,
  RollbackRecord,
  StepConditionAnswer,
  StepConfirmation,
  StepRecord,
  VerificationCheck,
} from '../models/step-record';

export interface SessionEvent {
  ts: string;
  type: string;
  session_id: string;
  [k: string]: unknown;
}

/**
 * Read a JSONL event log into an array of parsed events. Malformed trailing
 * lines (e.g. a partially-written line from a crashed process) are skipped
 * rather than throwing. Returns `[]` if the file doesn't exist.
 */
export function readEvents(jsonlPath: string): SessionEvent[] {
  let content: string;
  try {
    content = readFileSync(jsonlPath, 'utf-8');
  } catch {
    return [];
  }

  const events: SessionEvent[] = [];
  for (const line of content.trim().split('\n').filter(Boolean)) {
    try {
      events.push(JSON.parse(line) as SessionEvent);
    } catch {
      // skip malformed line
    }
  }
  return events;
}

/** The manual's step number a `step_start`/`step_skip` event carries, if any. */
function stepLabelOf(event: SessionEvent): string | undefined {
  return typeof event.label === 'string' && event.label
    ? event.label
    : undefined;
}

/**
 * Fold a JSONL event stream into structured per-step records and rollback
 * records. Steps are keyed by index so a re-run step (e.g. after `resume`)
 * updates the existing record instead of creating a duplicate.
 */
export function foldEvents(events: SessionEvent[]): {
  steps: StepRecord[];
  rollbacks: RollbackRecord[];
} {
  const stepsByIndex = new Map<number, StepRecord>();
  const rollbacks: RollbackRecord[] = [];

  let currentStep: StepRecord | null = null;
  let currentRollback: RollbackRecord | null = null;
  // A rollback entry's `ask_if:` answer arrives before the entry's own record
  // (its `command_displayed`, or its condition skip): hold it until then.
  let pendingEntryCondition: StepConditionAnswer | undefined;
  // Which run segment (one per `session_start`: the run, then each resume)
  // each step record was started in.
  let segment = 0;
  const segmentOf = new Map<number, number>();

  for (const event of events) {
    switch (event.type) {
      case 'session_start':
        segment += 1;
        break;

      case 'step_start': {
        const index = event.step as number;
        // `resume` re-starts the step the run stopped on. What was recorded
        // on it before the stop (notes, evidence, commands, verify) is part
        // of the same attempt: carry it over instead of dropping it from the
        // report. Only across a resume: a step re-started in the same run
        // ([b] back) or one that had finished is a re-run and starts over.
        const previous = stepsByIndex.get(index);
        const resumed =
          previous?.status === 'pending' &&
          (segmentOf.get(index) ?? segment) < segment;
        segmentOf.set(index, segment);
        currentStep = {
          index,
          label: stepLabelOf(event),
          name: event.name as string,
          pic: event.pic as string | undefined,
          reviewer: event.reviewer as string | undefined,
          status: 'pending',
          started_at: event.ts,
          commands: resumed ? previous.commands : [],
          notes: resumed ? previous.notes : [],
          evidence: resumed ? previous.evidence : [],
          ...(resumed && previous.verification
            ? { verification: previous.verification }
            : {}),
          ...(resumed && previous.confirmation
            ? { confirmation: previous.confirmation }
            : {}),
        };
        stepsByIndex.set(index, currentStep);
        break;
      }

      case 'command_sent': {
        // Any rollback context ('rollback', 'nearest', 'global') belongs to the
        // open rollback record, never to the step that triggered it.
        if (event.context) {
          currentRollback?.commands.push({
            session: event.session as string,
            command: event.command as string,
          });
        } else if (currentStep) {
          currentStep.commands.push({
            session: event.session as string,
            command: event.command as string,
            displayed: false,
          });
        }
        break;
      }

      case 'command_displayed': {
        if (event.context) {
          currentRollback?.commands.push({
            session: event.session as string,
            command: event.command as string,
            displayed: true,
            name: event.name as string | undefined,
            instruction:
              (event.instruction as boolean | undefined) || undefined,
            ...(pendingEntryCondition
              ? { condition: pendingEntryCondition }
              : {}),
          });
          pendingEntryCondition = undefined;
        } else if (currentStep) {
          currentStep.commands.push({
            session: event.session as string,
            command: event.command as string,
            displayed: true,
          });
        }
        break;
      }

      case 'pane_captured': {
        const output = event.output as string;
        if (event.context) {
          const last =
            currentRollback?.commands[currentRollback.commands.length - 1];
          if (last) last.output = output;
        } else if (currentStep) {
          const last = [...currentStep.commands]
            .reverse()
            .find((cmd) => !cmd.output);
          if (last) last.output = output;
        }
        break;
      }

      case 'assert_result': {
        if (event.context) {
          // A rollback command's [v] — record it on that rollback entry.
          const last = currentRollback?.commands.at(-1);
          if (last) last.verified = event.pass as boolean;
        } else if (currentStep && Array.isArray(event.checks)) {
          // One event = one verify attempt carrying its full checklist. The
          // record keeps the FINAL state (latest attempt) plus attempt counts,
          // so a re-verified or overridden step doesn't render every failure.
          currentStep.verification ??= { pass: true, checks: [] };
          const v = currentStep.verification;
          const pass = event.pass as boolean;
          v.pass = pass;
          v.checks = (event.checks as VerificationCheck[]).map((c) => ({
            pass: c.pass,
            actual: c.actual,
            expected: c.expected,
            type: c.type,
          }));
          v.output = event.output as string | undefined;
          v.attempts = (v.attempts ?? 0) + 1;
          v.failedAttempts = (v.failedAttempts ?? 0) + (pass ? 0 : 1);
        } else if (currentStep) {
          // Legacy logs: one event per check, folded with AND.
          currentStep.verification ??= { pass: true, checks: [] };
          currentStep.verification.checks.push({
            pass: event.pass as boolean,
            actual: event.actual as string | undefined,
            expected: event.expected as string | undefined,
            type: event.assertion_type as string | undefined,
          });
          currentStep.verification.pass =
            currentStep.verification.pass && (event.pass as boolean);
        }
        break;
      }

      case 'user_input': {
        if (event.context) {
          // `[p]` paste / `[y]` Enter of a rollback command.
          const last = currentRollback?.commands.at(-1);
          if (last && event.action === 'send_to_pane') last.pasted = true;
          if (last && event.action === 'enter_sent') last.enterSent = true;
          if (last && isConfirmAction(event.action)) {
            last.confirmation = foldConfirmation(last.confirmation, event);
          }
        } else if (currentStep) {
          const action = event.action as string;
          if (action === 'enter_sent') {
            const last = currentStep.commands.at(-1);
            if (last) last.enterSent = true;
          } else if (action === 'verify_ok') {
            currentStep.verification ??= { pass: true, checks: [] };
            currentStep.verification.verifiedBy = event.actor as string;
            currentStep.verification.verifiedAt = event.ts;
          } else if (action === 'override') {
            currentStep.verification ??= { pass: false, checks: [] };
            currentStep.verification.override = {
              by: event.actor as string,
              at: event.ts,
              reason: (event.reason as string | undefined) || undefined,
            };
          } else if (isConfirmAction(action)) {
            currentStep.confirmation = foldConfirmation(
              currentStep.confirmation,
              event,
            );
          } else if (action === 'note') {
            const notes = event.notes as string | undefined;
            if (notes) currentStep.notes.push(notes);
          } else if (action === 'paste_not_run') {
            // ↵ confirmed while the [p]-pasted command was still un-run on
            // the pane's input line (#115).
            currentStep.notes.push(
              `⚠️ Marked done while the pasted command was not run: ${event.command as string}`,
            );
          } else if (action === 'resumed_after_abort') {
            // `resume` picked this step up again: what had been done on it
            // before the run stopped (pasted, Enter sent, verified).
            const notes = event.notes as string | undefined;
            if (notes) currentStep.notes.push(notes);
          } else if (action === 'done_without_run') {
            // ↵ confirmed though nothing was pasted or ran in the attached
            // pane since the step started (stray-Enter guard).
            currentStep.notes.push(
              '⚠️ Marked done with nothing pasted or run in the attached pane',
            );
          } else if (action === 'approved' || action === 'rejected') {
            currentStep.approval = {
              approver: event.actor as string,
              approved: action === 'approved',
              rationale: event.rationale as string | undefined,
              timestamp: event.ts,
            };
          }
        }
        break;
      }

      case 'evidence_captured': {
        if (currentStep) {
          currentStep.evidence.push({
            id: event.evidence_id as string | undefined,
            type: event.evidence_type as string,
            description: event.description as string | undefined,
            content: event.content as string | undefined,
            filename: event.filename as string | undefined,
            path: event.path as string | undefined,
          });
        }
        break;
      }

      case 'evidence_removed': {
        if (currentStep) {
          const removedId = event.evidence_id as string | undefined;
          currentStep.evidence = currentStep.evidence.filter(
            (e) => e.id !== removedId,
          );
        }
        break;
      }

      case 'step_complete': {
        if (currentStep) {
          currentStep.status = 'completed';
          currentStep.ended_at = event.ts;
          currentStep.duration_ms = durationMs(
            currentStep.started_at,
            event.ts,
          );
        }
        break;
      }

      case 'step_skip': {
        // A jumped-over or explicitly-skipped step. The step may never have
        // emitted step_start (jumped steps are never visited by the loop), so
        // create the record if absent, then mark it skipped.
        const index = event.step as number;
        let rec = stepsByIndex.get(index);
        if (!rec) {
          rec = {
            index,
            label: stepLabelOf(event),
            name: event.name as string,
            status: 'skipped',
            started_at: event.ts,
            commands: [],
            notes: [],
            evidence: [],
          };
          stepsByIndex.set(index, rec);
        } else {
          rec.status = 'skipped';
        }
        rec.ended_at = event.ts;
        if (typeof event.reason === 'string' && event.reason) {
          rec.skipReason = event.reason;
        }
        break;
      }

      case 'condition_answered': {
        const answer: StepConditionAnswer = {
          condition: event.condition as string,
          answer: event.answer === true,
          by: event.actor as string | undefined,
          at: event.ts,
        };
        if (event.context) {
          pendingEntryCondition = answer;
        } else {
          const rec = stepsByIndex.get(event.step as number);
          if (rec) rec.condition = answer;
        }
        break;
      }

      case 'step_failed': {
        if (currentStep) {
          currentStep.status = 'failed';
          currentStep.ended_at = event.ts;
          currentStep.failedReason = event.reason as string | undefined;
          currentStep.duration_ms = durationMs(
            currentStep.started_at,
            event.ts,
          );
        }
        break;
      }

      case 'rollback_start': {
        currentRollback = {
          step: event.step as number,
          triggeredBy: event.triggered_by as string,
          context: event.context as string | undefined,
          commands: [],
        };
        rollbacks.push(currentRollback);
        break;
      }

      case 'rollback_step': {
        if (typeof event.reason === 'string' && event.reason) {
          // Skipped by its condition before it was shown: its own record.
          currentRollback?.commands.push({
            session: '',
            command: (event.command as string | undefined) ?? '',
            name: event.name as string | undefined,
            instruction:
              (event.instruction as boolean | undefined) || undefined,
            outcome: 'skipped',
            skipReason: event.reason,
            ...(pendingEntryCondition
              ? { condition: pendingEntryCondition }
              : {}),
          });
          pendingEntryCondition = undefined;
          break;
        }
        const last = currentRollback?.commands.at(-1);
        if (last) {
          last.outcome = event.outcome as RollbackCommandRecord['outcome'];
          if (typeof event.verified === 'boolean')
            last.verified = event.verified;
        }
        break;
      }

      case 'rollback_complete': {
        if (currentRollback) {
          currentRollback.status = event.status as string;
          if (typeof event.total === 'number') {
            currentRollback.executed = event.executed as number;
            currentRollback.skipped = event.skipped as number;
            currentRollback.total = event.total;
          }
          if (typeof event.not_applicable === 'number') {
            currentRollback.notApplicable = event.not_applicable;
          }
          currentRollback = null;
        }
        break;
      }
    }
  }

  const steps = [...stepsByIndex.values()].sort((a, b) => a.index - b.index);
  return { steps, rollbacks };
}

const isConfirmAction = (action: unknown): boolean =>
  action === 'confirmed_out_of_band' || action === 'confirm_declined';

/**
 * Fold a `confirm:` answer. `y` (`confirmed_out_of_band`) sets who/when/result
 * — the latest wins, as for verification; `n` only counts, and clears nothing
 * (a step re-confirmed after a re-run keeps its earlier refusals visible).
 */
function foldConfirmation(
  previous: StepConfirmation | undefined,
  event: SessionEvent,
): StepConfirmation {
  const prompt = (event.prompt as string | undefined) ?? previous?.prompt ?? '';
  if (event.action === 'confirm_declined') {
    return { ...previous, prompt, declined: (previous?.declined ?? 0) + 1 };
  }
  return {
    prompt,
    by: event.actor as string | undefined,
    at: event.ts,
    result: (event.result as string | undefined) || undefined,
    declined: previous?.declined,
  };
}

/** Convenience wrapper returning just the `StepRecord[]` from `foldEvents`. */
export function buildStepRecords(events: SessionEvent[]): StepRecord[] {
  return foldEvents(events).steps;
}

function durationMs(
  startTs: string | undefined,
  endTs: string,
): number | undefined {
  if (!startTs) return undefined;
  try {
    return new Date(endTs).getTime() - new Date(startTs).getTime();
  } catch {
    return undefined;
  }
}
