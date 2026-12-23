import assert from 'node:assert';
import { describe, it } from 'node:test';
import { resolveSessionNames } from '../../src/lib/resolve-session-names';
import { lintRunConfig } from '../../src/lib/run-config-lint';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';
import { getFixturePath } from '../fixtures/fixtures';

const A = '${TICKET}-${ENV}-a';
const B = '${TICKET}-${ENV}-b';

describe('resolveSessionNames', () => {
  const operation = {
    id: 'op',
    sessions: { [A]: { host: 'bastion.example.com' }, [B]: {} },
    run: { default_session: A },
    steps: [
      {
        name: 'one',
        session: A,
        rollback: [{ command: 'undo', session: B }],
        variants: { staging: { rollback: [{ command: 'v', session: B }] } },
        sub_steps: [{ name: 'sub', session: B }],
      },
    ],
    rollback: { steps: [{ command: 'global', session: B }] },
  } as unknown as Operation;

  it('resolves the keys and every reference in one scope', () => {
    const out = resolveSessionNames(operation, 'staging', {
      TICKET: 'OPS-0000',
    });
    const [a, b] = ['OPS-0000-staging-a', 'OPS-0000-staging-b'];
    assert.deepStrictEqual(out.sessions, {
      [a]: { host: 'bastion.example.com' },
      [b]: {},
    });
    const [step] = out.steps;
    assert.strictEqual(step.session, a);
    assert.strictEqual(step.sub_steps?.[0].session, b);
    assert.strictEqual(step.rollback?.[0].session, b);
    assert.strictEqual(step.variants?.staging.rollback?.[0].session, b);
    assert.strictEqual(out.rollback?.steps[0].session, b);
    assert.strictEqual(out.run?.default_session, a);
    // The authored operation is left alone.
    assert.strictEqual(operation.steps[0].session, A);
  });

  it('leaves a name nothing defines literal', () => {
    const out = resolveSessionNames(operation, 'staging', {});
    assert.strictEqual(out.steps[0].session, '${TICKET}-staging-a');
  });

  it('keepSessionNames: a run can still change a common variable', async () => {
    const file = getFixturePath('twoSessions');
    const run = await parseOperation(file, { keepSessionNames: true });
    assert.strictEqual(run.steps[0].session, A);
    const out = resolveSessionNames(run, 'staging', { TICKET: 'OPS-1' });
    assert.deepStrictEqual(Object.keys(out.sessions ?? {}), [
      'OPS-1-staging-a',
      'OPS-1-staging-b',
    ]);
  });
});

describe('lintRunConfig: variables in sessions: names', () => {
  it('warns for a name an environment cannot resolve; ${ENV} is built in', () => {
    const { warnings, errors } = lintRunConfig({
      sessions: { [A]: {} },
      environments: [{ name: 'staging' }, { name: 'production' }],
      variables: { staging: { TICKET: 'OPS-0000' }, production: {} },
    } as unknown as Operation);
    assert.deepStrictEqual(errors, []);
    assert.strictEqual(warnings.length, 1);
    assert.match(
      warnings[0],
      /^sessions: ".*" uses \$\{TICKET\} not defined for environment 'production'/,
    );
  });

  it('a default_session with a common variable is declared', () => {
    const { errors } = lintRunConfig({
      common_variables: { TICKET: 'OPS-0000' },
      sessions: { 'OPS-0000-a': {} },
      run: { default_session: '${TICKET}-a' },
      environments: [],
      variables: {},
    } as unknown as Operation);
    assert.deepStrictEqual(errors, []);
  });
});
