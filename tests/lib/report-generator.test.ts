import assert from 'node:assert';
import { homedir } from 'node:os';
import { describe, it } from 'node:test';
import { renderReport } from '../../src/lib/report-generator';
import { foldEvents, type SessionEvent } from '../../src/lib/session-log';

const ESC = '';

function ev(partial: Partial<SessionEvent> & { type: string }): SessionEvent {
  return {
    ts: '2026-07-06T00:00:00.000Z',
    session_id: 's1',
    ...partial,
  } as SessionEvent;
}

function render(events: SessionEvent[], runDir?: string): string {
  return renderReport(events, foldEvents(events), runDir);
}

describe('renderReport — terminal-noise cleaning', () => {
  it('strips ANSI/OSC escape sequences from auto-captured verify evidence', () => {
    const noisy = `${ESC}[7mPERSONAL_TO="a@example.com"${ESC}[27m${ESC}[K\nMAIL_BODY_ROWS=2`;
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Send mail' }),
      ev({
        type: 'evidence_captured',
        step: 0,
        evidence_type: 'command_output',
        content: noisy,
        description: 'Auto-captured on passing verify',
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(!md.includes(ESC), 'no raw escape bytes remain');
    assert.ok(!md.includes('[27m'), 'no SGR toggles remain');
    assert.ok(
      md.includes('PERSONAL_TO="a@example.com"'),
      'readable text preserved',
    );
    assert.ok(md.includes('MAIL_BODY_ROWS=2'));
  });

  it('cleans escape sequences in command output blocks', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Run' }),
      ev({ type: 'command_sent', session: 'execution', command: 'echo hi' }),
      ev({
        type: 'pane_captured',
        session: 'execution',
        output: `${ESC}[32mhi${ESC}[0m`,
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(md.includes('hi'));
    assert.ok(!md.includes(ESC), 'no escape codes in output block');
  });
});

describe('renderReport — steps-completed count', () => {
  it('aborted run counts only completed steps against the true total', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 5 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'step_start', step: 2, name: 'C (aborted)' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('Steps completed: 2/5'), `expected 2/5, got:\n${md}`);
  });

  it('falls back to reached-step count when total_steps is absent', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(md.includes('Steps completed: 2/2'), `expected 2/2, got:\n${md}`);
  });

  it('flags the stop point of an aborted run (summary line + step marker)', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 5 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      // Step 3 was reached (step_start) but never completed — the abort point.
      ev({ type: 'step_start', step: 2, name: 'C in progress' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    // Count stays honest…
    assert.ok(md.includes('Steps completed: 2/5'), `expected 2/5, got:\n${md}`);
    // …and the report says WHERE it stopped, both in the summary…
    assert.ok(
      md.includes('- Aborted at Step 3: C in progress'),
      `expected an "Aborted at Step 3" summary line, got:\n${md}`,
    );
    // …and on the in-progress step's heading.
    assert.ok(
      md.includes('## Step 3: C in progress 🛑 (aborted here — in progress)'),
      `expected the in-progress step heading to be flagged, got:\n${md}`,
    );
    // The status header is no longer a bare "unknown" (❓) icon.
    assert.ok(
      md.includes('Status: 🛑 cancelled'),
      `expected a cancelled status icon, got:\n${md}`,
    );
    // Genuinely completed steps are NOT flagged as the abort point.
    assert.ok(
      !md.includes('## Step 1: A 🛑'),
      'completed steps must not carry the abort marker',
    );
  });

  it('numbers steps as the manual does; old logs fall back to the position', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 3 }),
      ev({ type: 'step_start', step: 0, label: '1', name: 'Deploy' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, label: '1.1', name: 'Upload' }),
      ev({ type: 'rollback_start', step: 1, triggered_by: 'operator' }),
      ev({ type: 'rollback_complete', step: 1, status: 'completed' }),
      ev({ type: 'step_start', step: 2, name: 'Old log step' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('## Step 1.1: Upload'), md);
    assert.ok(!md.includes('## Step 2: Upload'), md);
    assert.ok(md.includes('### Rollback for Step 1.1'), md);
    assert.ok(md.includes('## Step 3: Old log step'), md);
    assert.ok(md.includes('- Aborted at Step 3: Old log step'), md);
  });

  it('does not flag any stop point for a cleanly completed run', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(!md.includes('Aborted at step'), 'no abort line on clean run');
    assert.ok(!md.includes('🛑'), 'no abort marker on clean run');
  });

  it('does not count a failed step as completed', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 3 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_failed', step: 1, reason: 'boom' }),
      ev({ type: 'session_end', status: 'aborted' }),
    ]);
    assert.ok(md.includes('Steps completed: 1/3'), `expected 1/3, got:\n${md}`);
  });

  it('shows completed status when all steps finish before a cancelled session_end', () => {
    // Scenario: user pressed Ctrl+C AFTER the last step completed but before
    // the session-end confirmation. All work is done, so the report should
    // not confusingly show "🛑 cancelled" alongside "Steps completed: 3/3".
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 3 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'step_start', step: 2, name: 'C' }),
      ev({ type: 'step_complete', step: 2 }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('Steps completed: 3/3'), `expected 3/3, got:\n${md}`);
    assert.ok(
      md.includes('Status: ✅ completed'),
      `expected completed status icon, got:\n${md}`,
    );
    assert.ok(
      !md.includes('Aborted at step'),
      'no abort line when all steps finished',
    );
    assert.ok(
      !md.includes('🛑'),
      'no abort icon when all steps finished before cancel',
    );
  });

  it('still shows cancelled status when only some steps completed before cancel', () => {
    // Only 2 of 5 steps done — genuinely cancelled mid-run.
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 5 }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'step_start', step: 2, name: 'C in progress' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('Steps completed: 2/5'), `expected 2/5, got:\n${md}`);
    assert.ok(
      md.includes('Status: 🛑 cancelled'),
      `expected cancelled status, got:\n${md}`,
    );
  });

  it('stays cancelled when total_steps is absent even if stepsCompleted === steps.length', () => {
    // Regression: without session_start.total_steps, the code fell back to
    // steps.length as totalSteps. If every recorded step completed, then
    // stepsCompleted === steps.length === totalSteps, which falsely triggered the
    // "all done, promote to completed" path — even for a 40-step operation whose
    // log only recorded 3 completed steps before cancellation.
    const md = render([
      // No total_steps declared — partial log with 3 completed steps.
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'A' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'B' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'step_start', step: 2, name: 'C' }),
      ev({ type: 'step_complete', step: 2 }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('Steps completed: 3/3'), `expected 3/3, got:\n${md}`);
    assert.ok(
      md.includes('Status: 🛑 cancelled'),
      `must stay cancelled when no declared total — got:\n${md}`,
    );
    assert.ok(
      !md.includes('Status: ✅ completed'),
      `must not be falsely promoted to completed — got:\n${md}`,
    );
  });
});

