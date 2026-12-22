import assert from 'node:assert';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  buildStepRecords,
  createEventLogReader,
  foldEvents,
  readEvents,
  type SessionEvent,
} from '../../src/lib/session-log';

function ev(partial: Partial<SessionEvent> & { type: string }): SessionEvent {
  return {
    ts: new Date().toISOString(),
    session_id: 's1',
    ...partial,
  } as SessionEvent;
}

describe('foldEvents: a step resumed after the run stopped on it', () => {
  // The record of the interrupted attempt: a note, evidence, a command and
  // a verify, then the run stops (session_end) and is resumed.
  const beforeStop = [
    ev({ type: 'session_start' }),
    ev({ type: 'step_start', step: 0, name: 'Deploy' }),
    ev({
      type: 'user_input',
      action: 'note',
      step: 0,
      notes: 'pre-stop note',
    }),
    ev({
      type: 'evidence_captured',
      evidence_id: 'e1',
      evidence_type: 'text',
      content: 'pre-stop evidence',
    }),
    ev({ type: 'command_displayed', session: 'default', command: 'echo a' }),
    ev({ type: 'assert_result', pass: true, checks: [], output: 'a' }),
    ev({ type: 'session_end', status: 'cancelled' }),
  ];

  it('keeps what was recorded on it before the stop', () => {
    const { steps } = foldEvents([
      ...beforeStop,
      ev({ type: 'session_start' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({
        type: 'user_input',
        action: 'note',
        step: 0,
        notes: 'after resume',
      }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.strictEqual(steps.length, 1);
    assert.strictEqual(steps[0].status, 'completed');
    assert.deepStrictEqual(steps[0].notes, ['pre-stop note', 'after resume']);
    assert.deepStrictEqual(
      steps[0].evidence.map((e) => e.content),
      ['pre-stop evidence'],
    );
    assert.strictEqual(steps[0].commands[0]?.command, 'echo a');
    assert.strictEqual(steps[0].verification?.pass, true);
  });

  it('[x] after the resume still removes evidence recorded before it', () => {
    const { steps } = foldEvents([
      ...beforeStop,
      ev({ type: 'session_start' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'evidence_removed', evidence_id: 'e1' }),
    ]);
    assert.deepStrictEqual(steps[0].evidence, []);
  });

  it('a step that FINISHED before the stop starts over when run again', () => {
    // Completed, stopped later, resumed and re-run with [b]: a re-run.
    const { steps } = foldEvents([
      ev({ type: 'session_start' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'user_input', action: 'note', step: 0, notes: 'first run' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'cancelled' }),
      ev({ type: 'session_start' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
    ]);
    assert.deepStrictEqual(steps[0].notes, []);
    assert.strictEqual(steps[0].status, 'pending');
  });

  it('[b] back to an unfinished step in the same run still starts over', () => {
    const { steps } = foldEvents([
      ev({ type: 'session_start' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'user_input', action: 'note', step: 0, notes: 'attempt 1' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
    ]);
    assert.deepStrictEqual(steps[0].notes, []);
  });
});

describe('foldEvents', () => {
  it('records ↵ over an un-run paste as a step note (#115)', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'user_input', action: 'send_to_pane', command: 'echo a' }),
      ev({ type: 'user_input', action: 'paste_not_run', command: 'echo a' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.deepStrictEqual(steps[0].notes, [
      '⚠️ Marked done while the pasted command was not run: echo a',
    ]);
  });

  it('records ↵ with nothing pasted or run as a step note', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'user_input', action: 'done_without_run' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.deepStrictEqual(steps[0].notes, [
      '⚠️ Marked done with nothing pasted or run in the attached pane',
    ]);
  });

  it('records a step resumed after the run stopped on it as a step note', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({
        type: 'user_input',
        action: 'resumed_after_abort',
        step: 0,
        notes: '↻ Resumed after the run stopped on this step.',
      }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.deepStrictEqual(steps[0].notes, [
      '↻ Resumed after the run stopped on this step.',
    ]);
  });

  it('captures command input and attaches pane output', () => {
    const { steps } = foldEvents([
      ev({
        type: 'step_start',
        step: 0,
        name: 'Deploy',
        pic: 'ops@example.com',
      }),
      ev({
        type: 'command_sent',
        session: 'execution',
        command: 'kubectl apply',
      }),
      ev({ type: 'pane_captured', session: 'execution', output: 'created' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.strictEqual(steps.length, 1);
    const step = steps[0];
    assert.strictEqual(step.status, 'completed');
    assert.strictEqual(step.pic, 'ops@example.com');
    assert.strictEqual(step.commands.length, 1);
    assert.strictEqual(step.commands[0].command, 'kubectl apply');
    assert.strictEqual(step.commands[0].output, 'created');
  });

  it('marks a jumped-over step skipped even without a step_start', () => {
    const { steps } = foldEvents([
      // step 0 is jumped over: only a step_skip event, no step_start
      ev({ type: 'step_skip', step: 0, name: 'Deploy' }),
      ev({ type: 'step_start', step: 1, name: 'Verify' }),
      ev({ type: 'step_complete', step: 1 }),
    ]);
    assert.strictEqual(steps.length, 2);
    assert.strictEqual(steps[0].name, 'Deploy');
    assert.strictEqual(steps[0].status, 'skipped');
    assert.strictEqual(steps[1].status, 'completed');
  });

  it('carries the manual step number from step_start and step_skip', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_skip', step: 0, label: '1', name: 'Deploy' }),
      ev({ type: 'step_start', step: 1, label: '1.1', name: 'Upload' }),
      // A log written before the number was recorded.
      ev({ type: 'step_start', step: 2, name: 'Verify' }),
    ]);
    assert.deepStrictEqual(
      steps.map((s) => s.label),
      ['1', '1.1', undefined],
    );
  });

  it('marks an already-started step skipped (mid-run jump)', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'step_skip', step: 0, name: 'Deploy' }),
    ]);
    assert.strictEqual(steps[0].status, 'skipped');
  });

  it('evaluates all verification checks (no short-circuit) with actual/expected', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Verify' }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: true,
        actual: '3',
        expected: '>= 3',
        assertion_type: 'count',
      }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: false,
        actual: 'CrashLoop',
        expected: 'Running',
        assertion_type: 'contains',
      }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    const v = steps[0].verification;
    assert.ok(v);
    assert.strictEqual(v.pass, false);
    assert.strictEqual(v.checks.length, 2);
    assert.strictEqual(v.checks[0].expected, '>= 3');
    assert.strictEqual(v.checks[1].actual, 'CrashLoop');
    assert.strictEqual(v.checks[1].type, 'contains');
  });

  it('keeps the final verify attempt (with full checklist) and counts attempts', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Verify' }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: false,
        output: 'Pending',
        checks: [{ pass: false, type: 'contains', expected: 'Running' }],
      }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: true,
        output: 'Running',
        checks: [{ pass: true, type: 'contains', expected: 'Running' }],
      }),
    ]);
    const v = steps[0].verification;
    assert.ok(v);
    assert.strictEqual(v.pass, true, 'final state wins');
    assert.strictEqual(v.attempts, 2);
    assert.strictEqual(v.failedAttempts, 1);
    assert.strictEqual(v.output, 'Running');
    assert.deepStrictEqual(v.checks, [
      { pass: true, type: 'contains', expected: 'Running', actual: undefined },
    ]);
  });

  it('records an override with who/when/reason', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Verify' }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: false,
        checks: [{ pass: false, type: 'line_count', expected: '2' }],
      }),
      ev({
        type: 'user_input',
        ts: '2026-10-22T18:14:46.882Z',
        action: 'override',
        step: 0,
        actor: 'alice',
        reason: 'prompt line counted',
      }),
    ]);
    assert.deepStrictEqual(steps[0].verification?.override, {
      by: 'alice',
      at: '2026-10-22T18:14:46.882Z',
      reason: 'prompt line counted',
    });
  });

  it('folds a global/nearest rollback into the rollback record, not the step', () => {
    const { steps, rollbacks } = foldEvents([
      ev({ type: 'step_start', step: 1, name: 'Deploy' }),
      ev({
        type: 'rollback_start',
        step: 1,
        triggered_by: 'alice',
        context: 'global',
      }),
      ev({
        type: 'command_sent',
        session: 'execution',
        command: 'echo undo',
        context: 'global',
      }),
      ev({
        type: 'rollback_complete',
        step: 1,
        status: 'success',
        context: 'global',
      }),
    ]);
    assert.deepStrictEqual(steps[0].commands, [], 'not a step command');
    assert.strictEqual(rollbacks[0].context, 'global');
    assert.strictEqual(rollbacks[0].commands[0].command, 'echo undo');
  });

  it('records operator-driven rollback outcomes (pasted, verified, skipped)', () => {
    const { steps, rollbacks } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({
        type: 'rollback_start',
        step: 0,
        triggered_by: 'alice',
        context: 'rollback',
      }),
      ev({
        type: 'command_displayed',
        session: 'tmux pane w:0.0',
        command: 'echo undo dev',
        context: 'rollback',
        name: 'Undo',
      }),
      ev({
        type: 'user_input',
        action: 'send_to_pane',
        command: 'echo undo dev',
        context: 'rollback',
      }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: true,
        checks: [{ pass: true, type: 'contains', expected: 'undo' }],
        context: 'rollback',
      }),
      ev({
        type: 'rollback_step',
        step: 0,
        context: 'rollback',
        index: 0,
        outcome: 'executed',
        verified: true,
      }),
      ev({
        type: 'command_displayed',
        session: 'tmux pane w:0.0',
        command: 'Tell the on-call',
        context: 'rollback',
        instruction: true,
      }),
      ev({
        type: 'rollback_step',
        step: 0,
        context: 'rollback',
        index: 1,
        outcome: 'skipped',
      }),
      ev({
        type: 'rollback_complete',
        step: 0,
        status: 'partial',
        context: 'rollback',
        executed: 1,
        skipped: 1,
        total: 2,
      }),
    ]);
    assert.strictEqual(
      steps[0].verification,
      undefined,
      'rollback [v] stays off the step',
    );
    assert.deepStrictEqual(rollbacks[0].commands, [
      {
        session: 'tmux pane w:0.0',
        command: 'echo undo dev',
        displayed: true,
        name: 'Undo',
        instruction: undefined,
        pasted: true,
        verified: true,
        outcome: 'executed',
      },
      {
        session: 'tmux pane w:0.0',
        command: 'Tell the on-call',
        displayed: true,
        name: undefined,
        instruction: true,
        outcome: 'skipped',
      },
    ]);
    assert.strictEqual(rollbacks[0].status, 'partial');
    assert.strictEqual(rollbacks[0].executed, 1);
    assert.strictEqual(rollbacks[0].total, 2);
  });

  it('records an approval decision with approver and rationale', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Gate' }),
      ev({
        type: 'user_input',
        action: 'approved',
        step: 0,
        actor: 'lead@example.com',
        rationale: 'Change ticket CHG-42 signed off',
      }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    const a = steps[0].approval;
    assert.ok(a);
    assert.strictEqual(a.approved, true);
    assert.strictEqual(a.approver, 'lead@example.com');
    assert.strictEqual(a.rationale, 'Change ticket CHG-42 signed off');
  });

  it('records a rejection as approved:false', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Gate' }),
      ev({
        type: 'user_input',
        action: 'rejected',
        step: 0,
        actor: 'lead@example.com',
      }),
    ]);
    assert.strictEqual(steps[0].approval?.approved, false);
  });

  it('omits evidence that was later removed', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Evidence' }),
      ev({
        type: 'evidence_captured',
        step: 0,
        evidence_id: 'keep',
        evidence_type: 'command_output',
        content: 'ok',
      }),
      ev({
        type: 'evidence_captured',
        step: 0,
        evidence_id: 'drop',
        evidence_type: 'command_output',
        content: 'oops',
      }),
      ev({ type: 'evidence_removed', step: 0, evidence_id: 'drop' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    const ids = steps[0].evidence.map((e) => e.id);
    assert.deepStrictEqual(ids, ['keep']);
  });

  it('builds a rollback record with command, output and status', () => {
    const { rollbacks } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'rollback_start', step: 0, triggered_by: 'assertion_failed' }),
      ev({
        type: 'command_sent',
        session: 'execution',
        command: 'kubectl rollout undo',
        context: 'rollback',
      }),
      ev({
        type: 'pane_captured',
        session: 'execution',
        output: 'rolled back',
        context: 'rollback',
      }),
      ev({ type: 'rollback_complete', step: 0, status: 'success' }),
    ]);
    assert.strictEqual(rollbacks.length, 1);
    assert.strictEqual(rollbacks[0].triggeredBy, 'assertion_failed');
    assert.strictEqual(
      rollbacks[0].commands[0].command,
      'kubectl rollout undo',
    );
    assert.strictEqual(rollbacks[0].commands[0].output, 'rolled back');
    assert.strictEqual(rollbacks[0].status, 'success');
  });

  it('dedupes a re-run step (resume) by index instead of duplicating', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'session_end', status: 'paused' }),
      // resume re-enters the same step index
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'command_sent', session: 'execution', command: 'retry' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.strictEqual(steps.length, 1);
    assert.strictEqual(steps[0].status, 'completed');
  });

  it('buildStepRecords returns just the steps array', () => {
    const records = buildStepRecords([
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
    ]);
    assert.strictEqual(records.length, 1);
    assert.strictEqual(records[0].name, 'A');
  });
});

