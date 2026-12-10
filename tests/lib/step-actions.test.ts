import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  afterStepRollbackLine,
  evidenceGateMessage,
  runCommandHeader,
  type StepActionContext,
  sidecarFlowLegend,
  stepActionHints,
  unavailableKeyMessage,
  yesNoPrompt,
} from '../../src/lib/step-actions';

const ctx = (over: Partial<StepActionContext> = {}): StepActionContext => ({
  sidecar: true,
  armed: false,
  hasCommand: true,
  hasExpect: true,
  paneAttached: true,
  hasEvidence: false,
  canGoBack: true,
  canJump: true,
  hasGlobalRollback: true,
  ...over,
});
const keys = (hints: Array<{ key: string }>): string[] =>
  hints.map((h) => h.key);

describe('stepActionHints — compact bar + ? more', () => {
  it('sidecar with a pane: at most five buttons, the next action first', () => {
    const { primary, more } = stepActionHints(ctx());
    assert.deepStrictEqual(keys(primary), ['p', '↵', 'v', 's', '?']);
    assert.deepStrictEqual(keys(more), [
      'c',
      'n',
      'e',
      't',
      'b',
      'j',
      'r',
      'g',
      'q',
    ]);
  });

  it('never shows more than five buttons besides ?', () => {
    for (const over of [
      {},
      { canRun: true },
      { armed: true },
      { canRun: true, ran: true, evidenceMissing: true },
      { paneAttached: false, evidenceMissing: true },
    ])
      assert.ok(
        stepActionHints(ctx(over)).primary.length <= 6,
        JSON.stringify(over),
      );
  });

  it('names q the same way on every bar: stop (resumable)', () => {
    const { more } = stepActionHints(ctx());
    assert.deepStrictEqual(more.at(-1), {
      key: 'q',
      label: 'stop (resumable)',
    });
  });

  it('puts [y] first once a paste is armed', () => {
    assert.deepStrictEqual(
      keys(stepActionHints(ctx({ armed: true })).primary).slice(0, 2),
      ['y', '↵'],
    );
  });

  it('shows [t] attach in the bar while no pane is attached', () => {
    const { primary, more } = stepActionHints(ctx({ paneAttached: false }));
    assert.ok(keys(primary).includes('t'));
    assert.ok(!keys(more).includes('t'));
  });

  it('manual mode (no sidecar): no p/t/y anywhere', () => {
    const { primary, more } = stepActionHints(
      ctx({ sidecar: false, armed: true, paneAttached: false }),
    );
    assert.deepStrictEqual(keys(primary), ['↵', 'v', 's', '?']);
    assert.ok(!keys(more).includes('t'));
  });

  it('every key the bar used to show is still reachable (bar or ?)', () => {
    const { primary, more } = stepActionHints(ctx({ hasEvidence: true }));
    const all = new Set([...keys(primary), ...keys(more)]);
    for (const k of ['↵', 'c', 'n', 'e', 'x', 'v', 't', 'p', 'b', 'j', 's'])
      assert.ok(all.has(k), `missing ${k}`);
    for (const k of ['r', 'g', 'q']) assert.ok(all.has(k), `missing ${k}`);
  });

  it('hides context-less keys (no command, first/last step, no evidence)', () => {
    const { primary, more } = stepActionHints(
      ctx({
        hasCommand: false,
        hasExpect: false,
        canGoBack: false,
        canJump: false,
        hasGlobalRollback: false,
      }),
    );
    const all = [...keys(primary), ...keys(more)];
    for (const k of ['p', 'c', 'v', 'b', 'j', 'g', 'x'])
      assert.ok(!all.includes(k), `${k} should be hidden`);
  });
});

describe('stepActionHints — required evidence', () => {
  it('leads with [e] while required evidence is missing (↵ would refuse)', () => {
    const { primary, more } = stepActionHints(ctx({ evidenceMissing: true }));
    assert.deepStrictEqual(keys(primary), ['p', 'e', '↵', 'v', 's', '?']);
    assert.ok(!keys(more).includes('e'), '[e] is listed once');
  });

  it('keeps [e] under ? once evidence exists or is not required', () => {
    for (const over of [{ evidenceMissing: false }, {}]) {
      const { primary, more } = stepActionHints(ctx(over));
      assert.ok(!keys(primary).includes('e'));
      assert.ok(keys(more).includes('e'));
    }
  });
});