describe('renderReport — operator-local path redaction', () => {
  it('strips run-dir and op-dir prefixes and collapses home to ~', () => {
    const home = homedir();
    const runDir = '/tmp/operation/runs/JOB-1';
    const md = render(
      [
        ev({ type: 'session_start', op: '/tmp/operation/repo/op.yaml' }),
        ev({ type: 'step_start', step: 0, name: 'Render' }),
        ev({
          type: 'command_displayed',
          session: 'execution',
          command: 'cat /tmp/operation/repo/config/x.j2',
        }),
        ev({
          type: 'pane_captured',
          session: 'execution',
          output: `wrote ${runDir}/email.html`,
        }),
        ev({
          type: 'evidence_captured',
          step: 0,
          evidence_type: 'command_output',
          content: `HOME_FILE=${home}/notes.txt`,
        }),
        ev({ type: 'step_complete', step: 0 }),
        ev({ type: 'session_end', status: 'completed' }),
      ],
      runDir,
    );
    assert.ok(!md.includes(runDir), 'run dir prefix removed');
    assert.ok(md.includes('wrote email.html'), 'output relativized');
    assert.ok(
      md.includes('cat config/x.j2'),
      'op-dir prefix stripped from command',
    );
    assert.ok(!md.includes(`${home}/notes.txt`), 'home path not leaked raw');
    assert.ok(md.includes('~/notes.txt'), 'home collapsed to ~');
  });
});

