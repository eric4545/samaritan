import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createExecutor, ExecutorUtils } from '../../src/lib/executor';
import { renderReport } from '../../src/lib/report-generator';
import { foldEvents, type SessionEvent } from '../../src/lib/session-log';
import type { Operation } from '../../src/models/operation';

// `if:` / `ask_if:` walked through every consumer of a run: validate, the run
// loop (forward + rollback), the run-start check, `--var`, resume, --mock,
// events.jsonl, report.md and the programmatic executor.

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

const OPERATION = `name: Conditional Recovery
version: 1.0.0
description: step conditions fixture
environments:
  - name: staging
    description: Staging
    variables:
      TIER: standard
steps:
  - id: restore
    name: Restore the cache
    type: manual
    instruction: Restore web-cache from the snapshot
    rollback:
      - id: switch-back
        name: Switch traffic back
        ask_if: The original web-cache is healthy again
        instruction: Point traffic at web-cache
      - name: Delete the restored cache
        if: success()
        instruction: Delete web-cache-restored
  - name: Warm the premium tier
    type: manual
    if: "\${TIER} == 'premium'"
    instruction: Warm web-cache
  - name: Announce
    type: manual
    ask_if: The incident channel asked for an update
    instruction: Post the status update
  - name: Close out
    type: manual
    if: "steps.restore.status == 'completed' && \${TIER} == 'standard'"
    instruction: Close the change
`;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** One answer per prompt, a second apart (readline drops batched lines). */
function runSequenced(args: string[], inputs: string[]): string {
  const piped = inputs
    .map((line) => `printf ${shQuote(`${line}\\n`)}`)
    .join('; sleep 1; ');
  const cmd = `(sleep 1; ${piped}; sleep 1) | timeout 40 ${shQuote(CLI)} ${shQuote(INDEX)} ${args.map(shQuote).join(' ')}`;
  const result = spawnSync('bash', ['-c', cmd], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  return (result.stdout ?? '') + (result.stderr ?? '');
}

function cli(args: string[]): { out: string; status: number | null } {
  const result = spawnSync(CLI, [INDEX, ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    input: '',
  });
  return {
    out: (result.stdout ?? '') + (result.stderr ?? ''),
    status: result.status,
  };
}

let dir: string;
let op: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sam-conditions-'));
  op = join(dir, 'conditional-recovery.yaml');
  writeFileSync(op, OPERATION);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Run directories, oldest first. */
function runDirs(): string[] {
  const runs = join(dir, '.samaritan-runs');
  return readdirSync(runs)
    .map((d) => join(runs, d))
    .sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs);
}
function eventsOf(runDir: string): Record<string, any>[] {
  return readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
}

describe('conditions: validate', () => {
  it('reports syntax errors, unknown and forward step refs with line:col', () => {
    writeFileSync(
      op,
      OPERATION.replace(
        `if: "\${TIER} == 'premium'"`,
        'if: "success() && step("',
      ).replace(
        "steps.restore.status == 'completed'",
        "steps.nope.status == 'completed'",
      ),
    );
    const { out, status } = cli(['validate', op]);
    assert.notStrictEqual(status, 0);
    assert.match(
      out,
      /step "Warm the premium tier" if: \(24:23\) unknown function step\(\)/,
    );
    assert.match(
      out,
      /step "Close out" if: \(\d+:\d+\) no step with id "nope"/,
    );
  });

  it('an undefined variable is a warning naming --var; the run refuses to start', () => {
    writeFileSync(
      op,
      OPERATION.replace("${TIER} == 'premium'", "${MODE} == 'x'"),
    );
    const validated = cli(['validate', op]);
    assert.strictEqual(validated.status, 0, validated.out);
    assert.match(
      validated.out,
      /variable MODE is not defined in environment 'staging' — a run there refuses to start unless you pass --var MODE=<value>/,
    );

    const refused = cli(['run', op, '--env', 'staging']);
    assert.notStrictEqual(refused.status, 0);
    assert.match(
      refused.out,
      /The run cannot start: 1 step condition\(s\) cannot be evaluated\n\s+step "Warm the premium tier" if: \(24:10\) variable MODE is not defined/,
    );
    assert.ok(
      !refused.out.includes('Session:'),
      'refused before a session is created',
    );

    const withVar = runSequenced(
      ['run', op, '--env', 'staging', '--var', 'MODE=x'],
      ['q'],
    );
    assert.match(withVar, /Restore the cache/);
  });

  it('the files already in the repo still validate', () => {
    for (const file of [
      'examples/complex-deployment.yaml',
      'tests/fixtures/operations/features/conditional.yaml',
      'tests/fixtures/operations/features/step-conditions.yaml',
    ]) {
      const { out, status } = cli(['validate', file]);
      assert.strictEqual(status, 0, `${file}\n${out}`);
    }
  });
});

