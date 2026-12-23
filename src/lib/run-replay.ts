import type { ExpectConfig } from '../models/operation';
import { assertOutputDetailed } from './assertions';
import {
  BUILTIN_VARIABLE_NAMES,
  getBuiltinVariables,
} from './builtin-variables';
import type { FlatStep } from './flat-steps';
import type { MockRunResult, MockStepResult } from './mock-run';
import { type RecordedStep, reconcileRunbook } from './resume-state';
import { foldEvents, type SessionEvent } from './session-log';
import { SessionState } from './session-state';
import {
  mergeStepVariables,
  substituteExpectVars,
  substituteVariables,
} from './step-resolution';
import { interpolateExpect } from './tui';

/** `pane_captured.source` of the output kept by `run.capture_output`. */
export const COMPLETION_CAPTURE = 'completion';

/** The output a run recorded for one step's latest attempt. */
export interface RecordedOutput {
  output: string;
  /** When it was captured (event timestamp). */
  at: string;
  /** `verify`: judged by `[v]`; `completion`: kept by `run.capture_output`. */
  source: 'verify' | 'completion';
  /** The command was still running when it was captured. */
  partial?: boolean;
}

/** What replay reads of one recorded step. */
interface StepRecording {
  output?: RecordedOutput;
  /** The command as the run showed it, variables resolved. */
  command?: string;
  ended?: boolean;
}

const STEP_END = new Set(['step_complete', 'step_skip', 'step_failed']);

/**
 * Each forward step's recorded output and command, by step index.
 *
 * Only a verify's `assert_result.output` and a `run.capture_output` capture
 * count: both are the command's own output. The `evidence_captured` of a
 * passing verify is NOT used: it is the whole pane screen, so it holds
 * earlier steps' output and the typed commands, and a wrong `expect` could
 * match those. The latest capture wins (as in the report). A re-run drops
 * the earlier attempt's output; a step picked up again by `resume` keeps it.
 * Rollback entries (events with a `context`) are left out.
 */
export function recordedOutputs(
  events: SessionEvent[],
): Map<number, StepRecording> {
  const byStep = new Map<number, StepRecording>();
  const startedIn = new Map<number, number>();
  let segment = 0;
  for (const e of events) {
    if (e.type === 'session_start') segment += 1;
    if (e.context || typeof e.step !== 'number') continue;
    const rec = byStep.get(e.step) ?? {};
    if (e.type === 'step_start') {
      const resumed =
        !rec.ended && (startedIn.get(e.step) ?? segment) < segment;
      startedIn.set(e.step, segment);
      byStep.set(e.step, resumed ? rec : {});
      continue;
    }
    byStep.set(e.step, rec);
    if (STEP_END.has(e.type)) rec.ended = true;
    else if (e.type === 'command_displayed') rec.command = e.command as string;
    else if (e.type === 'assert_result' && typeof e.output === 'string')
      rec.output = { output: e.output, at: e.ts, source: 'verify' };
    else if (
      e.type === 'pane_captured' &&
      e.source === COMPLETION_CAPTURE &&
      typeof e.output === 'string'
    )
      rec.output = {
        output: e.output,
        at: e.ts,
        source: 'completion',
        ...(e.partial ? { partial: true } : {}),
      };
  }
  return byStep;
}

/** Which runbook and which variables a run used, from its event log. */
export interface RecordedRun {
  operationFile?: string;
  operationName?: string;
  environment?: string;
  group?: string;
  sessionId?: string;
  startedAt: Date;
  /**
   * What `--var` (or a prompt) set over the file. `undefined` in a log
   * written before it was recorded.
   */
  varOverrides?: Record<string, unknown>;
}

/** The run's identity. Throws when the log is not a run's. */
export function recordedRun(events: SessionEvent[]): RecordedRun {
  const start = events.find((e) => e.type === 'session_start');
  if (!start) throw new Error('The run log has no session_start event.');
  return {
    operationFile: start.op as string | undefined,
    operationName: start.operation as string | undefined,
    environment: start.environment as string | undefined,
    group: start.group as string | undefined,
    sessionId: start.session_id as string | undefined,
    startedAt: new Date(start.ts),
    varOverrides: start.var_overrides as Record<string, unknown> | undefined,
  };
}

/** One recorded output matched to a step of the runbook as it is now. */
export interface MatchedOutput {
  flat: FlatStep;
  index: number;
  recording: RecordedOutput;
}

export interface ReplayResult extends MockRunResult {
  /** Recorded steps the runbook no longer has (removed or renamed). */
  removed: string[];
  /** Rollback entries verified in the run: recorded, not replayed. */
  rollbackVerified: number;
  /** Every step with a recorded output, with or without an `expect`. */
  outputs: MatchedOutput[];
}

export interface ReplayInput {
  events: SessionEvent[];
  /** The runbook as it is now, flattened for the run's environment. */
  flatSteps: FlatStep[];
  /** The same list as `session_start.steps` records it. */
  current: RecordedStep[];
  /** File variables + the run's overrides + `--var`. */
  vars: Record<string, any>;
}

const USES_BUILTIN = new RegExp(
  `\\$\\{(${BUILTIN_VARIABLE_NAMES.join('|')})\\}`,
);