describe('renderReport — plain UTF-8 (no control bytes)', () => {
  it('drops NUL / SI / charset escapes from verify output, notes and commands', () => {
    const noisy = `ok\u0000 ${ESC}(B\u000fdone`;
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Noisy\u0000' }),
      ev({
        type: 'command_displayed',
        session: 'default',
        command: 'printf x\u0007',
      }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: false,
        actual: noisy,
        expected: 'nothing-here',
        assertion_type: 'contains',
      }),
      ev({
        type: 'user_input',
        action: 'note',
        step: 0,
        notes: `see ${ESC}[31mred\u0000`,
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    const control = [...md].filter((ch) => {
      const c = ch.charCodeAt(0);
      return (c < 0x20 && ch !== '\n' && ch !== '\t') || c === 0x7f;
    });
    assert.deepStrictEqual(control, [], 'report holds no control bytes');
    assert.ok(md.includes('ok done'), 'readable text preserved');
  });
});

describe('renderReport — verification final state + overrides', () => {
  const attempt = (pass: boolean, extra: Record<string, unknown> = {}) =>
    ev({
      type: 'assert_result',
      step: 0,
      pass,
      actual: pass ? 'a\nb' : '3',
      expected: pass ? '(all checks passed)' : '2',
      assertion_type: pass ? 'all' : 'line_count',
      output: 'a\nb',
      checks: [
        { pass, type: 'line_count', expected: '2', actual: pass ? '2' : '3' },
        { pass: true, type: 'contains', expected: 'a' },
      ],
      ...extra,
    });

  it('renders ⚠️ OVERRIDDEN with who/when/reason instead of one ❌ per attempt', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 1 }),
      ev({ type: 'step_start', step: 0, name: 'Two lines' }),
      attempt(false),
      attempt(false),
      ev({
        ts: '2026-07-06T00:05:00.000Z',
        type: 'user_input',
        action: 'override',
        step: 0,
        actor: 'alice',
        reason: 'prompt line counted',
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(
      md.includes(
        '**Verification**: ⚠️ OVERRIDDEN (2 attempts, 2 failed — last shown)',
      ),
      md,
    );
    assert.ok(
      md.includes(
        '- ⚠️ Overridden by alice at Mon, 06 Jul 2026 00:05:00 UTC — reason: prompt line counted',
      ),
      md,
    );
    assert.ok(!md.includes('❌ FAIL'), 'no bare FAIL for an overridden step');
    assert.strictEqual(
      md.split('❌ (line_count)').length - 1,
      1,
      'only the last attempt is listed',
    );
    assert.ok(md.includes('## Step 1: Two lines ⚠️ (verification overridden)'));
    assert.ok(md.includes('- Verification overridden: Step 1'));
  });

  it('shows the final PASS after earlier failed attempts', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Settles' }),
      attempt(false),
      attempt(true),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(
      md.includes(
        '**Verification**: ✅ PASS (2 attempts, 1 failed — last shown)',
      ),
      md,
    );
    assert.ok(
      !md.includes('❌'),
      'the earlier failure is summarized, not listed',
    );
    assert.ok(md.includes('- output:'), 'checked output rendered once');
  });
});

