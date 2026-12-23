import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ExpectConfig, Operation, Step } from '../models/operation';
import {
  type AssertResult,
  assertOutputDetailed,
  cleanTerminalOutput,
} from './assertions';
import { getBuiltinVariables } from './builtin-variables';
import {
  conditionSkipReason,
  evaluateCondition,
  parseCondition,
} from './condition';
import {
  mergeStepVariables,
  shouldRenderStepForEnvironment,
  substituteExpectVars,
} from './step-resolution';

/** The skip reason of a step whose `ask_if:` no one can answer in a mock run. */
export const HUMAN_CONDITION_NOT_ATTESTED = 'human-condition:not-attested';

/**
 * Outcome of replaying one step's `expect` against its pre-captured evidence.
 */
export interface MockStepResult {
  stepName: string;
  /**
   * `condition_false`: its `if:` does not hold against the mock state, so the
   * step does not run (like a step `when:` leaves out); not a skip.
   */
  status: 'pass' | 'fail' | 'skipped' | 'condition_false';
  /** Why the step was skipped or not run. */
  reason?: string;
  /** What to know before trusting the verdict (`--from-run`). */
  notes?: string[];
  /** The env-resolved expect that was evaluated. */
  expect?: ExpectConfig | ExpectConfig[] | string;
  /** Full per-check detail (only set when the step was actually evaluated). */
  detailed?: { pass: boolean; actual: string; checks: AssertResult[] };
}

export interface MockRunResult {
  results: MockStepResult[];
  passed: number;
  failed: number;
  skipped: number;
  /** Steps whose expect was actually checked (passed + failed). */
  evaluated: number;
  /** Steps with an expect whose `if:` does not hold (not run, not skipped). */
  conditionFalse: number;
}

/**
 * Concatenate the `command_output`/`log` evidence captured for a given
 * environment into a single output string — the "sample" a mock run asserts
 * against. Inline `content` is used as-is; `file` references are read relative
 * to the operation directory (unreadable files are skipped). Returns
 * `undefined` when the step has no replayable output for the environment.
 */
export function sampleOutputForEnv(
  step: Step,
  environmentName: string,
  operationDir: string,
): string | undefined {
  return readSample(step, environmentName, operationDir).output;
}

/**
 * The replayable output plus the evidence files that could not be read. An
 * unreadable file makes the sample incomplete, so the mock run reports the
 * step as skipped (naming the file) instead of checking a partial output.
 */
export function readSample(
  step: Step,
  environmentName: string,
  operationDir: string,
): { output?: string; unreadable: string[] } {
  const results = step.evidence?.results?.[environmentName];
  if (!results || results.length === 0) return { unreadable: [] };

  const parts: string[] = [];
  const unreadable: string[] = [];
  for (const r of results) {
    if (r.type !== 'command_output' && r.type !== 'log') continue;
    if (typeof r.content === 'string') {
      parts.push(r.content);
    } else if (r.file) {
      try {
        parts.push(readFileSync(resolve(operationDir, r.file), 'utf-8'));
      } catch {
        unreadable.push(r.file);
      }
    }
  }
  return {
    output: parts.length > 0 ? parts.join('\n') : undefined,
    unreadable,
  };
}

/**
 * Replay each step's `expect` assertions against its pre-captured
 * `evidence.results[<env>]` output — without tmux, a terminal, or any command
 * execution. This validates that the documented verification rules actually
 * match the output that was captured, which is handy in CI.
 *
 * Steps without an `expect` are ignored; steps that have an `expect` but no
 * replayable output for the environment are reported as `skipped`.
 */
