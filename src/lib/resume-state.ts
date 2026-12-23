import type { StepRecord } from '../models/step-record';
import { foldEvents, type SessionEvent } from './session-log';

/**
 * What `resume` needs to know from a run's `events.jsonl` before it picks
 * up again. Pure: no file access, no console. The run's step indices are
 * only meaningful against the step list they were recorded for, so these
 * helpers also detect a runbook edited between the abort and the resume.
 */

/** One step of the flat step list a run walked (`session_start.steps`). */
export interface RecordedStep {
  label?: string;
  name: string;
  /**
   * A short hash of the step's command / script as the run would show it,
   * so `resume` can tell a step that kept its name but got another command.
   * Absent in logs written before it existed, and on a step with neither.
   */
  command_hash?: string;
}

/**
 * The status each step ended with, folded from the events (the same fold
 * the report uses). `undefined` for a step the run never reached.
 */
export function recordedStatusOf(
  events: SessionEvent[],
): (index: number) => StepRecord['status'] | undefined {
  const byIndex = new Map(
    foldEvents(events).steps.map((s) => [s.index, s.status] as const),
  );
  return (index) => byIndex.get(index);
}

/**
 * The step list of the latest `session_start` (or `runbook_reconciled`, which
 * re-addressed the run to an edited runbook) that recorded one.
 */
export function recordedStepList(
  events: SessionEvent[],
): RecordedStep[] | undefined {
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k];
    if (
      (e.type === 'session_start' || e.type === 'runbook_reconciled') &&
      Array.isArray(e.steps)
    ) {
      return e.steps as RecordedStep[];
    }
  }
  return undefined;
}

/** A recorded step that is no longer at the same position in the runbook. */
export interface RunbookMismatch {
  index: number;
  label?: string;
  recorded: string;
  /** The step now at that position; `undefined` when the list got shorter. */
  now?: string;
}

/**
 * The positions where the runbook no longer matches what the run recorded.
 * Checked: every step the run has a record for (started, done, skipped)
 * and the step it resumes at. Steps after that which the run never reached
 * may change freely. Identity is the step name as the run showed it
 * (variables resolved), because events address steps by index only:
 * a step added or removed before the resume point would make every later
 * record, and the resume position itself, point at a different step.
 */
export function runbookMismatches(
  events: SessionEvent[],
  current: RecordedStep[],
  resumeIndex: number,
): RunbookMismatch[] {
  const recordedNames = new Map<number, { name: string; label?: string }>();
  for (const s of foldEvents(events).steps) {
    if (s.name) recordedNames.set(s.index, { name: s.name, label: s.label });
  }
  const list = recordedStepList(events);
  const atResume = list?.[resumeIndex];
  if (atResume && !recordedNames.has(resumeIndex)) {
    recordedNames.set(resumeIndex, atResume);
  }

  return [...recordedNames.entries()]
    .sort(([a], [b]) => a - b)
    .filter(([index, rec]) => current[index]?.name !== rec.name)
    .map(([index, rec]) => ({
      index,
      label: rec.label,
      recorded: rec.name,
      now: current[index]?.name,
    }));
}

/** What happened on a step that was left unfinished when the run stopped. */
export interface InterruptedStepRecap {
  index: number;
  label?: string;
  name: string;
  startedAt: string;
  /** The last command pasted or sent for it. */
  command?: string;
  pastedAt?: string;
  /** Enter pressed from samaritan (`[y]`, `[!]`, re-run). */
  enterSentAt?: string;
  verify?: { pass: boolean; at: string };
  /** The last output captured for it (verify or capture). */
  output?: string;
}

const STEP_END = new Set(['step_complete', 'step_skip', 'step_failed']);

/**
 * Recap of the step a run stopped on, for `resume`: everything recorded for
 * it since it last finished (a step aborted twice keeps the first attempt's
 * Enter: that command may have run). Rollback activity (`context`) is not
 * the step's own command and is left out. `undefined` when the step's last
 * attempt ended (done, skipped, failed) or never started.
 */