describe('renderReport — rollback events are honest', () => {
  const base = [
    ev({ type: 'session_start', op: 'op.yaml' }),
    ev({ type: 'step_start', step: 1, name: 'Deploy' }),
  ];

  it('lists what the operator confirmed and a partial status', () => {
    const md = render([
      ...base,
      ev({
        type: 'rollback_start',
        step: 1,
        triggered_by: 'alice',
        context: 'global',
      }),
      ev({
        type: 'command_displayed',
        session: 'tmux pane w:0.0',
        command: 'echo GLOBAL_RB dev',
        context: 'global',
      }),
      ev({ type: 'user_input', action: 'send_to_pane', context: 'global' }),
      ev({
        type: 'rollback_step',
        step: 1,
        context: 'global',
        index: 0,
        outcome: 'executed',
      }),
      ev({
        type: 'command_displayed',
        session: 'tmux pane w:0.0',
        command: 'echo ROLLBACK dev',
        context: 'global',
        name: '↩ Rollback for "Build"',
      }),
      ev({
        type: 'rollback_step',
        step: 1,
        context: 'global',
        index: 1,
        outcome: 'skipped',
      }),
      ev({
        type: 'rollback_complete',
        step: 1,
        status: 'partial',
        context: 'global',
        executed: 1,
        skipped: 1,
        total: 2,
      }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(md.includes('### Global rollback (triggered at Step 2)'), md);
    assert.ok(
      md.includes(
        '- ✅ run by operator: `echo GLOBAL_RB dev` (pasted into pane)',
      ),
      md,
    );
    assert.ok(
      md.includes('- ⏭ skipped: ↩ Rollback for "Build" — `echo ROLLBACK dev`'),
      md,
    );
    assert.ok(
      md.includes(
        '**Status**: ⚠️ partial — 1/2 step(s) confirmed run, 1 skipped',
      ),
      md,
    );
    assert.ok(!md.includes('Command sent'), 'rollback is not a step command');
  });

  it('marks an unconfirmed rollback as NOT executed', () => {
    const md = render([
      ...base,
      ev({
        type: 'rollback_start',
        step: 1,
        triggered_by: 'alice',
        context: 'rollback',
      }),
      ev({
        type: 'command_displayed',
        session: 'default',
        command: 'echo undo',
        context: 'rollback',
      }),
      ev({
        type: 'rollback_complete',
        step: 1,
        status: 'not_executed',
        context: 'rollback',
        executed: 0,
        skipped: 0,
        total: 1,
      }),
    ]);
    assert.ok(md.includes('- ⚠️ not run: `echo undo`'), md);
    assert.ok(
      md.includes('**Status**: ❌ NOT executed — 0/1 step(s) confirmed run'),
      md,
    );
    assert.ok(!md.includes('success'), md);
  });
});

describe('renderReport — [y] Enter sent from samaritan', () => {
  it('says samaritan pressed Enter, for a step and a rollback entry', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'command_displayed', session: 'w', command: 'echo deploy' }),
      ev({ type: 'user_input', action: 'enter_sent', command: 'echo deploy' }),
      ev({ type: 'rollback_start', step: 0, context: 'rollback' }),
      ev({
        type: 'command_displayed',
        session: 'w',
        command: 'echo undo',
        context: 'rollback',
      }),
      ev({ type: 'user_input', action: 'send_to_pane', context: 'rollback' }),
      ev({ type: 'user_input', action: 'enter_sent', context: 'rollback' }),
      ev({
        type: 'rollback_step',
        step: 0,
        context: 'rollback',
        index: 0,
        outcome: 'executed',
      }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.ok(
      md.includes(
        '**Command (run by operator)**: `echo deploy` — ⏎ Enter sent from samaritan `[y]`',
      ),
      md,
    );
    assert.ok(
      md.includes(
        '`echo undo` (pasted into pane, Enter sent from samaritan `[y]`)',
      ),
      md,
    );
  });
});

describe('renderReport — run identity', () => {
  it('names the operation, environment and group of the run', () => {
    const md = render([
      ev({
        type: 'session_start',
        op: 'op.yaml',
        operation: 'Service Deployment (web-server)',
        environment: 'staging',
        group: 'web-server',
      }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(md.includes('- Operation: Service Deployment (web-server)'));
    assert.ok(md.includes('- Environment: staging'));
    assert.ok(md.includes('- Group: web-server'));
  });

  it('omits the group line for an operation without groups', () => {
    const md = render([
      ev({
        type: 'session_start',
        op: 'op.yaml',
        operation: 'Service Deployment',
        environment: 'staging',
      }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(md.includes('- Environment: staging'));
    assert.ok(!md.includes('- Group:'));
  });

  it('renders a log written before the identity fields existed', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(!md.includes('- Operation:'));
    assert.ok(!md.includes('- Environment:'));
  });
});

describe('renderReport — lines_match checks', () => {
  it('shows the template, and the pattern it compiled to only on a failure', () => {
    const template = 'restore id: <word>-restore-<timestamp>';
    const pattern =
      '^(?:restore\\s+id:\\s+(?:[A-Za-z0-9][A-Za-z0-9_-]*)-restore-(?:[0-9]{12,14}))$';
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, name: 'Restore' }),
      ev({
        type: 'assert_result',
        step: 0,
        pass: false,
        output: 'restore id: web-cache-restore',
        checks: [
          { pass: false, type: 'lines_match', expected: template, pattern },
        ],
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'Status' }),
      ev({
        type: 'assert_result',
        step: 1,
        pass: true,
        output: 'status: ready',
        checks: [
          {
            pass: true,
            type: 'lines_match',
            expected: 'status: <word>',
            pattern: '^(?:status:\\s+(?:[A-Za-z0-9][A-Za-z0-9_-]*))$',
          },
        ],
      }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(
      md.includes(`- ❌ (lines_match) — expected: \`${template}\``),
      md,
    );
    assert.ok(md.includes(`  pattern: \`${pattern}\``), md);
    assert.ok(md.includes('- ✅ (lines_match) — expected: `status: <word>`'));
    assert.ok(!md.includes('pattern: `^(?:status'), 'no pattern on a pass');
  });
});

describe('renderReport — status of a resumed run', () => {
  // Each segment (the run, then every `resume`) ends with its own
  // `session_end`. The report used the FIRST one, so a run aborted, resumed
  // and finished read "cancelled" whenever a step was skipped (the
  // all-completed promotion hid it otherwise). Seen in a real tmux walk.
  it('takes the status from the last segment', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, name: 'Deploy web-server' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'Announce' }),
      ev({ type: 'session_end', status: 'cancelled' }),
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 1, name: 'Announce' }),
      ev({ type: 'step_skip', step: 1, name: 'Announce' }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);
    assert.match(md, /Status: ✅ completed/);
    assert.ok(!md.includes('Aborted at'), md);
  });

  it('a run aborted again after a resume still reads cancelled', () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, name: 'Deploy web-server' }),
      ev({ type: 'session_end', status: 'cancelled' }),
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, name: 'Deploy web-server' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.match(md, /Status: 🛑 cancelled/);
    assert.match(md, /Aborted at Step 1: Deploy web-server/);
  });
});

