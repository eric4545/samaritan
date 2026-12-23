import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Operation } from '../models/operation';
import { parseOperationForGroup } from '../operations/parser';
import { resolveRunLog } from './postmortem-from-run';
import { prepareFlatOperation, recordedStepsOf } from './prepare-operation';
import { type ReplayResult, recordedRun, replayRun } from './run-replay';
import { withInheritedSessions } from './session-inheritance';
import { readEvents } from './session-log';
import { loadSession } from './session-persistence';

export interface LoadReplayOptions {
  /** Default: the file the run recorded. */
  operationFile?: string;
  /** Must be the run's own; needed only for a log that does not name one. */
  environment?: string;
  group?: string;
  /** `--var`: over the run's own values. */
  vars?: Record<string, any>;
}

export interface LoadedReplay {
  operation: Operation;
  operationFile: string;
  jsonlPath: string;
  environment: string;
  sessionId?: string;
  /** What makes the verdicts less certain. */
  warnings: string[];
  result: ReplayResult;
}

/**
 * Load a recorded run and replay its outputs against the runbook as it is
 * now (`replayRun`). Reads only: the run log, the runbook and, for a log
 * written before `session_start.var_overrides`, the saved session.
 */
export async function loadReplay(
  run: string,
  options: LoadReplayOptions,
): Promise<LoadedReplay> {
  const source = resolveRunLog(run);
  const events = readEvents(source.jsonlPath);
  const recorded = recordedRun(events);
  const session = recorded.sessionId
    ? loadSession(recorded.sessionId)
    : undefined;

  const environment = sameAsRun(
    'environment',
    options.environment,
    recorded.environment ?? session?.environment,
  );
  if (!environment)
    throw new Error(
      'The run log does not name its environment: pass --env <environment>.',
    );
  const group = sameAsRun(
    'group',
    options.group,
    recorded.group ?? session?.group,
    recorded.environment !== undefined,
  );

  const file =
    options.operationFile ?? recorded.operationFile ?? source.operationFile;
  if (!file || !existsSync(file))
    throw new Error(
      options.operationFile
        ? `Operation file not found: ${file}`
        : `The operation file the run recorded is not here (${file ?? 'none recorded'}): pass the file, e.g. samaritan run <operation> --mock --from-run ${run}`,
    );
  const operationFile = realpathSync(resolve(file));
  const operation = withInheritedSessions(
    await parseOperationForGroup(operationFile, group),
  );
  if (!operation.environments.some((e) => e.name === environment))
    throw new Error(
      `Environment '${environment}' of the recorded run is not in the operation. Available: ${operation.environments.map((e) => e.name).join(', ')}`,
    );

  const warnings: string[] = [];
  if (recorded.operationName && recorded.operationName !== operation.name)
    warnings.push(
      `The run is of "${recorded.operationName}", this file is "${operation.name}".`,
    );
  // The file's variables as they are now, then what the run set over them.
  // An older log does not say what that was: its session holds every value
  // the run used.
  const runVars = recorded.varOverrides ?? session?.variables;
  if (!runVars)
    warnings.push(
      'This log does not record --var values and its session is not on this machine: only the variables of the file are used. Pass the others with --var.',
    );
  else if (!recorded.varOverrides)
    warnings.push(
      'This log does not record --var values: using every variable value of its saved session, not the values in the file now.',
    );
  const vars = {
    ...(operation.common_variables ?? {}),
    ...(operation.variables?.[environment] ?? {}),
    ...runVars,
    ...options.vars,
  };

  const { flatSteps } = prepareFlatOperation(operation, environment, vars);
  const result = replayRun({
    events,
    flatSteps,
    current: recordedStepsOf(flatSteps),
    vars,
  });
  return {
    operation,
    operationFile,
    jsonlPath: source.jsonlPath,
    environment,
    sessionId: recorded.sessionId,
    warnings,
    result,
  };
}

/**
 * The run's own value; a flag may only repeat it. Outputs of another
 * environment or group would be judged against steps that never ran.
 * `known`: the log records this kind of field, so its absence means "none".
 */
function sameAsRun(
  what: string,
  given: string | undefined,
  recorded: string | undefined,
  known = false,
): string | undefined {
  if (given !== undefined && given !== recorded && (recorded || known))
    throw new Error(
      `The recorded run is for ${recorded ? `${what} '${recorded}'` : `no ${what}`}, not '${given}'.`,
    );
  return recorded ?? given;
}