describe('stepActionHints — once the command ran', () => {
  it('leads with ↵ done; ! becomes "run again" and [p] moves under ?', () => {
    const { primary, more } = stepActionHints(ctx({ canRun: true, ran: true }));
    assert.deepStrictEqual(keys(primary), ['↵', 'v', '!', 's', '?']);
    assert.strictEqual(primary[2].label, 'run again');
    assert.ok(keys(more).includes('p'));
  });

  it('an armed paste still leads, ran or not', () => {
    const { primary } = stepActionHints(
      ctx({ canRun: true, ran: true, armed: true }),
    );
    assert.deepStrictEqual(keys(primary).slice(0, 2), ['y', '↵']);
  });

  it('without [!] on the pane, [p] stays in the bar as "paste again"', () => {
    const { primary } = stepActionHints(ctx({ ran: true }));
    assert.deepStrictEqual(keys(primary), ['↵', 'v', 'p', 's', '?']);
    assert.strictEqual(primary[2].label, 'paste again');
  });
});

describe('yesNoPrompt — one shape for every y/n question', () => {
  it('names what y and N (the Enter default) do', () => {
    assert.strictEqual(
      yesNoPrompt('Mark done anyway?', 'mark done', 'go back'),
      'Mark done anyway? [y = mark done / N = go back]: ',
    );
  });
});

describe('afterStepRollbackLine', () => {
  it('says the step is not done and offers the redo key of the bar', () => {
    assert.strictEqual(
      afterStepRollbackLine('Step 2: Deploy', ctx({ canRun: true })),
      '↩  Still on Step 2: Deploy — not done. ! runs it again · s skips it · q stops the run (resumable).',
    );
    assert.match(
      afterStepRollbackLine('Step 2: Deploy', ctx({ sidecar: false })),
      /↵ marks it done/,
    );
  });
});

describe('evidenceGateMessage', () => {
  it('names the one-keystroke pane capture when a pane is attached', () => {
    const msg = evidenceGateMessage(true);
    assert.match(msg, /\[e\] then ↵ to capture the pane output/);
    assert.ok(!msg.includes('typed text is fine'));
  });

  it('falls back to typed text without a pane', () => {
    assert.match(evidenceGateMessage(false), /typed text is fine/);
  });
});

describe('[!] paste + run', () => {
  it('leads the bar when the pane can take paste + Enter, and gives way to y once armed', () => {
    assert.deepStrictEqual(
      keys(stepActionHints(ctx({ canRun: true })).primary).slice(0, 3),
      ['!', '↵', 'v'],
    );
    assert.deepStrictEqual(
      keys(stepActionHints(ctx({ canRun: true, armed: true })).primary).slice(
        0,
        2,
      ),
      ['y', '↵'],
    );
    assert.ok(!keys(stepActionHints(ctx()).primary).includes('!'));
    assert.ok(keys(stepActionHints(ctx({ canRun: true })).more).includes('p'));
  });

  it('the legend and the header name the one-key flow', () => {
    assert.match(
      sidecarFlowLegend(ctx({ canRun: true })) ?? '',
      /^ℹ️ {2}! runs the command in the pane and verifies it, then ↵ marks the step done\. \? shows every key\.$/,
    );
    assert.strictEqual(
      runCommandHeader({ paneTarget: 'tmux pane ux:0.0', canRun: true }),
      'Command → tmux pane ux:0.0',
    );
  });

  it('says why it does nothing outside sidecar or without a command', () => {
    assert.match(
      unavailableKeyMessage('!', ctx({ sidecar: false })) ?? '',
      /sidecar mode only/,
    );
    assert.match(
      unavailableKeyMessage('!', ctx({ hasCommand: false })) ?? '',
      /no command to run/,
    );
    assert.strictEqual(unavailableKeyMessage('!', ctx()), undefined);
  });
});

describe('sidecarFlowLegend — the p → y → ↵ flow, spelled out', () => {
  it('spells the flow out for a sidecar step with a command and a pane', () => {
    const legend = sidecarFlowLegend(ctx());
    assert.match(
      legend ?? '',
      /p pastes the command into the pane, y runs it and verifies it, then ↵ marks the step done/,
    );
  });

  it('omits "verifies it" for a step without expect', () => {
    assert.ok(
      !sidecarFlowLegend(ctx({ hasExpect: false }))?.includes('verify'),
    );
  });

  it('is undefined when the flow does not apply', () => {
    for (const over of [
      { sidecar: false },
      { hasCommand: false },
      { paneAttached: false },
    ])
      assert.strictEqual(sidecarFlowLegend(ctx(over)), undefined);
  });
});

