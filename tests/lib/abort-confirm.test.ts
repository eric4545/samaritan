import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  ABORT_KEY_ANSWERS,
  abortConfirmed,
  abortDeclinedMessage,
  abortNeedsConfirm,
  abortPrompt,
} from '../../src/lib/abort-confirm';

// A single-letter abort at a bar used to end the run on one key press. The
// key after "any key: stop waiting" lands on the bar, so `q` now only asks.

describe('abortNeedsConfirm', () => {
  it('a single letter asks first', () => {
    assert.ok(abortNeedsConfirm('q'));
    // `a` is the rollback bar's single-letter abort.
    assert.ok(abortNeedsConfirm('a'));
  });

  it('a typed word is deliberate and acts at once', () => {
    assert.ok(!abortNeedsConfirm('quit'));
    assert.ok(!abortNeedsConfirm('abort'));
  });
});

describe('abortConfirmed', () => {
  it('only y / yes aborts', () => {
    assert.ok(abortConfirmed('y'));
    assert.ok(abortConfirmed('Y'));
    assert.ok(abortConfirmed(' yes '));
  });

  it('Enter, n and any other key keep the run (default No)', () => {
    for (const answer of ['', 'n', 'no', 'q', 'x', ' ', 'v', 'yy'])
      assert.ok(!abortConfirmed(answer), `"${answer}" must not abort`);
  });
});

describe('abortPrompt / abortDeclinedMessage', () => {
  it('names what the abort ends, default No', () => {
    assert.strictEqual(abortPrompt('run'), 'Abort this run? [y/N]: ');
    assert.strictEqual(abortPrompt('rollback'), 'Abort this rollback? [y/N]: ');
  });

  it('says nothing changed', () => {
    assert.match(abortDeclinedMessage('run'), /Not aborted.*nothing changed/);
    assert.match(abortDeclinedMessage('rollback'), /rollback goes on/);
  });
});

describe('ABORT_KEY_ANSWERS', () => {
  it('every printable key answers on press, so any key other than y is No', () => {
    for (const k of ['y', 'n', 'q', 'x', ' ', '!', '?', '0'])
      assert.ok(ABORT_KEY_ANSWERS.has(k), `"${k}" answers on press`);
  });
});
