import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { FlatStep } from '../../src/lib/flat-steps';
import { recordedStepsOf } from '../../src/lib/prepare-operation';
import { recordedOutputs, replayRun } from '../../src/lib/run-replay';
import type { SessionEvent } from '../../src/lib/session-log';
import type { Step } from '../../src/models/operation';

const ev = (type: string, rest: Record<string, unknown> = {}): SessionEvent =>
  ({ ts: '2026-01-01T00:00:00Z', session_id: 's', type, ...rest }) as never;

const flat = (steps: Array<Partial<Step>>): FlatStep[] =>
  steps.map((s, i) => ({
    label: String(i + 1),
    step: { type: 'manual', command: 'true', ...s } as Step,
  }));

const verified = (step: number, name: string, output: string) => [
  ev('step_start', { step, name }),
  ev('command_displayed', { step, command: 'true' }),
  ev('assert_result', { step, pass: true, output, checks: [] }),
  ev('step_complete', { step }),
];

function replay(
  was: Array<Partial<Step>>,
  now: Array<Partial<Step>>,
  events: SessionEvent[],
  vars: Record<string, any> = {},
) {
  const flatSteps = flat(now);
  return replayRun({
    events: [
      ev('session_start', { steps: recordedStepsOf(flat(was)) }),
      ...events,
    ],
    flatSteps,
    current: recordedStepsOf(flatSteps),
    vars,
  });
}

describe('replayRun', () => {
  it('matches by name when steps were added, removed or moved', () => {
    const r = replay(
      [{ name: 'A' }, { name: 'Gone' }, { name: 'B' }],
      [
        { name: 'New', expect: { contains: 'x' } },
        { name: 'B', expect: { contains: 'out-b' } },
        { name: 'A', expect: { contains: 'out-a' } },
      ],
      [
        ...verified(0, 'A', 'out-a'),
        ...verified(1, 'Gone', 'out-g'),
        ...verified(2, 'B', 'out-b'),
      ],
    );
    assert.deepStrictEqual(
      r.results.map((x) => [x.stepName, x.status]),
      [
        ['Step 1: New', 'skipped'],
        ['Step 2: B', 'pass'],
        ['Step 3: A', 'pass'],
      ],
    );
    assert.match(r.results[0].reason ?? '', /new or renamed/);
    assert.deepStrictEqual(r.removed, ['Step 2: Gone']);
  });

  it('never judges the evidence screen, which holds earlier output', () => {
    const steps = [{ name: 'A', expect: { contains: '3/3' } }];
    const r = replay(steps, steps, [
      ...verified(0, 'A', 'healthy'),
      ev('evidence_captured', {
        step: 0,
        evidence_type: 'command_output',
        content: '$ echo 3/3\n3/3\n$ echo healthy\nhealthy',
      }),
    ]);
    assert.strictEqual(r.failed, 1);
  });

  it('flags a changed command, not a clock built-in or an equal text', () => {
    const at = (command: string, recorded: string, was = command) => {
      const step = { name: 'A', expect: { contains: 'x' } };
      return replay(
        [{ ...step, command: was }],
        [{ ...step, command }],
        [
          ev('step_start', { step: 0, name: 'A' }),
          ev('command_displayed', { step: 0, command: recorded }),
          ev('assert_result', { step: 0, pass: true, output: 'x', checks: [] }),
        ],
        { APP: 'web-server' },
      ).results[0].notes;
    };
    assert.match(at('echo new', 'echo old', 'echo old')?.[0] ?? '', /changed/);
    assert.strictEqual(
      at('echo ${APP}', 'echo web-server', 'echo web-server'),
      undefined,
    );
    assert.strictEqual(at('echo ${CURRENT_TIME}', 'echo 01:02:03'), undefined);
    assert.match(at('echo ${APP}', 'echo cache')?.[0] ?? '', /changed/);
  });

  it('a condition false in the run is not a skip; a jump is', () => {
    const steps = [
      { name: 'A', expect: { contains: 'x' } },
      { name: 'B', expect: { contains: 'x' } },
      { name: 'C', expect: { contains: 'x' } },
    ];
    const r = replay(steps, steps, [
      ev('step_skip', { step: 0, name: 'A', reason: 'if: failure()' }),
      ev('step_skip', { step: 1, name: 'B' }),
    ]);
    assert.strictEqual(r.conditionFalse, 1);
    assert.deepStrictEqual(
      r.results.slice(1).map((x) => x.reason),
      ['skipped in the run', 'the run never reached it'],
    );
  });

  it('an unresolved variable in the expect is unverifiable, not a verdict', () => {
    const steps = [{ name: 'A', expect: { not_contains: '${NOPE}' } }];
    const r = replay(steps, steps, verified(0, 'A', 'ok'));
    assert.strictEqual(r.skipped, 1);
    assert.match(r.results[0].reason ?? '', /NOPE/);
  });

  it('resolves step variables, lists and lines_match as a live verify', () => {
    const steps = [
      {
        name: 'A',
        variables: { N: 3 },
        expect: [{ contains: 'n=${N}' }, { lines_match: ['n=${N}'] }],
      },
    ] as Array<Partial<Step>>;
    assert.strictEqual(replay(steps, steps, verified(0, 'A', 'n=3')).passed, 1);
  });

  it('refuses a log without a recorded step list', () => {
    assert.throws(
      () =>
        replayRun({
          events: [ev('session_start')],
          flatSteps: [],
          current: [],
          vars: {},
        }),
      /no recorded step list/,
    );
  });

  it('counts rollback verifies and keeps them out of the step', () => {
    const steps = [{ name: 'A', expect: { contains: 'x' } }];
    const r = replay(steps, steps, [
      ...verified(0, 'A', 'x'),
      ev('assert_result', {
        step: 0,
        index: 0,
        context: 'rollback',
        output: 'undone',
      }),
    ]);
    assert.strictEqual(r.passed, 1);
    assert.strictEqual(r.rollbackVerified, 1);
  });
});

describe('recordedOutputs', () => {
  const done = (output: string) =>
    ev('pane_captured', { step: 0, source: 'completion', output });
  it('takes the latest capture; a re-run drops the earlier one', () => {
    const first = verified(0, 'A', 'old');
    assert.strictEqual(
      recordedOutputs([...first, done('new')]).get(0)?.output?.output,
      'new',
    );
    assert.strictEqual(
      recordedOutputs([...first, ev('step_start', { step: 0 })]).get(0)?.output,
      undefined,
    );
  });

  it('keeps an interrupted step’s output across resume', () => {
    const start = ev('session_start');
    const events = [
      start,
      ...verified(0, 'A', 'kept').slice(0, 3),
      start,
      ev('step_start', { step: 0 }),
    ];
    assert.strictEqual(recordedOutputs(events).get(0)?.output?.output, 'kept');
  });

  it('ignores a raw automatic-mode capture', () => {
    const raw = ev('pane_captured', { step: 0, output: '$ echo x\nx\n$ ' });
    assert.strictEqual(recordedOutputs([raw]).get(0)?.output, undefined);
  });
});
