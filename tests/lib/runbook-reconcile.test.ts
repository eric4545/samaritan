import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateReport } from '../../src/lib/report-generator';
import {
  insertedDetour,
  pendingReturns,
  reconcileRunbook,
  recordedStatusOf,
  runbookMismatches,
} from '../../src/lib/resume-state';
import {
  applyRunbookReconciles,
  foldEvents,
  type SessionEvent,
} from '../../src/lib/session-log';

let clock = 0;
const ev = (
  type: string,
  fields: Record<string, unknown> = {},
): SessionEvent => {
  clock += 1;
  return {
    ts: `2026-01-01T00:00:${String(clock).padStart(2, '0')}Z`,
    type,
    session_id: 'sess',
    ...fields,
  };
};

const list = (...names: string[]) =>
  names.map((name, i) => ({ label: String(i + 1), name }));

/** A completed, B completed, aborted on C (started), D never reached. */
function abortedRun(): SessionEvent[] {
  return [
    ev('session_start', {
      total_steps: 4,
      steps: list('Step A', 'Step B', 'Step C', 'Step D'),
    }),
    ev('step_start', { step: 0, label: '1', name: 'Step A' }),
    ev('command_displayed', { step: 0, command: 'echo a' }),
    ev('step_complete', { step: 0 }),
    ev('step_start', { step: 1, label: '2', name: 'Step B' }),
    ev('step_complete', { step: 1 }),
    ev('step_start', { step: 2, label: '3', name: 'Step C' }),
    ev('session_end', { status: 'cancelled' }),
  ];
}

describe('reconcileRunbook: match recorded steps by name', () => {
  it('a step inserted before the resume point: everything kept, new step runs first', () => {
    const now = list('Step A', 'Step A2', 'Step B', 'Step C', 'Step D');
    const rec = reconcileRunbook(abortedRun(), now, 2);
    assert.ok(rec);
    assert.deepStrictEqual(rec.map, [0, 2, 3, 4]);
    assert.strictEqual(rec.resumeAt, 3);
    assert.deepStrictEqual(rec.inserted, [1]);
    assert.deepStrictEqual(
      rec.rows.map((r) => [r.nowName, r.disposition]),
      [
        ['Step A', 'kept'],
        ['Step A2', 'new'],
        ['Step B', 'kept'],
        ['Step C', 'kept'],
        ['Step D', 'pending'],
      ],
    );
  });

  it('a removed recorded step gets a negative id and a row of its own', () => {
    const now = list('Step B', 'Step C', 'Step D');
    const rec = reconcileRunbook(abortedRun(), now, 2);
    assert.ok(rec);
    assert.deepStrictEqual(rec.map, [-1, 0, 1, 2]);
    assert.strictEqual(rec.rows[0].disposition, 'removed');
    assert.strictEqual(rec.rows[0].recordedName, 'Step A');
    assert.strictEqual(rec.rows[0].status, 'completed');
    assert.strictEqual(rec.resumeAt, 1);
    assert.deepStrictEqual(rec.inserted, []);
  });

  it('an unreached step that is gone maps to null; resume moves to the next kept step', () => {
    const now = list('Step A', 'Step B', 'Step D');
    const rec = reconcileRunbook(abortedRun(), now, 2);
    assert.ok(rec);
    // C was started (a record): removed, not null.
    assert.deepStrictEqual(rec.map, [0, 1, -1, 2]);
    assert.strictEqual(rec.resumeAt, 2);
  });

  it('flags a kept step whose command changed', () => {
    const events = abortedRun();
    events[0].steps = [
      { label: '1', name: 'Step A', command_hash: 'aaaa' },
      { label: '2', name: 'Step B', command_hash: 'bbbb' },
      { label: '3', name: 'Step C' },
      { label: '4', name: 'Step D' },
    ];
    const now = [
      { label: '1', name: 'Step A0' },
      { label: '2', name: 'Step A', command_hash: 'ffff' },
      { label: '3', name: 'Step B', command_hash: 'bbbb' },
      { label: '4', name: 'Step C' },
      { label: '5', name: 'Step D' },
    ];
    const rec = reconcileRunbook(events, now, 2);
    assert.ok(rec);
    assert.deepStrictEqual(
      rec.rows.map((r) => r.disposition),
      ['new', 'changed', 'kept', 'kept', 'pending'],
    );
  });

  it('matches repeated names by occurrence, in order', () => {
    const events = [
      ev('session_start', { steps: list('Check', 'Deploy', 'Check') }),
      ev('step_start', { step: 0, name: 'Check' }),
      ev('step_complete', { step: 0 }),
      ev('step_start', { step: 1, name: 'Deploy' }),
      ev('step_complete', { step: 1 }),
      ev('step_start', { step: 2, name: 'Check' }),
    ];
    const rec = reconcileRunbook(
      events,
      list('Check', 'Backup', 'Deploy', 'Check'),
      2,
    );
    assert.ok(rec);
    assert.deepStrictEqual(rec.map, [0, 2, 3]);
  });

  it('leaves new steps that `when:` excludes out of the detour', () => {
    const now = list('Step A', 'Step A2', 'Step B', 'Step C', 'Step D');
    const rec = reconcileRunbook(abortedRun(), now, 2, new Set([1]));
    assert.deepStrictEqual(rec?.inserted, []);
  });

  it('cannot reconcile a log without a recorded step list', () => {
    const events = abortedRun().slice(1);
    assert.strictEqual(reconcileRunbook(events, list('Step A'), 0), undefined);
  });
});

