import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { CaptureBackend } from '../../src/lib/capture-backend';
import type { PaneState } from '../../src/lib/pane-enter-guard';
import {
  pastePreview,
  pasteStillOnInputLine,
  pasteUnchangedSinceLanding,
  unrunPaste,
} from '../../src/lib/paste-guard';

// #115: [p] never presses Enter, so an un-run paste stays on the pane's input
// line. These decide "still un-run" from the pane's cursor line alone.

describe('pasteStillOnInputLine', () => {
  it('true while the prompt line still ends with the pasted command', () => {
    assert.ok(pasteStillOnInputLine('bash-5.2# echo hello-b', 'echo hello-b'));
    assert.ok(pasteStillOnInputLine('$ echo hello-b   ', 'echo hello-b\n'));
  });

  it('false once it ran (cursor on a fresh prompt or on output)', () => {
    assert.ok(!pasteStillOnInputLine('bash-5.2# ', 'echo hello-b'));
    assert.ok(!pasteStillOnInputLine('hello-b', 'echo hello-b'));
    assert.ok(!pasteStillOnInputLine('', 'echo hello-b'));
  });

  it('false when the cursor line cannot be read', () => {
    assert.ok(!pasteStillOnInputLine(undefined, 'echo hello-b'));
  });

  it('checks the LAST line of a multi-line paste (CRLF normalized)', () => {
    const cmd = 'kubectl apply \\\r\n  -f deploy.yaml\r\n';
    assert.ok(pasteStillOnInputLine('  -f deploy.yaml', cmd));
    assert.ok(!pasteStillOnInputLine('$ ', cmd));
  });

  it('a long command wrapped across rows matches by its tail', () => {
    const cmd = `echo ${'x'.repeat(80)} done-marker-tail`;
    assert.ok(pasteStillOnInputLine('xxxxxxxxxx done-marker-tail', cmd));
    // A short line that merely ends the command is not trusted.
    assert.ok(!pasteStillOnInputLine('tail', cmd));
  });
});

function fakeBackend(cursor: string | undefined, attached = true) {
  return {
    hasTarget: () => attached,
    promptLine: () => cursor,
  } as unknown as CaptureBackend;
}

describe('unrunPaste', () => {
  const paste = (cursor: string | undefined, attached = true) => ({
    backend: fakeBackend(cursor, attached),
    sessionName: 'default',
    command: 'echo PG_ONE',
    step: 0,
  });

  it('returns the paste while it is still on the input line', () => {
    const p = paste('$ echo PG_ONE');
    assert.strictEqual(unrunPaste(p), p);
  });

  it('undefined once run, with no paste, or with the pane detached', () => {
    assert.strictEqual(unrunPaste(paste('$ ')), undefined);
    assert.strictEqual(unrunPaste(undefined), undefined);
    assert.strictEqual(unrunPaste(paste('$ echo PG_ONE', false)), undefined);
  });
});

// A paste whose last line is short and common (`done` of a loop, `top`) used
// to latch "un-run" once it ran: any output row that ENDED with that line
// (a `\r` progress line, a process row) matched, and every later [p] was
// refused. The guard now compares the pane with its state right after the
// paste landed.
const LOOP =
  "for i in 1 2 3; do\n  printf '\\rsync %s/3 done' $i; sleep 1\ndone";
const pane = (over: Partial<PaneState> = {}): PaneState => ({
  paneId: '%1',
  dead: false,
  inMode: false,
  synchronized: false,
  inputOff: false,
  currentCommand: 'bash',
  cursorX: 6,
  cursorY: 12,
  historySize: 100,
  cursorLine: '> done',
  ...over,
});

describe('pasteUnchangedSinceLanding', () => {
  it('true while the pane is exactly as the paste left it', () => {
    assert.ok(pasteUnchangedSinceLanding(pane(), pane(), LOOP));
    // Moving the cursor along the line does not run it.
    assert.ok(pasteUnchangedSinceLanding(pane(), pane({ cursorX: 2 }), LOOP));
  });

  it('false once it ran, even when an output row ends with the last line', () => {
    const ran = pane({ cursorY: 13, cursorLine: 'sync 2/3 done' });
    assert.ok(pasteStillOnInputLine(ran.cursorLine, LOOP), 'old check locks');
    assert.ok(!pasteUnchangedSinceLanding(pane(), ran, LOOP));
    // Scrollback full: the row number stays, the text does not.
    const scrolled = pane({ cursorLine: 'sync 2/3 done' });
    assert.ok(!pasteUnchangedSinceLanding(pane(), scrolled, LOOP));
  });

  it('false once cleared, in another pane or program, or when unknown', () => {
    assert.ok(
      !pasteUnchangedSinceLanding(pane(), pane({ cursorLine: '> ' }), LOOP),
    );
    assert.ok(
      !pasteUnchangedSinceLanding(pane(), pane({ paneId: '%2' }), LOOP),
    );
    assert.ok(
      !pasteUnchangedSinceLanding(
        pane(),
        pane({ currentCommand: 'top' }),
        LOOP,
      ),
    );
    assert.ok(!pasteUnchangedSinceLanding(pane(), pane({ dead: true }), LOOP));
    assert.ok(!pasteUnchangedSinceLanding(undefined, pane(), LOOP));
    assert.ok(!pasteUnchangedSinceLanding(pane(), undefined, LOOP));
  });

  it('false when the paste never showed on the input line', () => {
    const elsewhere = pane({ cursorLine: 'PID USER COMMAND' });
    assert.ok(!pasteUnchangedSinceLanding(elsewhere, elsewhere, LOOP));
  });
});

describe('unrunPaste with a landing snapshot', () => {
  const backend = (now: PaneState | undefined) =>
    ({
      hasTarget: () => true,
      paneState: () => now,
      promptLine: () => now?.cursorLine,
    }) as unknown as CaptureBackend;
  const paste = (now: PaneState | undefined) => ({
    backend: backend(now),
    sessionName: 'default',
    command: LOOP,
    where: 'step:0',
    name: 'Sync web-server',
    landed: pane(),
  });

  it('decides by the snapshot, not by the cursor line ending', () => {
    const still = paste(pane());
    assert.strictEqual(unrunPaste(still), still);
    const ran = paste(pane({ cursorY: 13, cursorLine: 'sync 3/3 done' }));
    assert.strictEqual(unrunPaste(ran), undefined);
  });
});

describe('pastePreview', () => {
  it('flattens newlines and truncates', () => {
    assert.strictEqual(pastePreview('a \\\n  b'), 'a \\ ⏎ b');
    assert.strictEqual(pastePreview('x'.repeat(100), 10), `${'x'.repeat(9)}…`);
  });
});