export function interruptedStepRecap(
  events: SessionEvent[],
  index: number,
): InterruptedStepRecap | undefined {
  // Where the attempts since the step last finished begin.
  let from = -1;
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k];
    // A rollback's entries carry the step that triggered it as `step`:
    // their start / end is not the step's.
    if (e.step !== index || e.context) continue;
    if (STEP_END.has(e.type)) break;
    if (e.type === 'step_start') from = k;
  }
  if (from < 0) return undefined;

  const start = events[from];
  const recap: InterruptedStepRecap = {
    index,
    label: typeof start.label === 'string' ? start.label : undefined,
    name: String(start.name ?? ''),
    startedAt: start.ts,
  };

  let current: number | undefined = index;
  for (const e of events.slice(from + 1)) {
    if ((e.type === 'step_start' || e.type === 'step_skip') && !e.context) {
      current = e.step as number;
      continue;
    }
    if (current !== index || e.context) continue;
    if (e.step !== undefined && e.step !== index) continue;
    if (e.type === 'user_input' && e.action === 'send_to_pane') {
      recap.pastedAt = e.ts;
      recap.command = (e.command as string | undefined) ?? recap.command;
    } else if (e.type === 'user_input' && e.action === 'enter_sent') {
      recap.enterSentAt = e.ts;
      recap.command = (e.command as string | undefined) ?? recap.command;
    } else if (e.type === 'assert_result') {
      recap.verify = { pass: e.pass === true, at: e.ts };
      if (typeof e.output === 'string') recap.output = e.output;
    } else if (e.type === 'pane_captured' && typeof e.output === 'string') {
      recap.output = e.output;
    }
  }
  return recap;
}

/** `09:12:04` from an event timestamp (UTC, like the report). */
function clockOf(ts: string): string {
  return ts.slice(11, 19);
}

/** True when samaritan sent the command to the pane before the abort. */
export function mayHaveRun(recap: InterruptedStepRecap): boolean {
  return recap.enterSentAt !== undefined;
}

/**
 * What `resume` prints above the step it picks up again: what was done on
 * it before the run stopped, and what that means for running it again.
 */
export function recapLines(recap: InterruptedStepRecap): string[] {
  const facts: string[] = [];
  if (recap.pastedAt)
    facts.push(`pasted into the pane at ${clockOf(recap.pastedAt)}`);
  if (recap.enterSentAt) {
    facts.push(`Enter sent from samaritan at ${clockOf(recap.enterSentAt)}`);
  }
  if (recap.verify) {
    facts.push(
      `verify ${recap.verify.pass ? 'PASS' : 'FAIL'} at ${clockOf(recap.verify.at)}`,
    );
  }
  const head = `↻  This step was started before the run stopped (${clockOf(recap.startedAt)}).`;
  if (facts.length === 0) {
    return [
      head,
      '   Nothing was pasted or sent from samaritan. A command typed by hand is not recorded: check the pane before running it.',
    ];
  }
  return [
    head,
    ...facts.map((f) => `   • ${f}`),
    mayHaveRun(recap)
      ? '   The command may already have run. Check its result before running it again.'
      : '   The paste was not run from samaritan. It may still be on the pane, or have been run by hand.',
  ];
}

/** The step note `resume` records, so `report.md` shows the interruption. */
export function recapNote(recap: InterruptedStepRecap): string {
  const facts = [
    recap.pastedAt && 'pasted',
    recap.enterSentAt && 'Enter sent from samaritan',
    recap.verify && `verify ${recap.verify.pass ? 'PASS' : 'FAIL'}`,
  ].filter(Boolean);
  return facts.length > 0
    ? `↻ Resumed after the run stopped on this step. Before it: ${facts.join(', ')}.`
    : '↻ Resumed after the run stopped on this step. Nothing was pasted or sent from samaritan before it.';
}

/**
 * Where the step loop has to come back to once the step it is on is done:
 * `[b]` → "re-run only", or a `needs` prerequisite run before the step that
 * needs it. A stack: the innermost return is last.
 */
export interface ReturnFrame {
  /** The step to come back to. */
  to: number;
  /** The step being run meanwhile; once the loop is past it, go back. */
  revisiting: number;
  /** Set when `revisiting` is a prerequisite of `to` (its `needs`). */
  needs?: boolean;
  /**
   * Set when `revisiting` is a step added to the runbook before the resume
   * point, run first by a `resume` that reconciled the edited file.
   */
  inserted?: boolean;
}