/**
 * Re-evaluate a recorded run against the runbook as it is now: every step's
 * current `expect` judged on the output the run recorded for it, with the
 * evaluator `[v]` uses. Nothing is executed or written. Steps are matched by
 * name (as `resume` does), so steps added or moved since do not shift the
 * outputs.
 */
export function replayRun(input: ReplayInput): ReplayResult {
  const { events, flatSteps, current, vars } = input;
  const rec = reconcileRunbook(events, current, 0);
  if (!rec)
    throw new Error(
      'This run log has no recorded step list (an older samaritan wrote it), so its outputs cannot be matched to steps.',
    );
  const { startedAt } = recordedRun(events);
  const recordings = recordedOutputs(events);
  const records = new Map(foldEvents(events).steps.map((s) => [s.index, s]));
  const results: MockStepResult[] = [];
  const outputs: MatchedOutput[] = [];

  for (const row of rec.rows) {
    if (row.now === undefined) continue;
    const flat = flatSteps[row.now];
    const { step } = flat;
    if (flat.filteredByEnv) continue;
    const recorded = row.recorded;
    const recording =
      recorded === undefined ? undefined : recordings.get(recorded);
    const output = recording?.output;
    if (output) outputs.push({ flat, index: row.now, recording: output });
    if (step.expect === undefined) continue;

    const stepName = `Step ${flat.label}: ${step.name}`;
    if (!output) {
      const record = recorded === undefined ? undefined : records.get(recorded);
      results.push({
        stepName,
        expect: step.expect,
        ...(record?.status === 'skipped' && record.skipReason
          ? { status: 'condition_false', reason: record.skipReason }
          : { status: 'skipped', reason: whyNoOutput(recorded, record) }),
      });
      continue;
    }

    // Built-ins as they were when the output was captured.
    const scope = {
      ...getBuiltinVariables({
        startTime: startedAt,
        now: new Date(output.at),
      }),
      ...vars,
    };
    const notes: string[] = [];
    if (commandChanged(flat, row.disposition, recording?.command, scope))
      notes.push(
        'the command changed since this output was recorded: the verdict is about the old command',
      );
    if (output.partial)
      notes.push('the command was still running when this was captured');
    const note = notes.length > 0 ? { notes } : {};

    let expect: ExpectConfig | ExpectConfig[] | string;
    try {
      expect = resolveExpect(step.expect, scope, step.variables);
    } catch (error: any) {
      results.push({
        stepName,
        status: 'skipped',
        reason: `expect not resolved: ${error.message} (pass it with --var)`,
        expect: step.expect,
        ...note,
      });
      continue;
    }
    const detailed = assertOutputDetailed(output.output, expect);
    results.push({
      stepName,
      status: detailed.pass ? 'pass' : 'fail',
      expect,
      detailed,
      ...note,
    });
  }

  const count = (status: MockStepResult['status']): number =>
    results.filter((r) => r.status === status).length;
  return {
    results,
    passed: count('pass'),
    failed: count('fail'),
    skipped: count('skipped'),
    evaluated: count('pass') + count('fail'),
    conditionFalse: count('condition_false'),
    removed: rec.rows
      .filter((r) => r.disposition === 'removed')
      .map((r) => `Step ${r.recordedLabel}: ${r.recordedName}`),
    rollbackVerified: new Set(
      events
        .filter((e) => e.type === 'assert_result' && e.context)
        .map((e) => `${e.step}/${e.context}/${e.index}`),
    ).size,
    outputs,
  };
}

function whyNoOutput(
  recorded: number | undefined,
  record: { status: string } | undefined,
): string {
  if (recorded === undefined)
    return 'not in the recorded run (new or renamed since)';
  if (!record) return 'the run never reached it';
  if (record.status === 'skipped') return 'skipped in the run';
  return 'no output recorded: it was not verified with [v] (run.capture_output keeps the output of such steps)';
}

/** The same `${VAR}` / `$NAME` resolution a live verify applies. */
function resolveExpect(
  expect: ExpectConfig | ExpectConfig[] | string,
  scope: Record<string, any>,
  stepVars: Record<string, any> | undefined,
): ExpectConfig | ExpectConfig[] | string {
  const state = new SessionState();
  for (const [name, value] of Object.entries(
    mergeStepVariables(scope, stepVars),
  ))
    state.capture(name, String(value));
  return interpolateExpect(
    substituteExpectVars(expect, scope, stepVars),
    state,
  );
}

/**
 * Whether the step's command differs from the one that produced the output.
 * The commands are compared with variables resolved (another `--var` value is
 * another command). `command_hash` (the command as authored) decides when the
 * log has no resolved command, or when the command holds a clock built-in,
 * which never resolves to the same text twice.
 */
function commandChanged(
  flat: FlatStep,
  disposition: string,
  recorded: string | undefined,
  scope: Record<string, any>,
): boolean {
  const authored =
    flat.step.command ??
    (flat.step.script ? `bash ${flat.step.script}` : undefined);
  if (recorded === undefined || !authored) return disposition === 'changed';
  if (disposition !== 'changed' && USES_BUILTIN.test(authored)) return false;
  return (
    substituteVariables(authored, scope, flat.step.variables).trim() !==
    recorded.trim()
  );
}