describe('renderReport — approvals that stop the run', () => {
  const rejected = [
    ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
    ev({ type: 'step_start', step: 0, label: '1', name: 'Change window' }),
    ev({ type: 'user_input', action: 'rejected', step: 0, actor: 'alice' }),
    ev({ type: 'run_stopped', reason: 'approval_rejected', step: 0 }),
    ev({ type: 'session_end', status: 'cancelled' }),
  ];

  it('says where the run stopped and why', () => {
    const md = render(rejected);
    assert.match(
      md,
      /^- Stopped at Step 1: Change window — approval rejected$/m,
    );
    assert.match(md, /\| 1 \| Change window \| ⛔ rejected — run stopped \|/);
    assert.doesNotMatch(md, /Aborted at/);
  });

  it('a later segment aborted with q reads aborted, not rejected', () => {
    const md = render([
      ...rejected,
      ev({ type: 'session_start', op: 'op.yaml', total_steps: 2 }),
      ev({ type: 'step_start', step: 0, label: '1', name: 'Change window' }),
      ev({ type: 'user_input', action: 'approved', step: 0, actor: 'alice' }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, label: '2', name: 'Deploy' }),
      ev({ type: 'session_end', status: 'cancelled' }),
    ]);
    assert.match(md, /^- Aborted at Step 2: Deploy$/m);
    assert.doesNotMatch(md, /approval rejected/);
  });

  it("a rollback entry's multi-line evidence stays inside its fence", () => {
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, label: '1', name: 'Deploy' }),
      ev({ type: 'rollback_start', step: 0, context: 'rollback' }),
      ev({
        type: 'step_start',
        step: 0,
        index: 0,
        context: 'rollback',
        label: '1',
        name: 'Collect',
        command: 'bash collect.sh',
      }),
      ev({
        type: 'evidence_captured',
        step: 0,
        index: 0,
        context: 'rollback',
        evidence_type: 'command_output',
        content: 'line one\nline two',
      }),
      ev({ type: 'step_complete', step: 0, index: 0, context: 'rollback' }),
      ev({
        type: 'rollback_complete',
        step: 0,
        context: 'rollback',
        status: 'completed',
      }),
    ]);
    assert.match(
      md,
      /- ✅ run by operator: 1 Collect — `bash collect\.sh`\n\n {2}\*\*Evidence\*\*: command_output\n\n {2}```bash\n {2}line one\n {2}line two\n {2}```/,
    );
  });
});