describe('readEvents', () => {
  const dir = mkdtempSync(join(tmpdir(), 'samaritan-readevents-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('skips a malformed trailing line (mid-append) without throwing', () => {
    const path = join(dir, 'events.jsonl');
    const valid = JSON.stringify({
      ts: 't',
      session_id: 's',
      type: 'step_start',
    });
    writeFileSync(path, `${valid}\n{"type":"step_comp`, 'utf-8');
    const events = readEvents(path);
    assert.strictEqual(events.length, 1);
    assert.strictEqual(events[0].type, 'step_start');
  });

  it('returns [] for a missing file', () => {
    const path = join(dir, 'does-not-exist.jsonl');
    assert.strictEqual(existsSync(path), false);
    assert.deepStrictEqual(readEvents(path), []);
  });
});

describe('foldEvents — [y] Enter sent from samaritan', () => {
  it('marks the step command and the rollback entry it ran', () => {
    const { steps, rollbacks } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'command_displayed', session: 'w', command: 'echo deploy' }),
      ev({
        type: 'user_input',
        action: 'send_to_pane',
        command: 'echo deploy',
      }),
      ev({ type: 'user_input', action: 'enter_sent', command: 'echo deploy' }),
      ev({ type: 'rollback_start', step: 0, context: 'rollback' }),
      ev({
        type: 'command_displayed',
        session: 'w',
        command: 'echo undo',
        context: 'rollback',
      }),
      ev({
        type: 'user_input',
        action: 'send_to_pane',
        command: 'echo undo',
        context: 'rollback',
      }),
      ev({
        type: 'user_input',
        action: 'enter_sent',
        command: 'echo undo',
        context: 'rollback',
      }),
    ]);
    assert.strictEqual(steps[0].commands[0].enterSent, true);
    assert.strictEqual(rollbacks[0].commands[0].pasted, true);
    assert.strictEqual(rollbacks[0].commands[0].enterSent, true);
  });
});

