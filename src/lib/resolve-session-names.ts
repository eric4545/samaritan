import { substituteVariables } from '../lib/step-resolution';
import type {
  Operation,
  RollbackStep,
  SessionConfig,
  Step,
} from '../models/operation';

type WithSession = {
  session?: string;
  sub_steps?: WithSession[];
  rollback?: WithSession[];
  variants?: Step['variants'];
};

/**
 * Resolve `${VAR}` in session names for ONE environment: the `sessions:` keys,
 * every `session:` reference (sub-steps, rollback entries, variant rollbacks
 * and the operation-level plan) and `run.default_session`, all in one scope,
 * so a step always names the session it was written for. `${ENV}` is the
 * environment. A name nothing defines stays literal.
 *
 * Returns a copy; an operation without `sessions:` comes back unchanged.
 */
export function resolveSessionNames(
  operation: Operation,
  env: string,
  vars: Record<string, any>,
): Operation {
  if (!operation.sessions) return operation;
  const scope = { ENV: env, OPERATION_ID: operation.id, ...vars };
  const resolve = (name: string): string =>
    String(substituteVariables(name, scope));

  const list = <T extends WithSession>(steps: T[]): T[] =>
    steps.map((step) => {
      const out = { ...step };
      if (typeof step.session === 'string') out.session = resolve(step.session);
      if (Array.isArray(step.sub_steps)) out.sub_steps = list(step.sub_steps);
      if (Array.isArray(step.rollback)) out.rollback = list(step.rollback);
      if (step.variants) {
        out.variants = Object.fromEntries(
          Object.entries(step.variants).map(([name, variant]) => [
            name,
            Array.isArray(variant?.rollback)
              ? { ...variant, rollback: list(variant.rollback) }
              : variant,
          ]),
        );
      }
      return out;
    });

  const sessions: Record<string, SessionConfig> = {};
  for (const [name, config] of Object.entries(operation.sessions))
    sessions[resolve(name)] = config;

  return {
    ...operation,
    sessions,
    steps: list(operation.steps as WithSession[]) as Step[],
    ...(operation.run?.default_session && {
      run: {
        ...operation.run,
        default_session: resolve(operation.run.default_session),
      },
    }),
    ...(operation.rollback?.steps && {
      rollback: {
        ...operation.rollback,
        steps: list(
          operation.rollback.steps as WithSession[],
        ) as RollbackStep[],
      },
    }),
  };
}