describe('conditions: run', () => {
  it('if: false skips before the command; ask_if y runs it; both recorded', () => {
    // step 1 ↵ · step 2 skipped by if: · step 3 ask → y, ↵ · step 4 ↵ ·
    // "All steps done" (step 1 has a rollback) ↵
    const out = runSequenced(
      ['run', op, '--env', 'staging'],
      ['', 'y', '', '', ''],
    );
    assert.match(
      out,
      /Step 2[^\n]*Warm the premium tier\n\s+⏭ {2}Skipped — condition not met: if: \$\{TIER\} == 'premium' \(TIER=standard\)/,
    );
    assert.ok(!out.includes('Warm web-cache'), 'skipped step is never shown');
    assert.match(out, /❓ Condition: The incident channel asked for an update/);

    const [runDir] = runDirs();
    const events = eventsOf(runDir);
    const skip = events.find((e) => e.type === 'step_skip');
    assert.strictEqual(skip?.step, 1);
    assert.strictEqual(
      skip?.reason,
      "if: ${TIER} == 'premium' (TIER=standard)",
    );
    const answered = events.find((e) => e.type === 'condition_answered');
    assert.deepStrictEqual(
      {
        step: answered?.step,
        condition: answered?.condition,
        answer: answered?.answer,
      },
      {
        step: 2,
        condition: 'The incident channel asked for an update',
        answer: true,
      },
    );
    assert.ok(answered?.actor, 'the operator is recorded');
    // The question comes before the step's instruction is shown.
    const asked = events.indexOf(answered as Record<string, any>);
    const shown = events.findIndex(
      (e) => e.type === 'step_complete' && e.step === 2,
    );
    assert.ok(asked < shown);
    assert.deepStrictEqual(
      events.filter((e) => e.type === 'step_complete').map((e) => e.step),
      [0, 2, 3],
    );

    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.match(report, /- Steps skipped: 1 \(1 by condition\)/);
    assert.match(report, /- Conditions attested: Step 3$/m);
    assert.match(
      report,
      /\| 2 \| Warm the premium tier \| ⏭ skipped \(condition\) \|/,
    );
    assert.match(report, /\| 3 \| Announce \| ✅ completed \| ❓ attested \|/);
    assert.match(
      report,
      /\*\*Skipped\*\*: condition not met — if: \$\{TIER\} == 'premium' \(TIER=standard\)/,
    );
    assert.match(
      report,
      /\*\*Condition \(asked before the command\)\*\*: ✅ HOLDS — attested by \S+ at .* UTC\n- Asked: The incident channel asked for an update/,
    );
  });

  it('ask_if Enter (default) skips; rollback entries are gated one by one', () => {
    // step 1: r → entry 1 ask → Enter (no) → entry 2 `if: success()` sees a
    // skipped entry → skipped · step 2 if: · step 3 ask → Enter · step 4 ↵
    const out = runSequenced(
      ['run', op, '--env', 'staging'],
      ['r', 'y', '', '', ''],
    );
    assert.match(out, /❓ Condition: The original web-cache is healthy again/);
    assert.match(
      out,
      /Skipped — condition not met: if: success\(\) \(previous=skipped\)/,
    );
    assert.match(out, /Nothing rolled back — no entry's condition held/);
    assert.ok(!out.includes('Delete web-cache-restored'));

    const [runDir] = runDirs();
    const events = eventsOf(runDir);
    const rollbackAnswer = events.find(
      (e) => e.type === 'condition_answered' && e.context,
    );
    assert.strictEqual(rollbackAnswer?.answer, false);
    assert.strictEqual(rollbackAnswer?.context, 'rollback');
    assert.deepStrictEqual(
      events
        .filter((e) => e.type === 'rollback_step')
        .map((e) => [e.index, e.outcome, e.reason]),
      [
        [
          0,
          'skipped',
          'ask_if: The original web-cache is healthy again — answered no',
        ],
        [1, 'skipped', 'if: success() (previous=skipped)'],
      ],
    );
    const done = events.find((e) => e.type === 'rollback_complete');
    assert.strictEqual(done?.not_applicable, 2);
    const stepSkip = events.find((e) => e.type === 'step_skip' && e.step === 2);
    assert.strictEqual(
      stepSkip?.reason,
      'ask_if: The incident channel asked for an update — answered no',
    );

    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.match(
      report,
      /- ⏭ skipped, condition not met: 1 Switch traffic back — Point traffic at web-cache\n {2}- Reason: ask_if: .* — answered no\n {2}\*\*Condition \(asked before the command\)\*\*: ⏭ DOES NOT HOLD/,
    );
    assert.match(
      report,
      /- ⏭ skipped, condition not met: 2 Delete the restored cache — Delete web-cache-restored\n {2}- Reason: if: success\(\) \(previous=skipped\)/,
    );
    assert.match(
      report,
      /0\/0 step\(s\) confirmed run, 2 skipped by condition/,
    );
  });

  it('ask_if y in a rollback: the entry is shown after the answer and success() lets the next one run', () => {
    // step 1: r → rollback? y → ask y → entry 1 ↵ (done) → entry 2 ↵ (done) · rest: q
    const out = runSequenced(
      ['run', op, '--env', 'staging'],
      ['r', 'y', 'y', '', '', 'q'],
    );
    // The entry's command is printed only after the question is answered.
    const rollbackAt = out.indexOf('Initiating rollback');
    const asked = out.indexOf('Does it hold?', rollbackAt);
    const shown = out.indexOf('Point traffic at web-cache', rollbackAt);
    assert.ok(rollbackAt >= 0 && asked > rollbackAt, out);
    assert.ok(shown > asked, 'asked before shown');
    const [runDir] = runDirs();
    const events = eventsOf(runDir);
    const answered = events.findIndex(
      (e) => e.type === 'condition_answered' && e.context === 'rollback',
    );
    const done = events.findIndex(
      (e) => e.type === 'step_complete' && e.context === 'rollback',
    );
    assert.ok(answered >= 0 && answered < done, 'answered before done');
    assert.deepStrictEqual(
      events
        .filter((e) => e.type === 'rollback_step')
        .map((e) => [e.index, e.outcome]),
      [
        [0, 'executed'],
        [1, 'executed'],
      ],
    );
    const report = readFileSync(join(runDir, 'report.md'), 'utf8');
    assert.match(
      report,
      /- ✅ run by operator: 1 Switch traffic back — Point traffic at web-cache\n {2}\*\*Condition \(asked before the command\)\*\*: ✅ HOLDS/,
    );
  });

  it('resume keeps a condition skip and asks ask_if again', () => {
    // run: step 1 ↵ · step 2 skipped · step 3 ask y → bar q (abort)
    const first = runSequenced(['run', op, '--env', 'staging'], ['', 'y', 'q']);
    const id = /samaritan resume (\S+)/.exec(first)?.[1];
    assert.ok(id, first);
    // resume at step 3: ask again → Enter (no) · step 4 ↵
    const resumed = runSequenced(['resume', id as string], ['', '']);
    assert.match(resumed, /❓ Condition: The incident channel asked/);

    const [runDir] = runDirs();
    const records = foldEvents(eventsOf(runDir) as SessionEvent[]).steps;
    const byIndex = Object.fromEntries(records.map((r) => [r.index, r]));
    assert.strictEqual(byIndex[1].status, 'skipped');
    assert.match(byIndex[1].skipReason ?? '', /TIER=standard/);
    assert.strictEqual(byIndex[2].status, 'skipped');
    assert.strictEqual(byIndex[2].condition?.answer, false);
    assert.strictEqual(byIndex[3].status, 'completed');
  });
});

describe('conditions: --mock', () => {
  it('machine conditions read the mock state; ask_if counts as skipped', () => {
    writeFileSync(
      op,
      `name: Mock Conditions
version: 1.0.0
description: mock
environments:
  - name: staging
    description: Staging
steps:
  - id: check
    name: Check
    type: manual
    command: echo ok
    expect: ok
    evidence:
      results:
        staging:
          - type: command_output
            content: ok
  - name: Only after a failure
    type: manual
    if: failure()
    command: echo broken
    expect: broken
  - name: Ask a person
    type: manual
    ask_if: The dashboard is green
    command: echo green
    expect: green
`,
    );
    const { out, status } = cli([
      'run',
      op,
      '--env',
      'staging',
      '--mock',
      '--fail-on-skipped',
    ]);
    assert.notStrictEqual(status, 0);
    assert.match(
      out,
      /Only after a failure — not run, condition false \(if: failure\(\) \(previous=completed\)\)/,
    );
    assert.match(
      out,
      /Ask a person — skipped \(human-condition:not-attested \(ask_if: The dashboard is green\)\)/,
    );
    assert.match(
      out,
      /Mock run summary: 1 passed, 0 failed, 1 skipped, 1 not run \(condition false\)/,
    );
    assert.match(out, /--fail-on-skipped: 1 step\(s\) skipped/);
  });
});

describe('conditions: report from events', () => {
  const ev = (partial: Record<string, unknown>): SessionEvent =>
    ({
      ts: '2026-01-01T00:00:00.000Z',
      session_id: 's1',
      ...partial,
    }) as SessionEvent;

  it('an operator skip is not a condition skip', () => {
    const events = [
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_skip', step: 0, name: 'Manual skip' }),
      ev({
        type: 'step_skip',
        step: 1,
        name: 'Gated',
        reason: 'if: failure()',
      }),
      ev({ type: 'session_end', status: 'completed' }),
    ];
    const report = renderReport(events, foldEvents(events));
    assert.match(report, /- Steps skipped: 2 \(1 by condition\)/);
    assert.match(report, /\| 1 \| Manual skip \| ⏭ skipped \|/);
    assert.match(report, /\| 2 \| Gated \| ⏭ skipped \(condition\) \|/);
  });

  it('logs without the new fields render as before', () => {
    const events = [
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 1 }),
      ev({ type: 'step_skip', step: 0, name: 'Old skip' }),
      ev({ type: 'session_end', status: 'completed' }),
    ];
    const report = renderReport(events, foldEvents(events));
    assert.match(report, /- Steps skipped: 1$/m);
    assert.ok(!report.includes('condition'));
  });
});