describe('foldEvents — a rollback walked as steps', () => {
  const rb = (
    type: string,
    index: number,
    extra: Record<string, unknown> = {},
  ) => ev({ type, step: 0, index, context: 'rollback', ...extra });

  it('one record per entry, by index; entry events never touch the step', () => {
    const { steps, rollbacks } = foldEvents([
      ev({ type: 'step_start', step: 0, label: '1', name: 'Deploy' }),
      ev({ type: 'rollback_start', step: 0, context: 'rollback' }),
      rb('step_start', 0, { label: '1', name: 'Restore', section: true }),
      rb('step_complete', 0),
      rb('step_start', 2, {
        label: '1.2',
        name: 'Undo',
        command: 'echo undo',
        session: 'tmux pane w:0.0',
      }),
      rb('user_input', 2, { action: 'note', notes: 'first try' }),
      // [b] back inside the rollback: the re-run replaces the attempt.
      rb('step_start', 2, { label: '1.2', name: 'Undo', command: 'echo undo' }),
      rb('assert_result', 2, {
        pass: true,
        checks: [{ pass: true, type: 'contains', expected: 'undo' }],
        output: 'undo',
      }),
      rb('evidence_captured', 2, {
        evidence_id: 'e1',
        evidence_type: 'text',
        content: 'restored',
      }),
      rb('step_complete', 2),
      rb('rollback_step', 2, { outcome: 'executed', verified: true }),
      // [j] over entry 3: never started.
      rb('step_skip', 3, { label: '2', name: 'Purge' }),
      rb('step_start', 4, { label: '3', name: 'Sign-off' }),
      rb('user_input', 4, { action: 'rejected', actor: 'alice' }),
      rb('rollback_step', 4, { outcome: 'rejected' }),
      ev({
        type: 'rollback_complete',
        step: 0,
        context: 'rollback',
        status: 'partial',
      }),
    ]);
    assert.strictEqual(steps.length, 1);
    assert.deepStrictEqual(steps[0].notes, []);
    assert.deepStrictEqual(steps[0].evidence, []);
    assert.strictEqual(steps[0].status, 'pending');

    const entries = rollbacks[0].commands;
    assert.deepStrictEqual(
      entries.map((c) => [c.label, c.outcome, c.section ?? false]),
      [
        ['1', undefined, true],
        ['1.2', 'executed', false],
        ['2', 'skipped', false],
        ['3', 'rejected', false],
      ],
    );
    const undo = entries[1];
    assert.strictEqual(undo.notes, undefined, 'the re-run replaced it');
    assert.strictEqual(undo.verification?.pass, true);
    assert.strictEqual(undo.verified, true);
    assert.deepStrictEqual(
      undo.evidence?.map((e) => e.content),
      ['restored'],
    );
    assert.strictEqual(entries[3].approval?.approved, false);
  });
});