export function runMockExpect(
  operation: Operation,
  environmentName: string,
  operationDir: string,
): MockRunResult {
  // Mirror `run`'s variable layering: built-in run-time variables (as low
  // priority defaults) + common variables + env-specific overrides.
  const now = new Date();
  const envVars: Record<string, any> = {
    ...getBuiltinVariables({ startTime: now, now }),
    ...(operation.common_variables ?? {}),
    ...(operation.variables?.[environmentName] ?? {}),
  };

  const results: MockStepResult[] = [];

  // The mock state conditions read, in run order: an expect that passed is
  // `completed`, one that failed `failed`, one with no replayable evidence
  // `skipped`; a step without an expect is assumed `completed`.
  let previous: string | undefined;
  const statusById = new Map<string, string>();
  const record = (step: Step, status: string): void => {
    previous = status;
    if (step.id) statusById.set(step.id, status);
  };
  const STATUS_OF: Record<MockStepResult['status'], string> = {
    pass: 'completed',
    fail: 'failed',
    skipped: 'skipped',
    condition_false: 'skipped',
  };
  /** Mark a skipped section's sub-steps skipped, in order. */
  const skipAll = (steps: Step[] | undefined, reason: string): void => {
    for (const step of steps ?? []) {
      if (!shouldRenderStepForEnvironment(step, environmentName)) continue;
      if (step.expect !== undefined) {
        results.push({
          stepName: step.name,
          status: 'condition_false',
          reason,
          expect: step.expect,
        });
      }
      record(step, 'skipped');
      skipAll(step.sub_steps, reason);
    }
  };

  const visit = (steps?: Step[]): void => {
    if (!steps) return;
    for (const step of steps) {
      if (!shouldRenderStepForEnvironment(step, environmentName)) continue;
      // `if:` against the mock state. The caller has checked every
      // expression (parse, step ids, variables) before the replay starts.
      if (step.if !== undefined) {
        const vars = mergeStepVariables(envVars, step.variables);
        const result = evaluateCondition(parseCondition(step.if), {
          previous,
          stepStatus: (id) => statusById.get(id) ?? 'pending',
          variable: (name) => vars[name],
        });
        if (!result.value) {
          const reason = conditionSkipReason(step.if, result);
          if (step.expect !== undefined) {
            results.push({
              stepName: step.name,
              status: 'condition_false',
              reason,
              expect: step.expect,
            });
          }
          record(step, 'skipped');
          skipAll(step.sub_steps, `section "${step.name}" not run`);
          continue;
        }
      }
      // `ask_if:` needs a person: never attested here, so the step's checks
      // were not exercised — a skip, which --fail-on-skipped counts.
      if (step.ask_if) {
        if (step.expect !== undefined) {
          results.push({
            stepName: step.name,
            status: 'skipped',
            reason: `${HUMAN_CONDITION_NOT_ATTESTED} (ask_if: ${step.ask_if})`,
            expect: step.expect,
          });
        }
        record(step, 'skipped');
        skipAll(step.sub_steps, HUMAN_CONDITION_NOT_ATTESTED);
        continue;
      }
      if (step.expect !== undefined) {
        const { output: sample, unreadable } = readSample(
          step,
          environmentName,
          operationDir,
        );
        if (unreadable.length > 0) {
          results.push({
            stepName: step.name,
            status: 'skipped',
            reason: `evidence file not readable: ${unreadable.join(', ')}`,
            expect: step.expect,
          });
        } else if (sample === undefined) {
          results.push({
            stepName: step.name,
            status: 'skipped',
            reason: `no command_output/log evidence for environment "${environmentName}"`,
            expect: step.expect,
          });
        } else {
          const resolvedExpect = substituteExpectVars(
            step.expect,
            envVars,
            step.variables,
          );
          const detailed = assertOutputDetailed(
            cleanTerminalOutput(sample),
            resolvedExpect,
          );
          results.push({
            stepName: step.name,
            status: detailed.pass ? 'pass' : 'fail',
            expect: resolvedExpect,
            detailed,
          });
        }
      }
      const last = results.at(-1);
      record(
        step,
        step.expect !== undefined && last
          ? STATUS_OF[last.status]
          : 'completed',
      );
      visit(step.sub_steps);
    }
  };

  visit(operation.steps);

  return {
    results,
    passed: results.filter((r) => r.status === 'pass').length,
    failed: results.filter((r) => r.status === 'fail').length,
    skipped: results.filter((r) => r.status === 'skipped').length,
    evaluated: results.filter((r) => r.status === 'pass' || r.status === 'fail')
      .length,
    conditionFalse: results.filter((r) => r.status === 'condition_false')
      .length,
  };
}
