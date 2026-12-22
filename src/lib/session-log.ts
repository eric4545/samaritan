import { readFileSync } from 'node:fs';
import type {
  RollbackCommandRecord,
  RollbackRecord,
  StepConditionAnswer,
  StepConfirmation,
  StepRecord,
  StepVerification,
  VerificationCheck,
} from '../models/step-record';
import { readFileFrom } from './read-file-from';

export interface SessionEvent {
  ts: string;
  type: string;
  session_id: string;
  [k: string]: unknown;
}

/**
 * Read a JSONL event log into an array of parsed events. Malformed trailing
 * lines (e.g. a partially-written line from a crashed process) are skipped
 * rather than throwing. Returns `[]` if the file doesn't exist. Events
 * written before a `runbook_reconciled` come back re-addressed to the step
 * list it recorded (`applyRunbookReconciles`).
 */
export function readEvents(jsonlPath: string): SessionEvent[] {
  let content: string;
  try {
    content = readFileSync(jsonlPath, 'utf-8');
  } catch {
    return [];
  }

  return applyRunbookReconciles(parseEventLines(content));
}

function parseEventLines(content: string): SessionEvent[] {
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

/**
 * `readEvents` for a log that is still being written: each call parses only
 * the complete lines appended since the last one. The run loop folds the log
 * after every step; re-parsing all of it (verify output included) made each
 * step slower than the one before. Same result as `readEvents`.
 */
export function createEventLogReader(jsonlPath: string): () => SessionEvent[] {
  const events: SessionEvent[] = [];
  let offset = 0;
  return () => {
    try {
      const added = readFileFrom(jsonlPath, offset);
      // A line still being written waits for its newline.
      const end = added.lastIndexOf('\n') + 1;
      for (const e of parseEventLines(added.toString('utf-8', 0, end)))
        events.push(e);
      offset += end;
    } catch {
      // no log (yet): nothing to add
    }
    return applyRunbookReconciles([...events]);
  };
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
  /** Recorded steps an edited runbook no longer has (`runbook_reconciled`). */
  removed?: StepRecord[];
} {
  const stepsByIndex = new Map<number, StepRecord>();
  const rollbacks: RollbackRecord[] = [];

  let currentStep: StepRecord | null = null;
  let currentRollback: RollbackRecord | null = null;
  // A rollback entry's `ask_if:` answer arrives before the entry's own record
  // (its `command_displayed`, or its condition skip): hold it until then.
  // Which run segment (one per `session_start`: the run, then each resume)
  // each step record was started in.
  let segment = 0;
  const segmentOf = new Map<number, number>();

  for (const event of events) {
    // What is done on a rollback entry carries the rollback's `context` and
    // belongs to the open rollback record, never to the forward step that
    // triggered the rollback.
    if (event.context && ROLLBACK_ENTRY_EVENTS.has(event.type)) {
      if (currentRollback) foldRollbackEntry(currentRollback, event);
      continue;
    }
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
        if (currentStep) {
          currentStep.commands.push({
            session: event.session as string,
            command: event.command as string,
            displayed: false,
          });
        }
        break;
      }

      case 'command_displayed': {
        if (currentStep) {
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
        if (currentStep) {
          const last = [...currentStep.commands]
            .reverse()
            .find((cmd) => !cmd.output);
          if (last) last.output = output;
        }
        break;
      }

      case 'assert_result': {
        if (currentStep && Array.isArray(event.checks)) {
          currentStep.verification = foldVerification(
            currentStep.verification,
            event,
          );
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
        if (currentStep) {
          const action = event.action as string;
          if (action === 'enter_sent') {
            const last = currentStep.commands.at(-1);
            if (last) last.enterSent = true;
            delete currentStep.doneWithoutRun;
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
            currentStep.doneWithoutRun = true;
            currentStep.notes.push(
              `⚠️ Marked done while the pasted command was not run: ${event.command as string}`,
            );
          } else if (NEEDS_NOTE_ACTIONS.has(action)) {
            // What `needs` did on the way to this step: run it first for a
            // step that needs it, its needs ran first, or started without.
            const notes = event.notes as string | undefined;
            if (notes) currentStep.notes.push(notes);
          } else if (action === 'resumed_after_abort') {
            // `resume` picked this step up again: what had been done on it
            // before the run stopped (pasted, Enter sent, verified).
            const notes = event.notes as string | undefined;
            if (notes) currentStep.notes.push(notes);
          } else if (action === 'done_without_run') {
            // ↵ confirmed though nothing was pasted or ran in the attached
            // pane since the step started (stray-Enter guard).
            currentStep.doneWithoutRun = true;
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
        // A rollback entry's answer is folded with the entry (above).
        const rec = stepsByIndex.get(event.step as number);
        if (rec) rec.condition = answer;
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
        // Always carries a context (folded above); kept for a log without.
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

  const all = [...stepsByIndex.values()].sort((a, b) => a.index - b.index);
  // A negative index is a step `resume` found gone from an edited runbook
  // (`runbook_reconciled`): not a step of this runbook, kept apart.
  const steps = all.filter((s) => s.index >= 0);
  const removed = all.filter((s) => s.index < 0);
  return { steps, rollbacks, ...(removed.length > 0 ? { removed } : {}) };
}

/**
 * Re-address the events written before each `runbook_reconciled` to the
 * step list it reconciled the run to, so every reader (fold, resume, report,
 * report merge) sees one consistent step numbering. Rewrites the step index
 * of an event (`step`, a `needs_goto` `target`, `return_stack` frames) and a
 * forward step's `label`, through every later reconcile in turn; a step that
 * is gone gets the negative id the reconcile gave it. Pure: the log on disk
 * is never rewritten (it stays the audit trail); events without a reconcile
 * are returned as they are.
 */
export function applyRunbookReconciles(events: SessionEvent[]): SessionEvent[] {
  const markers = events.flatMap((e, k) =>
    e.type === 'runbook_reconciled' && Array.isArray(e.map) ? [k] : [],
  );
  if (markers.length === 0) return events;

  // The step list the latest reconcile (or a later session_start) recorded:
  // where a re-addressed step's label comes from.
  let labels: unknown[] = [];
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k];
    if (
      (e.type === 'session_start' || e.type === 'runbook_reconciled') &&
      Array.isArray(e.steps)
    ) {
      labels = (e.steps as Array<{ label?: unknown }>).map((s) => s?.label);
      break;
    }
  }

  const out = [...events];
  // Walk back: an event before several reconciles goes through each of them,
  // the earliest first.
  let through: Array<(number | null)[]> = [];
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k];
    const isMarker = markers.includes(k);
    if (through.length === 0) {
      if (isMarker) through = [e.map as (number | null)[]];
      continue;
    }
    const move = (index: number): number | null => {
      let at: number | null = index;
      for (const map of through) {
        if (at === null || at < 0) break;
        at = at < map.length ? (map[at] ?? null) : null;
      }
      return at;
    };
    const next: SessionEvent = { ...e };
    let changed = false;
    if (typeof e.step === 'number') {
      const at = move(e.step);
      if (at !== null) {
        next.step = at;
        changed = true;
        const label = labels[at];
        if (at >= 0 && !e.context && 'label' in e && typeof label === 'string')
          next.label = label;
      }
    }
    if (e.action === 'needs_goto' && typeof e.target === 'number') {
      const at = move(e.target);
      if (at !== null) {
        next.target = at;
        changed = true;
      }
    }
    if (Array.isArray(e.return_stack)) {
      next.return_stack = (
        e.return_stack as Array<{ to?: unknown; revisiting?: unknown }>
      ).flatMap((f) => {
        if (typeof f?.to !== 'number' || typeof f.revisiting !== 'number')
          return [];
        const to = move(f.to);
        const revisiting = move(f.revisiting);
        return to !== null && to >= 0 && revisiting !== null && revisiting >= 0
          ? [{ ...f, to, revisiting }]
          : [];
      });
      changed = true;
    }
    if (changed) out[k] = next;
    // A reconcile's own return stack is already in its step list; only the
    // reconciles after it move it. Events before it go through it too.
    if (isMarker) through = [e.map as (number | null)[], ...through];
  }
  return out;
}

/** Step-loop events that, with a `context`, belong to a rollback entry. */
/** `user_input` actions of the `needs` gate, folded as step notes. */
const NEEDS_NOTE_ACTIONS: ReadonlySet<string> = new Set([
  'needs_prerequisite',
  'needs_satisfied',
  'needs_override',
]);

const ROLLBACK_ENTRY_EVENTS: ReadonlySet<string> = new Set([
  'step_start',
  'step_complete',
  'step_skip',
  'step_failed',
  'command_sent',
  'command_displayed',
  'pane_captured',
  'assert_result',
  'user_input',
  'evidence_captured',
  'evidence_removed',
  'rollback_step',
  'condition_answered',
]);

/**
 * The entry an event is about. Events from a rollback walked by the step loop
 * carry the entry's `index`; older logs (one flat rollback loop) did not, and
 * every event there was about the latest entry.
 */
function rollbackEntryOf(
  rb: RollbackRecord,
  event: SessionEvent,
): RollbackCommandRecord | undefined {
  const last = rb.commands.at(-1);
  if (typeof event.index !== 'number') return last;
  for (let k = rb.commands.length - 1; k >= 0; k--) {
    if (rb.commands[k].index === event.index) return rb.commands[k];
  }
  // An older log: its `rollback_step` had an index, its entries did not.
  return last && last.index === undefined && last.label === undefined
    ? last
    : undefined;
}

/**
 * Fold one event done on a rollback entry into the rollback record: what a
 * step records (verify, approval, evidence, notes, confirm, paste/Enter),
 * on the entry. Older logs (no `step_start` per entry, no `index`) fold as
 * they always did: one record per displayed / sent command.
 */
function foldRollbackEntry(rb: RollbackRecord, event: SessionEvent): void {
  if (event.type === 'step_start') {
    const entry: RollbackCommandRecord = {
      index: event.index as number | undefined,
      label: stepLabelOf(event),
      name: event.name as string | undefined,
      session: (event.session as string | undefined) ?? '',
      command: (event.command as string | undefined) ?? '',
      displayed: true,
      ...(event.instruction ? { instruction: true } : {}),
      ...(event.section ? { section: true } : {}),
    };
    // A re-run ([b] inside the rollback) replaces the earlier attempt.
    const at = rb.commands.findIndex((c) => c.index === entry.index);
    if (at >= 0 && entry.index !== undefined) rb.commands[at] = entry;
    else rb.commands.push(entry);
    return;
  }
  if (event.type === 'step_skip') {
    // Skipped by its `if:` / `ask_if:`: the reason, the expression's values.
    const reason =
      typeof event.reason === 'string' && event.reason
        ? { skipReason: event.reason }
        : {};
    const entry = rollbackEntryOf(rb, event);
    if (entry) Object.assign(entry, { outcome: 'skipped', ...reason });
    // Jumped over with [j], or its `if:` did not hold: never started, so
    // create it.
    else
      rb.commands.push({
        index: event.index as number | undefined,
        label: stepLabelOf(event),
        name: event.name as string | undefined,
        session: '',
        command: (event.command as string | undefined) ?? '',
        displayed: true,
        outcome: 'skipped',
        ...(event.instruction ? { instruction: true } : {}),
        ...reason,
      });
    return;
  }

  const indexed = typeof event.index === 'number';
  // Older logs: each displayed / sent command was its own entry.
  if (
    !indexed &&
    (event.type === 'command_displayed' || event.type === 'command_sent')
  ) {
    rb.commands.push({
      session: event.session as string,
      command: event.command as string,
      ...(event.type === 'command_displayed'
        ? {
            displayed: true,
            name: event.name as string | undefined,
            instruction:
              (event.instruction as boolean | undefined) || undefined,
          }
        : {}),
    });
    return;
  }

  const entry = rollbackEntryOf(rb, event);
  if (!entry) return;
  switch (event.type) {
    case 'command_displayed':
      // The pane the entry was shown for (`tmux pane …:app.0`).
      if (event.session) entry.session = event.session as string;
      break;
    case 'command_sent':
      entry.sent = true;
      if (event.session) entry.session = event.session as string;
      break;
    case 'pane_captured':
      entry.output = event.output as string;
      break;
    case 'assert_result':
      entry.verified = event.pass as boolean;
      // The checklist is kept for entries walked as steps; an older log's
      // record stays exactly as it was folded then.
      if (Array.isArray(event.checks) && entry.label !== undefined)
        entry.verification = foldVerification(entry.verification, event);
      break;
    case 'user_input': {
      const action = event.action as string;
      const note = (text: string | undefined) => {
        if (text) entry.notes = [...(entry.notes ?? []), text];
      };
      if (action === 'send_to_pane') entry.pasted = true;
      else if (action === 'enter_sent') entry.enterSent = true;
      else if (isConfirmAction(action))
        entry.confirmation = foldConfirmation(entry.confirmation, event);
      else if (action === 'note' || NEEDS_NOTE_ACTIONS.has(action))
        note(event.notes as string | undefined);
      else if (action === 'approved' || action === 'rejected')
        entry.approval = {
          approver: event.actor as string,
          approved: action === 'approved',
          rationale: event.rationale as string | undefined,
          timestamp: event.ts,
        };
      else if (action === 'override') {
        entry.verification ??= { pass: false, checks: [] };
        entry.verification.override = {
          by: event.actor as string,
          at: event.ts,
          reason: (event.reason as string | undefined) || undefined,
        };
      } else if (action === 'verify_ok') {
        entry.verification ??= { pass: true, checks: [] };
        entry.verification.verifiedBy = event.actor as string;
        entry.verification.verifiedAt = event.ts;
      } else if (action === 'paste_not_run')
        note(
          `⚠️ Marked done while the pasted command was not run: ${event.command as string}`,
        );
      else if (action === 'done_without_run')
        note('⚠️ Marked done with nothing pasted or run in the attached pane');
      break;
    }
    case 'evidence_captured':
      entry.evidence = entry.evidence ?? [];
      entry.evidence.push({
        id: event.evidence_id as string | undefined,
        type: event.evidence_type as string,
        description: event.description as string | undefined,
        content: event.content as string | undefined,
        filename: event.filename as string | undefined,
        path: event.path as string | undefined,
      });
      break;
    case 'evidence_removed':
      entry.evidence = entry.evidence?.filter(
        (e) => e.id !== (event.evidence_id as string | undefined),
      );
      break;
    case 'step_complete':
      if (!entry.section && !entry.outcome) entry.outcome = 'executed';
      break;
    case 'condition_answered':
      entry.condition = {
        condition: event.condition as string,
        answer: event.answer === true,
        by: event.actor as string | undefined,
        at: event.ts,
      };
      break;
    case 'rollback_step':
      entry.outcome = event.outcome as RollbackCommandRecord['outcome'];
      if (typeof event.verified === 'boolean') entry.verified = event.verified;
      break;
  }
}

/**
 * Fold one verify attempt (an `assert_result` with its full checklist). The
 * record keeps the FINAL state (latest attempt) plus attempt counts, so a
 * re-verified or overridden step doesn't render every failure.
 */
function foldVerification(
  previous: StepVerification | undefined,
  event: SessionEvent,
): StepVerification {
  const v = previous ?? { pass: true, checks: [] };
  const pass = event.pass as boolean;
  v.pass = pass;
  v.checks = (event.checks as VerificationCheck[]).map((c) => ({
    pass: c.pass,
    actual: c.actual,
    expected: c.expected,
    type: c.type,
    ...(c.pattern ? { pattern: c.pattern } : {}),
  }));
  v.output = event.output as string | undefined;
  v.attempts = (v.attempts ?? 0) + 1;
  v.failedAttempts = (v.failedAttempts ?? 0) + (pass ? 0 : 1);
  return v;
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
