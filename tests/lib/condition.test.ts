import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  type ConditionContext,
  ConditionEvalError,
  ConditionSyntaxError,
  conditionRefs,
  conditionSkipReason,
  evaluateCondition,
  parseCondition,
} from '../../src/lib/condition';
import { checkOperationConditions } from '../../src/lib/condition-check';
import type { Operation } from '../../src/models/operation';

const ctx = (over: Partial<ConditionContext> = {}): ConditionContext => ({
  previous: 'completed',
  stepStatus: (id) =>
    ({ restore: 'completed', switch: 'skipped' })[id as 'restore'],
  variable: (name) =>
    ({ REGION: 'us-east-1', MODE: 'x', COUNT: 3 })[name as 'REGION'],
  ...over,
});

const run = (expr: string, c = ctx()) =>
  evaluateCondition(parseCondition(expr), c).value;

const syntaxError = (expr: string): ConditionSyntaxError => {
  try {
    parseCondition(expr);
  } catch (error) {
    assert.ok(error instanceof ConditionSyntaxError, String(error));
    return error;
  }
  assert.fail(`"${expr}" parsed`);
};

describe('parseCondition + evaluateCondition', () => {
  it('success() / failure() read the step just before this one', () => {
    assert.strictEqual(run('success()'), true);
    assert.strictEqual(run('failure()'), false);
    assert.strictEqual(run('success()', ctx({ previous: 'failed' })), false);
    assert.strictEqual(run('failure()', ctx({ previous: 'failed' })), true);
    // A skipped step did not succeed, nor fail.
    assert.strictEqual(run('success()', ctx({ previous: 'skipped' })), false);
    assert.strictEqual(run('failure()', ctx({ previous: 'skipped' })), false);
    // The first step: nothing failed before it.
    assert.strictEqual(run('success()', ctx({ previous: undefined })), true);
  });

  it('always() is true whatever came before', () => {
    assert.strictEqual(run('always()', ctx({ previous: 'failed' })), true);
  });

  it('compares variables as strings', () => {
    assert.strictEqual(run("${MODE} == 'x'"), true);
    assert.strictEqual(run("${MODE} == 'y'"), false);
    assert.strictEqual(run("${MODE} != 'y'"), true);
    assert.strictEqual(run('${COUNT} == 3'), true);
    assert.strictEqual(run('"${MODE}" == \'${MODE}\''), true);
  });

  it('reads steps.<id>.status', () => {
    assert.strictEqual(run("steps.restore.status == 'completed'"), true);
    assert.strictEqual(run("steps.switch.status == 'completed'"), false);
    assert.strictEqual(run("steps.switch.status == 'skipped'"), true);
  });

  it('composes with && || ! and parentheses', () => {
    assert.strictEqual(run("success() && ${REGION} == 'us-east-1'"), true);
    assert.strictEqual(run("success() && ${REGION} == 'eu-west-1'"), false);
    assert.strictEqual(run("failure() || ${MODE} == 'x'"), true);
    assert.strictEqual(run("!(${MODE} == 'x')"), false);
    assert.strictEqual(run('!failure()'), true);
    assert.strictEqual(
      run("(failure() || ${MODE} == 'x') && !(${REGION} == 'eu')"),
      true,
    );
    // && binds tighter than ||.
    assert.strictEqual(run("${MODE} == 'x' || failure() && failure()"), true);
  });

  it('accepts the forms already written in this repo', () => {
    assert.strictEqual(run('${{ success() }}'), true);
    assert.strictEqual(run("${{ env.MODE == 'x' }}"), true);
    assert.strictEqual(run("${MODE} == 'x'"), true);
  });

  it('true/false literals are strings', () => {
    const c = ctx({ variable: () => 'true' });
    assert.strictEqual(run('${FLAG} == true', c), true);
    assert.strictEqual(run("${FLAG} == 'false'", c), false);
  });
});

describe('fail closed', () => {
  const cases: [string, RegExp, number][] = [
    ['step(', /unknown function step\(\)/, 1],
    ['', /empty/, 1],
    ['${{  }}', /empty/, 4],
    ["${MODE} = 'x'", /use ==/, 9],
    ["${MODE} == 'x", /unterminated/, 12],
    ['${MODE}', /not a condition on its own/, 8],
    ["!${MODE} == 'x'", /! applies to a whole comparison/, 2],
    ["${MODE} == 'x' ${MODE} == 'y'", /join conditions/, 16],
    ["steps.a.status == 'compelted'", /not a step status/, 19],
    ['steps.a == 1', /steps.<id>.status/, 1],
    ['success(1)', /no arguments/, 1],
    ["foo == 'x'", /unknown name "foo"/, 1],
    ["${MODE} > 'x'", /only == and !=/, 9],
    ["${MODE} == 'x' & failure()", /use &&/, 16],
    ["(${MODE} == 'x'", /expected "\)"/, 16],
    ['${{ success() }', /not closed/, 1],
    ["success() && ${{ env.A == 'b' }}", /may only wrap/, 14],
    ['${A-B} == 1', /expected \$\{NAME\}/, 1],
  ];
  for (const [expr, message, column] of cases) {
    it(`refuses ${JSON.stringify(expr)} at column ${column}`, () => {
      const error = syntaxError(expr);
      assert.match(error.message, message);
      assert.strictEqual(error.column, column);
    });
  }

  it('an undefined variable is an error, not false', () => {
    assert.throws(
      () => run("${NOPE} == 'x'"),
      (e: unknown) =>
        e instanceof ConditionEvalError &&
        /NOPE is not defined/.test(e.message) &&
        e.column === 1,
    );
  });

  it('an unknown step id is an error, also on the side && would skip', () => {
    assert.throws(
      () => run("failure() && steps.nope.status == 'completed'"),
      (e: unknown) =>
        e instanceof ConditionEvalError &&
        /no step with id "nope"/.test(e.message),
    );
  });
});

describe('conditionRefs / conditionSkipReason', () => {
  it('lists the variables and step ids an expression reads', () => {
    const refs = conditionRefs(
      parseCondition(
        "${A} == 'x' && env.B != ${A} || steps.s-1.status == 'skipped'",
      ),
    );
    assert.deepStrictEqual(
      refs.variables.map((v) => v.name),
      ['A', 'B'],
    );
    assert.deepStrictEqual(
      refs.steps.map((s) => s.id),
      ['s-1'],
    );
  });

  it('the skip reason names the expression and what it read', () => {
    const expr = "success() && ${REGION} == 'eu-west-1'";
    const result = evaluateCondition(parseCondition(expr), ctx());
    assert.strictEqual(
      conditionSkipReason(expr, result),
      "if: success() && ${REGION} == 'eu-west-1' (previous=completed, REGION=us-east-1)",
    );
  });
});

describe('checkOperationConditions', () => {
  /** REGION exists in production only. */
  const issues = (when?: string[]) =>
    checkOperationConditions({
      environments: [{ name: 'staging' }, { name: 'production' }],
      variables: { staging: {}, production: { REGION: 'us-east-1' } },
      steps: [
        {
          name: 'Production group',
          type: 'manual',
          if: '${REGION} == "us-east-1"',
          sub_steps: [
            { name: 'Switch', type: 'manual', command: 'true', when },
          ],
        },
      ],
    } as unknown as Operation).map((i) => i.message);

  it('checks a step only where the run has it', () => {
    assert.match(issues().join('\n'), /REGION/);
    // Its only sub-step is left out of staging, so the run drops it there.
    assert.deepStrictEqual(issues(['production']), []);
  });
});