describe('renderReport — commands and output that hold backticks or lines', () => {
  const run = (command: string, output = 'ok') =>
    render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Run' }),
      ev({ type: 'command_displayed', session: 'web', command }),
      ev({
        type: 'assert_result',
        pass: true,
        output,
        checks: [{ pass: true, expected: 'ok', type: 'contains' }],
      }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'session_end', status: 'completed' }),
    ]);

  it('renders a multi-line command as a code block', () => {
    assert.ok(
      run('echo a \\\n  && echo b\n').includes(
        '**Command (run by operator)**:\n\n```bash\necho a \\\n  && echo b\n```\n',
      ),
    );
  });

  it('keeps a one-line command inline, whatever backticks it holds', () => {
    assert.ok(run('ls').includes('**Command (run by operator)**: `ls`'));
    assert.ok(run('echo `date` x').includes('``echo `date` x``'));
  });

  it('a ``` in the output does not end the block', () => {
    const md = run('ls', '```\nhealth ok\n```');
    assert.ok(md.includes('  ````\n  ```\n  health ok\n  ```\n  ````'), md);
  });

  it('nests a multi-line rollback command under its entry', () => {
    const tag = { step: 0, context: 'rollback', index: 0 };
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'rollback_start', triggered_by: 'alice', ...tag }),
      ev({
        type: 'step_start',
        label: '1',
        name: 'Undo',
        command: 'echo a\necho b',
        ...tag,
      }),
      ev({ type: 'step_complete', ...tag }),
    ]);
    assert.ok(
      md.includes(
        ': 1 Undo — command:\n\n  ```bash\n  echo a\n  echo b\n  ```',
      ),
      md,
    );
  });
});

describe('renderReport — summary', () => {
  const at = (time: string, partial: Parameters<typeof ev>[0]) =>
    ev({ ts: `2026-01-0${time}.000Z`, ...partial });

  it('a resumed run says how long it was open, not only start to end', () => {
    const md = render([
      at('1T18:00:00', { type: 'session_start', op: 'op.yaml' }),
      at('1T18:10:00', { type: 'session_end', status: 'cancelled' }),
      // Written by `resume` right before its own start: not run time.
      at('2T08:59:00', { type: 'runbook_reconciled', map: [], steps: [] }),
      at('2T09:00:00', { type: 'session_start', op: 'op.yaml' }),
      at('2T09:05:00', { type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(
      md.includes(
        '- Duration: 15m 0s active (15h 5m 0s from start to end, resumed once)',
      ),
      md,
    );
  });

  it('a run in one go keeps the plain duration', () => {
    const md = render([
      at('1T18:00:00', { type: 'session_start', op: 'op.yaml' }),
      at('1T18:10:00', { type: 'session_end', status: 'completed' }),
    ]);
    assert.ok(md.includes('- Duration: 10m 0s\n'), md);
    assert.ok(!md.includes('Needs a look'), md);
  });

  it('names the steps marked done against their own check', () => {
    const failed = { pass: false, expected: 'ok', type: 'contains' };
    const md = render([
      ev({ type: 'session_start', op: 'op.yaml' }),
      ev({ type: 'step_start', step: 0, name: 'Deploy' }),
      ev({ type: 'assert_result', pass: false, checks: [failed] }),
      ev({ type: 'step_complete', step: 0 }),
      ev({ type: 'step_start', step: 1, name: 'Check' }),
      ev({ type: 'user_input', action: 'done_without_run' }),
      ev({ type: 'step_complete', step: 1 }),
      ev({ type: 'step_start', step: 2, name: 'Accepted' }),
      ev({ type: 'assert_result', pass: false, checks: [failed] }),
      ev({ type: 'user_input', action: 'override', actor: 'alice' }),
      ev({ type: 'step_complete', step: 2 }),
    ]);
    assert.ok(
      md.includes(
        '- ⚠️ Needs a look: Step 1 (done with a failed verify); Step 2 (done without running its command)\n',
      ),
      md,
    );
    assert.ok(md.includes('- Verification overridden: Step 3'), md);
  });
});