/** Navigation events that record the return stack they leave behind. */
const RETURN_STACK_ACTIONS: ReadonlySet<string> = new Set([
  'needs_goto',
  'rerun',
  'rerun_return',
  'back',
  'jump',
]);

/**
 * The return stack the run left behind, from the last forward navigation
 * event that recorded one (`return_stack`): a run aborted while it ran a
 * prerequisite (or re-ran one earlier step) resumes there and still comes
 * back to the step it was on. Only returns whose out-of-order step is at or
 * after `startIndex` are still pending (the loop already passed the others:
 * a `[j]` past them). Empty when nothing was pending or the log predates
 * the field.
 */
export function pendingReturns(
  events: SessionEvent[],
  startIndex: number,
): ReturnFrame[] {
  for (let k = events.length - 1; k >= 0; k--) {
    const e = events[k];
    if (e.context) continue;
    // `resume` that reconciled an edited runbook and runs its new steps first.
    const reconciled =
      e.type === 'runbook_reconciled' && Array.isArray(e.return_stack);
    if (
      !reconciled &&
      (e.type !== 'user_input' || !RETURN_STACK_ACTIONS.has(e.action as string))
    )
      continue;
    if (!Array.isArray(e.return_stack)) return [];
    return (e.return_stack as unknown[]).flatMap((f) => {
      const frame = f as Partial<ReturnFrame>;
      return typeof frame.to === 'number' &&
        typeof frame.revisiting === 'number' &&
        frame.revisiting >= startIndex &&
        frame.to > frame.revisiting
        ? [
            {
              to: frame.to,
              revisiting: frame.revisiting,
              ...(frame.needs ? { needs: true } : {}),
              ...(frame.inserted ? { inserted: true } : {}),
            },
          ]
        : [];
    });
  }
  return [];
}

/**
 * The prerequisites a run had already gone to for step `index` when it
 * stopped, in order: every `needs_goto` since that step last started.
 */
export function prerequisitesGoneTo(
  events: SessionEvent[],
  index: number,
): number[] {
  const targets = new Set<number>();
  for (const e of events) {
    if (e.context || e.step !== index) continue;
    if (e.type === 'step_start') targets.clear();
    else if (e.action === 'needs_goto' && typeof e.target === 'number')
      targets.add(e.target);
  }
  return [...targets];
}

/** What `resume` does with one step when it reconciles an edited runbook. */
export type ReconcileDisposition =
  /** Recorded, still in the file under the same name: keeps its record. */
  | 'kept'
  /** Kept, but its command is not the one the run recorded it with. */
  | 'changed'
  /** In the file now, not in the recorded list: pending, never done. */
  | 'new'
  /** In both lists, never reached by the run: still pending. */
  | 'pending'
  /** Recorded, gone from the file: its record stays, listed apart. */
  | 'removed';

/** One line of the reconciliation table `resume` prints before applying it. */
export interface ReconcileRow {
  disposition: ReconcileDisposition;
  /** Index in the runbook as it is now; absent for a removed step. */
  now?: number;
  nowLabel?: string;
  nowName?: string;
  /** Index in the recorded step list; absent for a new step. */
  recorded?: number;
  recordedLabel?: string;
  recordedName?: string;
  /** What the run recorded for it, if it reached it. */
  status?: StepRecord['status'];
}

/** A run re-addressed to an edited runbook, matched by step name. */
export interface RunbookReconcile {
  /**
   * Recorded index → index now. A recorded step that is gone gets a negative
   * id (unique across every reconcile of the run) so its events stay
   * together and fold into a record of their own; a step the run never
   * reached that is gone maps to `null`.
   */
  map: (number | null)[];
  /** The runbook as it is now, in order, with the removed steps in place. */
  rows: ReconcileRow[];
  /** The step to resume at, in the runbook as it is now. */
  resumeAt: number;
  /**
   * New steps before `resumeAt` (not left out by `when:`): they never ran,
   * so the run takes them first, in order, then comes back to `resumeAt`.
   */
  inserted: number[];
}

/** `name` + its occurrence number: two steps may share a name. */
function nameKeys(list: RecordedStep[]): string[] {
  const seen = new Map<string, number>();
  return list.map((s) => {
    const n = (seen.get(s.name) ?? 0) + 1;
    seen.set(s.name, n);
    return `${s.name}\u0000${n}`;
  });
}