describe('runCommandHeader', () => {
  it('says where it runs when a pane is attached (the bar names the keys)', () => {
    assert.strictEqual(
      runCommandHeader({ paneTarget: 'tmux pane ux:0.0' }),
      'Command → tmux pane ux:0.0',
    );
    assert.strictEqual(
      runCommandHeader({ paneTarget: 'tmux pane %3', script: true }),
      'Run → tmux pane %3',
    );
  });

  it('says how to attach when no pane is attached', () => {
    assert.strictEqual(
      runCommandHeader({}),
      'Command (in your terminal · [t] attaches a pane)',
    );
    assert.strictEqual(
      runCommandHeader({ script: true }),
      'Run (in your terminal · [t] attaches a pane)',
    );
  });
});

describe('unavailableKeyMessage — a known key never falls through to done', () => {
  it('[v] on a step without expect says there is nothing to verify', () => {
    const msg = unavailableKeyMessage('v', ctx({ hasExpect: false }));
    assert.match(msg ?? '', /no expect/);
    assert.match(msg ?? '', /\[e\] captures evidence/);
    assert.match(msg ?? '', /not marked done/);
  });

  it('covers keys whose action does not apply here', () => {
    assert.match(
      unavailableKeyMessage('p', ctx({ sidecar: false })) ?? '',
      /sidecar/,
    );
    assert.match(
      unavailableKeyMessage('p', ctx({ hasCommand: false })) ?? '',
      /no command/,
    );
    assert.match(
      unavailableKeyMessage('c', ctx({ hasCommand: false })) ?? '',
      /no command/,
    );
    assert.match(
      unavailableKeyMessage('x', ctx({ hasEvidence: false })) ?? '',
      /no evidence/,
    );
    assert.match(
      unavailableKeyMessage('b', ctx({ canGoBack: false })) ?? '',
      /first step/,
    );
    assert.match(
      unavailableKeyMessage('j', ctx({ canJump: false })) ?? '',
      /last step/,
    );
    assert.match(
      unavailableKeyMessage('g', ctx({ hasGlobalRollback: false })) ?? '',
      /no operation-level rollback/,
    );
  });

  it('returns undefined for done/skip/rollback and free text', () => {
    for (const k of ['', 's', 'r', 'all good']) {
      assert.strictEqual(unavailableKeyMessage(k, ctx()), undefined);
    }
  });
});

describe('stepActionHints — a rollback entry (walked as a step)', () => {
  it('shows the same bar as a step; q (under ?) aborts the rollback', () => {
    const step = stepActionHints(ctx());
    const entry = stepActionHints(ctx({ inRollback: true }));
    assert.deepStrictEqual(entry.primary, step.primary, 'same buttons');
    assert.deepStrictEqual(keys(entry.primary), ['p', '↵', 'v', 's', '?']);
    assert.ok(!keys(entry.more).includes('g'));
    assert.ok(!keys(entry.more).includes('r'));
    assert.strictEqual(
      entry.more.find((h) => h.key === 'q')?.label,
      'abort rollback',
    );
    // Only r / g differ: a rollback has no rollback of its own.
    assert.deepStrictEqual(
      keys(step.more).filter((k) => k !== 'r' && k !== 'g'),
      keys(entry.more),
    );
  });

  it('a sidecar entry leads with the same next key as a step', () => {
    for (const extra of [
      { canRun: true },
      { canRun: true, armed: true },
      { canRun: true, ran: true },
      { paneAttached: false },
    ]) {
      const base = ctx({ sidecar: true, paneAttached: true, ...extra });
      assert.deepStrictEqual(
        stepActionHints({ ...base, inRollback: true }).primary,
        stepActionHints(base).primary,
        JSON.stringify(extra),
      );
    }
  });

  it('r and g say why they do nothing, and that the entry is not done', () => {
    const r = unavailableKeyMessage('r', ctx({ inRollback: true }));
    assert.match(r ?? '', /a rollback has no rollback of its own/);
    assert.match(r ?? '', /The entry is not marked done/);
    assert.ok(unavailableKeyMessage('g', ctx({ inRollback: true })));
    // A forward step: r is an action, not unavailable.
    assert.strictEqual(unavailableKeyMessage('r', ctx()), undefined);
  });
});
