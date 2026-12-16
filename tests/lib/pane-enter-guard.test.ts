import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  type ArmedEnter,
  armEnter,
  checkEnterSafe,
  commandFinished,
  type PaneState,
  paneLooksBusy,
} from '../../src/lib/pane-enter-guard';

const pane = (over: Partial<PaneState> = {}): PaneState => ({
  paneId: '%3',
  dead: false,
  inMode: false,
  synchronized: false,
  inputOff: false,
  currentCommand: 'bash',
  cursorX: 24,
  cursorY: 5,
  historySize: 10,
  cursorLine: '$ kubectl rollout status',
  ...over,
});

const armed = (): ArmedEnter => {
  const a = armEnter('kubectl rollout status', pane(), 100);
  assert.ok(!('reason' in a), 'fixture must arm');
  return a;
};

describe('armEnter', () => {
  it('arms when the paste sits at the cursor line', () => {
    const a = armEnter('kubectl rollout status\n', pane(), 100);
    assert.ok(!('reason' in a));
    assert.strictEqual(a.offset, 100);
  });

  it('arms on the LAST line of a multi-line block (PS2 prefix ok)', () => {
    const a = armEnter(
      'echo a \\\n  --flag b',
      pane({ cursorLine: '> --flag b' }),
      1,
    );
    assert.ok(!('reason' in a));
  });

  it('arms when a long line wrapped and the cursor row is its tail', () => {
    const a = armEnter(
      'echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-tail',
      pane({ cursorLine: 'aaaa-tail' }),
      1,
    );
    assert.ok(!('reason' in a));
  });

  it('refuses when the command is not at the cursor (already ran)', () => {
    const a = armEnter('kubectl rollout status', pane({ cursorLine: '$ ' }), 1);
    assert.ok('reason' in a);
    assert.match(a.reason, /not at the cursor/);
  });

  it('refuses without a pane state', () => {
    assert.ok('reason' in armEnter('ls', undefined, 0));
  });
});

describe('checkEnterSafe', () => {
  it('allows Enter when nothing changed', () => {
    assert.strictEqual(checkEnterSafe(armed(), pane(), 100), undefined);
  });

  const refusals: Array<[string, PaneState | undefined, number, RegExp]> = [
    ['pane gone', undefined, 100, /gone/],
    ['different pane', pane({ paneId: '%9' }), 100, /different pane/],
    ['dead pane', pane({ dead: true }), 100, /dead/],
    ['copy mode', pane({ inMode: true }), 100, /copy\/view mode/],
    ['synchronized', pane({ synchronized: true }), 100, /synchronize-panes/],
    ['input off', pane({ inputOff: true }), 100, /input disabled/],
    ['other program', pane({ currentCommand: 'vim' }), 100, /now runs vim/],
    ['new output', pane(), 101, /printed output/],
    ['cursor moved', pane({ cursorX: 20 }), 100, /prompt changed/],
    [
      'line edited',
      pane({ cursorLine: '$ kubectl rollout statuz' }),
      100,
      /prompt changed/,
    ],
    ['scrolled', pane({ historySize: 11 }), 100, /prompt changed/],
  ];
  for (const [name, now, offset, reason] of refusals) {
    it(`refuses: ${name}`, () => {
      assert.match(checkEnterSafe(armed(), now, offset) ?? '', reason);
    });
  }
});

describe('commandFinished — after [y], when to auto-verify', () => {
  const watch = {
    promptRow: 'work:~$',
    shell: 'bash',
    offsetAtEnter: 100,
  };
  const at = (cursorLine: string, over: Partial<PaneState> = {}) =>
    pane({ cursorLine, ...over });

  it('is running until the pane printed anything after Enter', () => {
    assert.strictEqual(
      commandFinished(watch, at('work:~$'), 100, 5000),
      'running',
    );
  });

  it('is running while output is still arriving (not quiet yet)', () => {
    assert.strictEqual(
      commandFinished(watch, at('work:~$'), 150, 100),
      'running',
    );
  });

  it('is done once quiet AND the cursor is back on a bare prompt', () => {
    assert.strictEqual(
      commandFinished(watch, at('work:~$ '), 150, 400),
      'prompt',
    );
  });

  it('matches a prompt whose clock / exit code changed (digits normalized)', () => {
    const w = { ...watch, promptRow: '[10:22:01] 0 work:~$' };
    assert.strictEqual(
      commandFinished(w, at('[10:22:09] 1 work:~$'), 150, 400),
      'prompt',
    );
  });

  it('keeps waiting on a silent long-running program (kubectl in foreground)', () => {
    assert.strictEqual(
      commandFinished(
        watch,
        at('Waiting for rollout...', { currentCommand: 'kubectl' }),
        150,
        60_000,
      ),
      'running',
    );
  });

  it('a prompt that a cd changed is still the prompt (no 3s fallback)', () => {
    const w = { ...watch, promptRow: '[staging|alice@web-01:repo-a]$ ' };
    const now = at('[staging|alice@web-01:repo-b]$', { cursorX: 31 });
    assert.strictEqual(commandFinished(w, now, 150, 400), 'prompt');
  });

  it('falls back to 3s of quiet when the prompt is not recognised', () => {
    const now = at('remote session closed.', { cursorX: 22 });
    assert.strictEqual(commandFinished(watch, now, 150, 2000), 'running');
    assert.strictEqual(commandFinished(watch, now, 150, 3000), 'quiet');
  });

  it('reports gone when the pane disappeared', () => {
    assert.strictEqual(commandFinished(watch, undefined, 150, 0), 'gone');
  });
});