describe('insertedDetour', () => {
  it('runs the new steps in order, then back to the resume step', () => {
    assert.deepStrictEqual(insertedDetour([3, 1], 5), [
      { to: 5, revisiting: 3, inserted: true },
      { to: 3, revisiting: 1, inserted: true },
    ]);
    assert.deepStrictEqual(insertedDetour([], 5), []);
  });
});

/** The abortedRun, reconciled to A, A2, B, C, D (A2 inserted). */
function reconciledRun(): SessionEvent[] {
  return [
    ...abortedRun(),
    ev('runbook_reconciled', {
      map: [0, 2, 3, 4],
      steps: list('Step A', 'Step A2', 'Step B', 'Step C', 'Step D'),
      counts: { kept: 3, new: 1, pending: 1 },
      actor: 'alice',
      return_stack: [{ to: 3, revisiting: 1, inserted: true }],
    }),
  ];
}

describe('applyRunbookReconciles: one numbering for every reader', () => {
  it('re-addresses steps and labels recorded before the reconcile', () => {
    const events = applyRunbookReconciles(reconciledRun());
    const starts = events.filter((e) => e.type === 'step_start');
    assert.deepStrictEqual(
      starts.map((e) => [e.step, e.label, e.name]),
      [
        [0, '1', 'Step A'],
        [2, '3', 'Step B'],
        [3, '4', 'Step C'],
      ],
    );
    const status = recordedStatusOf(events);
    assert.strictEqual(status(0), 'completed');
    assert.strictEqual(status(1), undefined);
    assert.strictEqual(status(2), 'completed');
    assert.strictEqual(status(3), 'pending');
  });

  it('the reconciled log passes the position check against the new list', () => {
    const events = applyRunbookReconciles(reconciledRun());
    assert.deepStrictEqual(
      runbookMismatches(
        events,
        list('Step A', 'Step A2', 'Step B', 'Step C', 'Step D'),
        1,
      ),
      [],
    );
  });

  it('the reconcile records the detour, so an abort before it ends resumes on it', () => {
    const events = applyRunbookReconciles(reconciledRun());
    assert.deepStrictEqual(pendingReturns(events, 1), [
      { to: 3, revisiting: 1, inserted: true },
    ]);
  });

  it('a removed step folds apart, with everything recorded on it', () => {
    const events = applyRunbookReconciles([
      ...abortedRun(),
      ev('runbook_reconciled', {
        map: [-1, 0, 1, 2],
        steps: list('Step B', 'Step C', 'Step D'),
      }),
    ]);
    const folded = foldEvents(events);
    assert.deepStrictEqual(
      folded.steps.map((s) => s.name),
      ['Step B', 'Step C'],
    );
    assert.strictEqual(folded.removed?.length, 1);
    assert.strictEqual(folded.removed?.[0].name, 'Step A');
    assert.strictEqual(folded.removed?.[0].label, '1');
    assert.strictEqual(folded.removed?.[0].commands[0].command, 'echo a');
  });

  it('chains two reconciles: an early event goes through both', () => {
    const events = applyRunbookReconciles([
      ...reconciledRun(),
      ev('step_start', { step: 1, label: '2', name: 'Step A2' }),
      ev('step_complete', { step: 1 }),
      ev('runbook_reconciled', {
        map: [1, 2, 3, 4, 5],
        steps: list(
          'Step Z',
          'Step A',
          'Step A2',
          'Step B',
          'Step C',
          'Step D',
        ),
      }),
    ]);
    assert.deepStrictEqual(
      events
        .filter((e) => e.type === 'step_start')
        .map((e) => [e.step, e.name]),
      [
        [1, 'Step A'],
        [3, 'Step B'],
        [4, 'Step C'],
        [2, 'Step A2'],
      ],
    );
    // The first reconcile's return stack moved through the second.
    assert.deepStrictEqual(
      events.find((e) => e.type === 'runbook_reconciled')?.return_stack,
      [{ to: 4, revisiting: 2, inserted: true }],
    );
  });

  it('a log without a reconcile comes back unchanged', () => {
    const events = abortedRun();
    assert.strictEqual(applyRunbookReconciles(events), events);
  });
});

describe('report: a run reconciled to an edited runbook', () => {
  it('says the runbook changed and keeps removed steps apart', async () => {
    const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'reconcile-report-'));
    try {
      const file = join(dir, 'events.jsonl');
      const events = [
        ...abortedRun(),
        ev('runbook_reconciled', {
          map: [-1, 0, 1, 2],
          steps: list('Step B', 'Step C', 'Step D'),
          counts: { removed: 1, kept: 2, pending: 1 },
          actor: 'alice',
        }),
        ev('session_start', {
          total_steps: 3,
          steps: list('Step B', 'Step C', 'Step D'),
        }),
      ];
      writeFileSync(
        file,
        `${events.map((e) => JSON.stringify(e)).join('\n')}\n`,
      );
      const report = generateReport(file);
      assert.match(report, /Steps completed: 1\/3/);
      assert.match(report, /## Runbook changed during the run/);
      assert.match(
        report,
        /applied by alice\): 2 kept, 1 no longer in the runbook/,
      );
      assert.match(report, /### Recorded step 1: Step A/);
      assert.doesNotMatch(report, /## Step 1: Step A/);
      assert.match(report, /## Step 1: Step B/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