describe('foldEvents: notes from the needs gate', () => {
  it('folds needs_prerequisite / needs_satisfied / needs_override as step notes', () => {
    const { steps } = foldEvents([
      ev({ type: 'step_start', step: 0, name: 'derive' }),
      ev({
        type: 'user_input',
        step: 0,
        action: 'needs_prerequisite',
        notes: '⛓ Run first: Step 3: update needs it',
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 2, name: 'update' }),
      ev({
        type: 'user_input',
        step: 2,
        action: 'needs_satisfied',
        notes: '⛓ Its needs ran first: Step 1: derive',
      }),
      ev({ type: 'step_start', step: 3, name: 'verify' }),
      ev({
        type: 'user_input',
        step: 3,
        action: 'needs_override',
        notes: '⚠️ Started without its needs: Step 1: derive (skipped)',
      }),
    ]);
    assert.deepStrictEqual(
      steps.map((s) => s.notes),
      [
        ['⛓ Run first: Step 3: update needs it'],
        ['⛓ Its needs ran first: Step 1: derive'],
        ['⚠️ Started without its needs: Step 1: derive (skipped)'],
      ],
    );
  });

  it('folds them onto a rollback entry too', () => {
    const { rollbacks } = foldEvents([
      ev({ type: 'rollback_start', step: 1, context: 'rollback' }),
      ev({
        type: 'step_start',
        step: 1,
        index: 1,
        label: '2',
        name: 'undo',
        context: 'rollback',
      }),
      ev({
        type: 'user_input',
        step: 1,
        index: 1,
        action: 'needs_satisfied',
        notes: '⛓ Its needs ran first: Rollback 1: derive',
        context: 'rollback',
      }),
    ]);
    assert.deepStrictEqual(rollbacks[0].commands.at(-1)?.notes, [
      '⛓ Its needs ran first: Rollback 1: derive',
    ]);
  });
});