describe('conditions: programmatic executor', () => {
  const operation = (steps: Operation['steps']): Operation =>
    ({
      id: 'op',
      name: 'Op',
      version: '1.0.0',
      description: 'd',
      environments: [{ name: 'staging', description: 's' }],
      variables: {},
      steps,
    }) as unknown as Operation;

  it('evaluates if:, never runs an ask_if step, records the reason', async () => {
    const executor = createExecutor(
      operation([
        { id: 'a', name: 'A', type: 'automatic', command: 'echo a' },
        {
          name: 'Only on failure',
          type: 'automatic',
          command: 'echo b',
          if: 'failure()',
        },
        {
          name: 'Tier check',
          type: 'automatic',
          command: 'echo c',
          if: "steps.a.status == 'completed' && ${TIER} == 'standard'",
        },
        {
          name: 'Ask',
          type: 'automatic',
          command: 'echo d',
          ask_if: 'The dashboard is green',
        },
      ]),
      ExecutorUtils.createContext(
        'op',
        'staging',
        { TIER: 'standard' },
        'alice',
      ),
    );
    const reasons: string[] = [];
    executor.on('step_skipped', (event) => {
      if (event.reason) reasons.push(event.reason);
    });
    await executor.execute();
    const statuses = executor.getState().steps.map((s) => s.status);
    assert.deepStrictEqual(statuses, [
      'completed',
      'skipped',
      'completed',
      'skipped',
    ]);
    assert.deepStrictEqual(reasons, [
      'if: failure() (previous=completed)',
      'ask_if: The dashboard is green — not attested (no operator to ask)',
    ]);
  });
});
