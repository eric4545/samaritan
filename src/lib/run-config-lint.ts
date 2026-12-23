import { substituteVariables } from '../lib/step-resolution';
import type { Operation } from '../models/operation';
import { listUnresolvedTmuxSessionVars } from './tmux-session';

export interface RunConfigFindings {
  errors: string[];
  warnings: string[];
}

/**
 * `validate` checks for the `run:` block.
 *
 * `run.default_session` must name a declared `sessions:` key (a typo would
 * silently route sessionless steps nowhere). `${VAR}`s in `run.tmux_session`
 * or a `sessions:` name
 * that an environment doesn't define are warnings, not errors — `--var` can
 * still supply them — but `run`/`resume` refuse to start without them.
 */
export function lintRunConfig(operation: Operation): RunConfigFindings {
  const findings: RunConfigFindings = { errors: [], warnings: [] };
  const run = operation.run ?? {};
  const declared = Object.keys(operation.sessions ?? {});
  const common = operation.common_variables ?? {};
  const defaultSession =
    run.default_session &&
    String(substituteVariables(run.default_session, common));

  if (defaultSession && !declared.includes(defaultSession)) {
    findings.errors.push(
      `run.default_session "${run.default_session}" is not declared in sessions:` +
        (declared.length > 0
          ? ` (declared: ${declared.join(', ')})`
          : ' (no sessions: defined)'),
    );
  }

  if (declared.length === 0) {
    if (run.tmux_session === undefined) return findings;
    findings.warnings.push(
      'run.tmux_session has no effect without sessions: (it names their tmux sessions)',
    );
    return findings;
  }
  for (const env of operation.environments) {
    const vars = { ...common, ...(operation.variables[env.name] ?? {}) };
    const names: Array<[string, string | undefined]> = [
      [`run.tmux_session "${run.tmux_session}"`, run.tmux_session],
      ...declared.map((name): [string, string] => [
        `sessions: "${name}"`,
        name,
      ]),
    ];
    for (const [label, template] of names) {
      const missing = listUnresolvedTmuxSessionVars(template, vars);
      if (missing.length === 0) continue;
      findings.warnings.push(
        `${label} uses ${missing.map((m) => `\${${m}}`).join(', ')} not defined for environment '${env.name}' — define it or pass --var at run time`,
      );
    }
  }
  return findings;
}