/**
 * Match a run's recorded steps to the runbook as it is now, by step NAME
 * (the k-th step called X matches the k-th step called X), for `resume`
 * after the file was edited under the run. No fuzzy matching: a renamed
 * step is a removed one plus a new one. `undefined` when the log has no
 * recorded step list to match against (a log older than the field).
 *
 * `resumeIndex` is in the recorded list (the session's saved position);
 * `excluded` are the indices now that `when:` leaves out of this run.
 */
export function reconcileRunbook(
  events: SessionEvent[],
  current: RecordedStep[],
  resumeIndex: number,
  excluded: ReadonlySet<number> = new Set(),
): RunbookReconcile | undefined {
  const recorded = recordedStepList(events);
  if (!recorded) return undefined;

  const records = new Map(foldEvents(events).steps.map((s) => [s.index, s]));
  const nowByKey = new Map(nameKeys(current).map((k, i) => [k, i] as const));
  const recordedKeys = nameKeys(recorded);

  // Removed ids continue below the ones an earlier reconcile handed out.
  let nextRemoved =
    -1 -
    events
      .filter((e) => e.type === 'runbook_reconciled' && Array.isArray(e.map))
      .flatMap((e) => e.map as unknown[])
      .filter((v) => typeof v === 'number' && v < 0).length;

  const map: (number | null)[] = recordedKeys.map((key, k) => {
    const now = nowByKey.get(key);
    if (now !== undefined) return now;
    return records.has(k) ? nextRemoved-- : null;
  });
  const fromNow = new Map<number, number>();
  map.forEach((now, k) => {
    if (now !== null && now >= 0) fromNow.set(now, k);
  });

  const rows: ReconcileRow[] = current.map((step, now) => {
    const k = fromNow.get(now);
    const base = { now, nowLabel: step.label, nowName: step.name };
    if (k === undefined) return { ...base, disposition: 'new' };
    const rec = records.get(k);
    const was = recorded[k];
    const disposition: ReconcileDisposition = !rec
      ? 'pending'
      : was.command_hash &&
          step.command_hash &&
          was.command_hash !== step.command_hash
        ? 'changed'
        : 'kept';
    return {
      ...base,
      disposition,
      recorded: k,
      recordedLabel: was.label,
      recordedName: was.name,
      ...(rec ? { status: rec.status } : {}),
    };
  });
  // A removed step goes right after the step recorded before it.
  map.forEach((now, k) => {
    if (now === null || now >= 0) return;
    const row: ReconcileRow = {
      disposition: 'removed',
      recorded: k,
      recordedLabel: recorded[k].label,
      recordedName: recorded[k].name,
      status: records.get(k)?.status,
    };
    let at = 0;
    rows.forEach((r, i) => {
      if (r.recorded !== undefined && r.recorded < k) at = i + 1;
    });
    rows.splice(at, 0, row);
  });

  // The step the run stopped on, or the first recorded step after it that
  // is still in the file; else the step after the last one still recorded.
  const resumeAt = (() => {
    for (let k = resumeIndex; k < map.length; k++) {
      const now = map[k];
      if (now !== null && now >= 0) return now;
    }
    const kept = [...fromNow.keys()];
    const after = kept.length > 0 ? Math.max(...kept) + 1 : 0;
    return Math.min(after, Math.max(0, current.length - 1));
  })();
  const inserted = rows
    .filter(
      (r) =>
        r.disposition === 'new' &&
        r.now !== undefined &&
        r.now < resumeAt &&
        !excluded.has(r.now),
    )
    .map((r) => r.now as number);

  return { map, rows, resumeAt, inserted };
}

/**
 * The return stack that runs the inserted steps first, in order, and then
 * comes back to `resumeAt` (the same frames a `needs` detour leaves). The
 * innermost frame is last: the loop starts on `inserted[0]`.
 */
export function insertedDetour(
  inserted: number[],
  resumeAt: number,
): ReturnFrame[] {
  const order = [...inserted].sort((a, b) => a - b);
  const frames: ReturnFrame[] = [];
  for (let j = order.length - 1; j >= 0; j--) {
    frames.push({
      to: order[j + 1] ?? resumeAt,
      revisiting: order[j],
      inserted: true,
    });
  }
  return frames;
}