describe('createEventLogReader', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sam-log-reader-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('reads what was appended, and always equals readEvents', () => {
    const log = join(dir, 'events.jsonl');
    const read = createEventLogReader(log);
    assert.deepStrictEqual(read(), [], 'no log yet');
    writeFileSync(log, '');
    for (const name of ['Deploy web-server', 'Vérifier ✅', 'Done']) {
      appendFileSync(
        log,
        `${JSON.stringify(ev({ type: 'step_start', step: 0, name }))}\n`,
      );
      assert.deepStrictEqual(read(), readEvents(log));
    }
    appendFileSync(log, 'not json\n');
    assert.strictEqual(read().length, 3);
  });

  it('waits for the rest of a half-written line', () => {
    const log = join(dir, 'partial.jsonl');
    const line = JSON.stringify(ev({ type: 'step_start', name: '✅ é' }));
    const bytes = Buffer.from(`${line}\n`);
    const read = createEventLogReader(log);
    const cut = bytes.indexOf(Buffer.from('✅')) + 1; // inside a character
    writeFileSync(log, bytes.subarray(0, cut));
    assert.deepStrictEqual(read(), []);
    appendFileSync(log, bytes.subarray(cut));
    assert.deepStrictEqual(read(), readEvents(log));
    assert.strictEqual(read().length, 1);
  });

  it('applies a runbook reconcile appended later', () => {
    const log = join(dir, 'reconcile.jsonl');
    const add = (e: SessionEvent) =>
      appendFileSync(log, `${JSON.stringify(e)}\n`);
    const read = createEventLogReader(log);
    add(ev({ type: 'step_start', step: 0, name: 'Deploy' }));
    assert.strictEqual(read()[0].step, 0);
    add(ev({ type: 'runbook_reconciled', map: [1], steps: [] }));
    assert.strictEqual(read()[0].step, 1);
    assert.deepStrictEqual(read(), readEvents(log));
  });
});