describe('paneLooksBusy — a failed verify while the command still runs', () => {
  const ref = { promptRow: 'user@host:~$ ', shell: 'bash' };

  it('busy: mid-loop over a hop — same program in front, cursor off the prompt', () => {
    // A polling loop over ssh sleeps silently: the quiet fallback fired,
    // but the cursor sits on an empty line under the last status line.
    assert.strictEqual(
      paneLooksBusy(
        { promptRow: 'remote$ ', shell: 'ssh' },
        pane({ currentCommand: 'ssh', cursorLine: '' }),
      ),
      true,
    );
  });

  it('busy: another program in front of the shell', () => {
    assert.strictEqual(
      paneLooksBusy(ref, pane({ currentCommand: 'sleep', cursorLine: '' })),
      true,
    );
  });

  it('not busy: back at the same prompt (digits may differ, e.g. a clock)', () => {
    assert.strictEqual(
      paneLooksBusy(
        { promptRow: '[12:00:01] $ ', shell: 'bash' },
        pane({ cursorLine: '[12:00:39] $ ' }),
      ),
      false,
    );
  });

  // A prompt that shows the directory is a different row after every `cd`:
  // the literal comparison asked "Paste anyway?" before every paste of a run
  // on an idle pane.
  it('not busy: back at a prompt whose directory changed (cd)', () => {
    const dirRef = {
      promptRow: '[staging|alice@web-01:repo-a]$ ',
      shell: 'ssh',
    };
    const back = (cursorLine: string) =>
      pane({
        currentCommand: 'ssh',
        cursorLine,
        cursorX: cursorLine.length + 1,
      });
    assert.strictEqual(
      paneLooksBusy(dirRef, back('[staging|alice@web-01:repo-b]$')),
      false,
    );
    // From the home directory (`~` is part of the directory, not the end).
    assert.strictEqual(
      paneLooksBusy(
        { promptRow: '[staging|alice@web-01:~]$ ', shell: 'ssh' },
        back('[staging|alice@web-01:tmp]$'),
      ),
      false,
    );
    assert.strictEqual(
      paneLooksBusy(
        { promptRow: '(main) ~/repo-a % ', shell: 'zsh' },
        pane({
          currentCommand: 'zsh',
          cursorLine: '(feature-x) ~/repo-b %',
          cursorX: 23,
        }),
      ),
      false,
    );
  });

  it('busy: an output row or a script question is not the prompt', () => {
    const dirRef = {
      promptRow: '[staging|alice@web-01:repo-a]$ ',
      shell: 'ssh',
    };
    const row = (cursorLine: string, cursorX = cursorLine.length) =>
      pane({ currentCommand: 'ssh', cursorLine, cursorX });
    // Waiting with no output: a blank row under the echoed command.
    assert.strictEqual(paneLooksBusy(dirRef, row('')), true);
    // A progress row, a script's own question.
    assert.strictEqual(
      paneLooksBusy(dirRef, row('Receiving objects:  45%')),
      true,
    );
    assert.strictEqual(paneLooksBusy(dirRef, row('Is it OK? [y/n]')), true);
    // Same shape but the cursor is not waiting at its end (still printing).
    assert.strictEqual(
      paneLooksBusy(dirRef, row('[staging|alice@web-01:repo-b]$', 3)),
      true,
    );
    // A bare `$ ` prompt has no body to vary: it must match exactly.
    assert.strictEqual(
      paneLooksBusy(
        { promptRow: '$ ', shell: 'bash' },
        pane({ cursorLine: 'cost: 5$', cursorX: 8 }),
      ),
      true,
    );
  });

  it('not busy when it cannot tell (no paste reference, no pane state)', () => {
    assert.strictEqual(paneLooksBusy(undefined, pane()), false);
    assert.strictEqual(paneLooksBusy(ref, undefined), false);
    assert.strictEqual(
      paneLooksBusy({ shell: 'bash' }, pane({ cursorLine: 'anything' })),
      false,
    );
  });
});
