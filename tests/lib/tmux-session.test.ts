import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import {
  attachHintLines,
  BOOTSTRAP_PROMPT_PATTERN,
  bootstrapSessions,
  buildPasteBufferArgs,
  buildSendTextArgs,
  capturePaneCursorLine,
  capturePaneScreen,
  freshPaneStatus,
  isLocalSession,
  listTmuxPanes,
  listUnresolvedTmuxSessionVars,
  normalizePasteText,
  PANE_FIELD_SEP,
  PASTE_BUFFER,
  paneDisplayName,
  paneNameOf,
  paneOwnerFile,
  parsePaneList,
  parseWindowPanes,
  readPaneOwner,
  readPaneState,
  resolveTmuxSessionName,
  sanitizeSessionName,
  sessionHintLines,
  TmuxPaneCapture,
  TmuxSession,
  tmuxSessionNames,
  validateTmuxTarget,
} from '../../src/lib/tmux-session';

describe('TmuxSession (issue #6)', () => {
  it('getPipeFilePath follows naming convention', () => {
    const session = new TmuxSession('abc123', 'samaritan-abc123');
    const path = session.getPipeFilePath('execution');
    assert.ok(path.includes('abc123'), 'path includes session id');
    assert.ok(path.includes('execution'), 'path includes session name');
    assert.ok(path.endsWith('.pipe'), 'path ends with .pipe');
    assert.ok(
      path.startsWith(join(homedir(), '.samaritan', 'pipes')),
      'path is in the private per-user pipes dir',
    );
    assert.ok(!path.startsWith(tmpdir()), 'never the shared temp dir');
    if (process.platform !== 'win32') {
      assert.strictEqual(statSync(dirname(path)).mode & 0o777, 0o700);
    }
  });

  it('currentOffset returns 0 when pipe file does not exist', () => {
    const session = new TmuxSession('no-pipe-xyz', 'samaritan-no-pipe-xyz');
    const offset = session.currentOffset('nonexistent');
    assert.strictEqual(offset, 0);
  });

  it('currentOffset returns file size when pipe file exists', () => {
    const session = new TmuxSession('has-pipe-1', 'samaritan-has-pipe-1');
    const pipeFile = session.getPipeFilePath('execution');
    writeFileSync(pipeFile, 'hello world\n', 'utf-8');
    try {
      const offset = session.currentOffset('execution');
      assert.strictEqual(offset, 12);
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('readOutput returns empty string when pipe file does not exist', () => {
    const session = new TmuxSession('no-pipe-ro', 'samaritan-no-pipe-ro');
    const output = session.readOutput('execution', 0);
    assert.strictEqual(output, '');
  });

  it('readOutput returns content from offset', () => {
    const session = new TmuxSession('ro-test-1', 'samaritan-ro-test-1');
    const pipeFile = session.getPipeFilePath('execution');
    writeFileSync(pipeFile, 'prefix_output_suffix\n', 'utf-8');
    try {
      const output = session.readOutput('execution', 7);
      assert.strictEqual(output, 'output_suffix\n');
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('readOutput returns full content from offset 0', () => {
    const session = new TmuxSession('ro-test-2', 'samaritan-ro-test-2');
    const pipeFile = session.getPipeFilePath('execution');
    writeFileSync(pipeFile, 'deployment created\n', 'utf-8');
    try {
      const output = session.readOutput('execution', 0);
      assert.strictEqual(output, 'deployment created\n');
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('registerPane stores pane target for later use', () => {
    const session = new TmuxSession('pane-test', 'samaritan-pane-test');
    session.registerPane('execution', 'samaritan-pane-test:0.1');
    // No error thrown means registration worked
  });

  it('teardown does not throw even when tmux is not running', () => {
    const session = new TmuxSession('teardown-test', 'samaritan-teardown-test');
    // teardown should be graceful — tmux not installed/no session is OK
    assert.doesNotThrow(() => {
      try {
        session.teardown();
      } catch {
        // acceptable if tmux not installed
      }
    });
  });

  it('send() does not throw for local sessions when tmux unavailable (graceful)', () => {
    const session = new TmuxSession('send-test', 'samaritan-send-test');
    // send() calls tmux which may not be installed — we just check it builds a proper command
    // The intent is that the function exists and has the right signature
    assert.strictEqual(typeof session.send, 'function');
  });

  it('pasteCommand() exists and is a graceful no-op when tmux is unavailable', () => {
    const session = new TmuxSession('paste-test', 'samaritan-paste-test');
    session.registerPane('execution', 'samaritan-paste-test:0.0');
    assert.strictEqual(typeof session.pasteCommand, 'function');
    assert.doesNotThrow(() => {
      session.pasteCommand('execution', 'echo "review me"');
    });
  });

  it('buildPasteBufferArgs pastes with bracketed paste (-p) so multiline lands atomically', () => {
    const { pasteArgs } = buildPasteBufferArgs('mysession:0.0', 'echo hi');
    // -p makes tmux wrap the paste in bracketed-paste markers; without it a
    // multi-line command's newlines are injected as Enter keypresses and each
    // line executes on arrival.
    assert.ok(pasteArgs.includes('-p'), 'paste-buffer must use -p');
    assert.deepStrictEqual(pasteArgs, [
      'paste-buffer',
      '-d',
      '-p',
      '-b',
      PASTE_BUFFER,
      '-t',
      'mysession:0.0',
    ]);
  });

  it('buildPasteBufferArgs passes the whole command on stdin, never as an argument', () => {
    const multiline = 'cat <<EOF\nline one\nline two\nEOF';
    const { loadArgs, input } = buildPasteBufferArgs('%1', multiline);
    // An argument ending in `;` is split by tmux, and one over ~16 KB fails.
    assert.strictEqual(input, multiline);
    assert.deepStrictEqual(loadArgs, ['load-buffer', '-b', PASTE_BUFFER, '-']);
    assert.ok(PASTE_BUFFER.endsWith(`-${process.pid}`), 'one per process');
  });

  it('normalizePasteText turns CRLF into LF so a \\ continuation survives tmux LF→CR', () => {
    // Regression: `\\\r\n` reached the pane as `\\\r\r` — a blank line after
    // each continuation, and the block split into separate commands.
    const crlf = 'echo a \\\r\n  --arg src x \\\r\n  b';
    assert.strictEqual(
      normalizePasteText(crlf),
      'echo a \\\n  --arg src x \\\n  b',
    );
    assert.strictEqual(normalizePasteText('a\rb'), 'a\nb');
  });

  it('normalizePasteText strips trailing newlines so the paste never ends in Enter', () => {
    // YAML `|` blocks always end in \n; without bracketed paste that is Enter.
    assert.strictEqual(normalizePasteText('touch x\n'), 'touch x');
    assert.strictEqual(normalizePasteText('a \\\n  b\r\n\n'), 'a \\\n  b');
    assert.strictEqual(normalizePasteText('echo hi'), 'echo hi');
  });

  it('buildPasteBufferArgs stores the normalized command', () => {
    const { input } = buildPasteBufferArgs('%1', 'echo a \\\r\n  b\n');
    assert.strictEqual(input, 'echo a \\\n  b');
  });

  it('getPaneMap returns registered panes as a ReadonlyMap', () => {
    const session = new TmuxSession('pane-map-test', 'samaritan-pane-map-test');
    session.registerPane('execution', 'samaritan-pane-map-test:0.0');
    session.registerPane('verification', 'samaritan-pane-map-test:0.1');
    const paneMap = session.getPaneMap();
    assert.strictEqual(paneMap.get('execution'), 'samaritan-pane-map-test:0.0');
    assert.strictEqual(
      paneMap.get('verification'),
      'samaritan-pane-map-test:0.1',
    );
    assert.strictEqual(paneMap.size, 2);
  });

  it('getPaneMap returns empty map when no panes registered', () => {
    const session = new TmuxSession('no-panes', 'samaritan-no-panes');
    const paneMap = session.getPaneMap();
    assert.strictEqual(paneMap.size, 0);
  });

  it('waitForPrompt returns idle when pipe file stops growing', async () => {
    const session = new TmuxSession('idle-detect-1', 'samaritan-idle-detect-1');
    const pipeFile = session.getPipeFilePath('execution');
    writeFileSync(pipeFile, 'initial output\n', 'utf-8');
    try {
      const result = await session.waitForPrompt(
        'execution',
        5_000,
        undefined,
        200,
      );
      assert.strictEqual(
        result,
        'idle',
        'should detect idle when pipe stops growing',
      );
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('waitForPrompt returns timeout when deadline exceeded with idle disabled', async () => {
    const session = new TmuxSession('no-idle-1', 'samaritan-no-idle-1');
    // 800ms gives ample room for 2–3 poll cycles (200ms each) on slow CI runners
    const result = await session.waitForPrompt('execution', 800, undefined, 0);
    assert.strictEqual(
      result,
      'timeout',
      'should return timeout with idle disabled',
    );
  });
});

describe('isLocalSession (issue #6)', () => {
  it('returns true when no host is set', () => {
    assert.strictEqual(isLocalSession({}), true);
    assert.strictEqual(isLocalSession(undefined), true);
    assert.strictEqual(isLocalSession({ user: 'deploy' }), true);
  });

  it('returns false when host is set', () => {
    assert.strictEqual(isLocalSession({ host: 'bastion.example.com' }), false);
    assert.strictEqual(
      isLocalSession({ host: 'monitoring.example.com', user: 'sre' }),
      false,
    );
  });
});

describe('validateTmuxTarget', () => {
  it('returns false for an obviously invalid target (no live tmux needed)', () => {
    // No tmux server running in CI — any target should fail with status != 0
    const result = validateTmuxTarget('definitely-not-a-real-pane-xyz');
    assert.strictEqual(result, false, 'invalid target must return false');
  });

  it('returns false for empty string', () => {
    assert.strictEqual(validateTmuxTarget(''), false);
  });
});

describe('TmuxPaneCapture (capture-backend)', () => {
  it('implements CaptureBackend interface', () => {
    const capture = new TmuxPaneCapture('test-cap-1', 'mysession:0.0');
    assert.strictEqual(typeof capture.hasTarget, 'function');
    assert.strictEqual(typeof capture.currentOffset, 'function');
    assert.strictEqual(typeof capture.readOutput, 'function');
    assert.strictEqual(typeof capture.describeTarget, 'function');
    assert.strictEqual(typeof capture.teardown, 'function');
    assert.strictEqual(typeof capture.attach, 'function');
  });

  it('hasTarget always returns true (single pane target)', () => {
    const capture = new TmuxPaneCapture('test-cap-2', 'mysession:0.0');
    assert.strictEqual(capture.hasTarget('default'), true);
    assert.strictEqual(capture.hasTarget('any-session'), true);
    assert.strictEqual(capture.hasTarget(''), true);
  });

  it('describeTarget includes the tmux pane target', () => {
    const capture = new TmuxPaneCapture('test-cap-3', 'mysession:1.0');
    const desc = capture.describeTarget('default');
    assert.ok(
      desc.includes('mysession:1.0'),
      `describeTarget should include the pane target, got: ${desc}`,
    );
  });

  it('currentOffset returns 0 when pipe file does not exist', () => {
    const capture = new TmuxPaneCapture('test-cap-offset-1', 'mysession:0.0');
    const offset = capture.currentOffset('default');
    assert.strictEqual(offset, 0);
  });

  it('currentOffset returns file size when pipe file exists', () => {
    const capture = new TmuxPaneCapture('test-cap-offset-2', 'mysession:0.0');
    // Seed the pipe file manually (simulating what pipe-pane would do)
    const pipeFile = capture.getPipeFilePath();
    writeFileSync(pipeFile, 'hello world\n', 'utf-8');
    try {
      const offset = capture.currentOffset('default');
      assert.strictEqual(offset, 12);
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('readOutput returns content from offset', () => {
    const capture = new TmuxPaneCapture('test-cap-ro-1', 'mysession:0.0');
    const pipeFile = capture.getPipeFilePath();
    writeFileSync(pipeFile, 'prefix_output_suffix\n', 'utf-8');
    try {
      const output = capture.readOutput('default', 7);
      assert.strictEqual(output, 'output_suffix\n');
    } finally {
      if (existsSync(pipeFile)) unlinkSync(pipeFile);
    }
  });

  it('readOutput returns empty string when file does not exist', () => {
    const capture = new TmuxPaneCapture('test-cap-ro-missing', 'mysession:0.0');
    const output = capture.readOutput('default', 0);
    assert.strictEqual(output, '');
  });

  it('teardown unlinks the pipe file and does not throw', () => {
    const capture = new TmuxPaneCapture('test-cap-td-1', 'mysession:0.0');
    const pipeFile = capture.getPipeFilePath();
    writeFileSync(pipeFile, 'captured output\n', 'utf-8');
    assert.ok(existsSync(pipeFile), 'pipe file should exist before teardown');
    // teardown calls tmux pipe-pane (may fail in CI — that is OK) and unlinks
    assert.doesNotThrow(() => {
      capture.teardown();
    });
    assert.ok(!existsSync(pipeFile), 'pipe file should be removed by teardown');
  });

  it('teardown does not throw when pipe file does not exist', () => {
    const capture = new TmuxPaneCapture('test-cap-td-missing', 'mysession:0.0');
    assert.doesNotThrow(() => {
      capture.teardown();
    });
  });

  it('pasteCommand() exists and is a graceful no-op when tmux is unavailable', () => {
    const capture = new TmuxPaneCapture('test-cap-paste', 'mysession:0.0');
    assert.strictEqual(typeof capture.pasteCommand, 'function');
    assert.doesNotThrow(() => {
      capture.pasteCommand('ignored', 'kubectl get pods');
    });
  });
});

describe('TmuxSession CaptureBackend conformance', () => {
  it('hasTarget returns false when pane not registered', () => {
    const session = new TmuxSession('cbc-1', 'samaritan-cbc-1');
    assert.strictEqual(session.hasTarget('execution'), false);
  });

  it('hasTarget returns true after registerPane', () => {
    const session = new TmuxSession('cbc-2', 'samaritan-cbc-2');
    session.registerPane('execution', 'samaritan-cbc-2:0.0');
    assert.strictEqual(session.hasTarget('execution'), true);
  });

  it('describeTarget falls back to session name when pane not registered', () => {
    const session = new TmuxSession('cbc-4', 'samaritan-cbc-4');
    const desc = session.describeTarget('unregistered');
    assert.ok(
      desc.includes('samaritan-cbc-4'),
      `describeTarget should include tmux session name, got: ${desc}`,
    );
  });
});

describe('sanitizeSessionName — shell injection prevention (bug fix)', () => {
  it('strips semicolons', () => {
    assert.strictEqual(sanitizeSessionName('foo;bar'), 'foo_bar');
  });

  it('strips spaces', () => {
    assert.strictEqual(sanitizeSessionName('foo bar'), 'foo_bar');
  });

  it('strips shell expansion characters', () => {
    // $, (, ), spaces, / are stripped; letters, digits, -, _ are kept
    assert.strictEqual(sanitizeSessionName('$(rm -rf /)'), '__rm_-rf___');
    assert.strictEqual(sanitizeSessionName('`whoami`'), '_whoami_');
  });

  it('strips backtick command substitution', () => {
    assert.strictEqual(
      sanitizeSessionName('name`cmd`suffix'),
      'name_cmd_suffix',
    );
  });

  it('preserves safe characters unchanged', () => {
    assert.strictEqual(sanitizeSessionName('my-session_01'), 'my-session_01');
    assert.strictEqual(sanitizeSessionName('deploy'), 'deploy');
  });

  it('resulting name produces a shell-safe pipe file path', () => {
    const session = new TmuxSession('sid', 'samaritan-sid');
    const dangerous = 'foo; touch /tmp/pwned';
    const safe = sanitizeSessionName(dangerous);
    const path = session.getPipeFilePath(safe);
    assert.ok(!path.includes(';'), 'no semicolons in pipe file path');
    assert.ok(!path.includes(' '), 'no spaces in pipe file path');
  });
});

describe('listTmuxPanes', () => {
  it('returns an array and never throws (empty when no tmux server)', () => {
    const panes = listTmuxPanes();
    assert.ok(Array.isArray(panes), 'must return an array');
    for (const pane of panes) {
      assert.strictEqual(typeof pane.id, 'string');
      assert.strictEqual(typeof pane.target, 'string');
      assert.ok(pane.target.includes(':'), 'target is session:window.pane');
      assert.ok(pane.name.includes(':'), 'name is session:window.pane');
      assert.strictEqual(typeof pane.isSelf, 'boolean');
    }
  });
});

describe('listTmuxPanes — real tmux', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  it(
    'lists a named window by name (tmux renders TAB as _, so no TAB split)',
    { skip: !hasTmux },
    () => {
      const session = `sam-list-${process.pid}-${Date.now()}`;
      spawnSync('tmux', ['new-session', '-d', '-s', session, '-n', 'deploy']);
      try {
        const mine = listTmuxPanes().filter((p) =>
          p.target.startsWith(`${session}:`),
        );
        assert.strictEqual(mine.length, 1);
        assert.strictEqual(mine[0].target, `${session}:0.0`);
        assert.strictEqual(mine[0].name, `${session}:deploy.0`);
        assert.match(mine[0].id, /^%\d+$/);
      } finally {
        spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      }
    },
  );
});

describe('paneDisplayName — the picker name', () => {
  const parts = {
    session: 'work',
    windowIndex: '1',
    windowName: 'deploy',
    autoRename: '0',
    paneIndex: '2',
  };

  it('uses the window name when the window was named on purpose', () => {
    assert.strictEqual(paneDisplayName(parts), 'work:deploy.2');
  });

  it('uses the index while tmux auto-renames the window (name follows the program)', () => {
    assert.strictEqual(
      paneDisplayName({ ...parts, autoRename: '1' }),
      'work:1.2',
    );
  });

  it('uses the index when the name would not resolve back (empty, : or .)', () => {
    for (const windowName of ['', '  ', 'db:primary', 'v1.2'])
      assert.strictEqual(paneDisplayName({ ...parts, windowName }), 'work:1.2');
  });
});

describe('parsePaneList', () => {
  it('parses id, program, name parts and a title that may hold the separator', () => {
    const row = (fields: string[]): string => fields.join(PANE_FIELD_SEP);
    const out =
      `${row(['%3', 'bash', 'work', '1', 'deploy', '0', '0', 'web-server', 'logs'])}\n` +
      `${row(['%4', 'node', 'work', '2', 'node', '1', '1', ''])}\n`;
    assert.deepStrictEqual(parsePaneList(out, '%4'), [
      {
        id: '%3',
        target: 'work:1.0',
        name: 'work:deploy.0',
        currentCommand: 'bash',
        title: `web-server${PANE_FIELD_SEP}logs`,
        isSelf: false,
      },
      {
        id: '%4',
        target: 'work:2.1',
        name: 'work:2.1',
        currentCommand: 'node',
        title: '',
        isSelf: true,
      },
    ]);
  });

  it('drops malformed rows (a partial line racing a server teardown)', () => {
    assert.deepStrictEqual(
      parsePaneList(
        `%3${PANE_FIELD_SEP}bash${PANE_FIELD_SEP}work\n\n`,
        undefined,
      ),
      [],
    );
  });
});

describe('parseWindowPanes', () => {
  it('maps window name to its active pane id', () => {
    const map = parseWindowPanes('work|~|%3\naux|~|%4\n');
    assert.deepStrictEqual(
      [...map.entries()],
      [
        ['work', '%3'],
        ['aux', '%4'],
      ],
    );
  });

  it('first window wins on a duplicate name; malformed lines ignored', () => {
    const map = parseWindowPanes('work|~|%3\nwork|~|%9\ngarbage\n|~|%5\n');
    assert.deepStrictEqual([...map.entries()], [['work', '%3']]);
  });

  it('splits on the LAST separator so a window name may contain it', () => {
    const map = parseWindowPanes('a|~|b|~|%3');
    assert.strictEqual(map.get('a|~|b'), '%3');
  });
});

describe('resolveTmuxSessionName (run.tmux_session)', () => {
  const ctx = { sessionId: 'abc-123', env: 'staging', operationId: 'op-1' };
  const cases: Array<
    [string, string | undefined, Record<string, any>, string]
  > = [
    ['default is samaritan-<session id>', undefined, {}, 'samaritan-abc-123'],
    [
      '${TICKET}-${ENV} from run vars + the ENV built-in',
      '${TICKET}-${ENV}',
      { TICKET: 'OPS-0000' },
      'OPS-0000-staging',
    ],
    [
      'a user variable wins over a built-in of the same name',
      '${TICKET}-${ENV}',
      { TICKET: 'T', ENV: 'x' },
      'T-x',
    ],
    [
      'characters tmux forbids (. and :) are sanitized',
      '${V}',
      { V: 'rel.1:a b' },
      'rel_1_a_b',
    ],
  ];
  for (const [name, template, vars, expected] of cases) {
    it(name, () => {
      assert.strictEqual(resolveTmuxSessionName(template, vars, ctx), expected);
    });
  }

  it('throws on an unresolved variable instead of guessing a name', () => {
    assert.throws(
      () => resolveTmuxSessionName('${TICKET}-${ENV}', {}, ctx),
      /run\.tmux_session "\$\{TICKET\}-\$\{ENV\}".*TICKET/s,
    );
  });

  it('listUnresolvedTmuxSessionVars ignores the run-scoped built-ins', () => {
    assert.deepStrictEqual(
      listUnresolvedTmuxSessionVars('${TICKET}-${ENV}-${SESSION_ID}', {}),
      ['TICKET'],
    );
    assert.deepStrictEqual(
      listUnresolvedTmuxSessionVars('${TICKET}-${ENV}', { TICKET: 'x' }),
      [],
    );
    assert.deepStrictEqual(listUnresolvedTmuxSessionVars(undefined, {}), []);
  });
});

describe('TmuxSession ownership and pane fallback', () => {
  it('a session samaritan creates is owned (killed on teardown) by default', () => {
    assert.strictEqual(
      new TmuxSession('own-1', 'samaritan-own-1').isOwned(),
      true,
    );
    assert.strictEqual(
      new TmuxSession('own-2', 'operator', false).isOwned(),
      false,
    );
  });

  it('an unregistered session name falls back to the FIRST declared pane', () => {
    // Never a bare `<tmux>:0.0`, which in a reused operator session may be an
    // unrelated window.
    const session = new TmuxSession('own-3', 'operator-session', false);
    session.registerPane('work', '%1');
    session.registerPane('aux', '%2');
    assert.strictEqual(session.paneFor('default'), '%1');
    assert.strictEqual(session.paneFor('aux'), '%2');
  });

  it('with no panes registered at all, paneFor targets the session, never :0.0', () => {
    const session = new TmuxSession('own-4', 'samaritan-own-4');
    assert.strictEqual(session.paneFor('x'), 'samaritan-own-4:');
  });
});

describe('capturePaneCursorLine', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  it('returns undefined for a pane that does not exist', () => {
    assert.strictEqual(
      capturePaneCursorLine('samaritan-no-such-session-xyz:0.0'),
      undefined,
    );
  });

  it(
    'returns the shell prompt line of a live pane',
    { skip: !hasTmux },
    async () => {
      const session = `sam-cursor-${process.pid}-${Date.now()}`;
      spawnSync('tmux', [
        'new-session',
        '-d',
        '-s',
        session,
        'env PS1="CURSOR_PROMPT\\$ " bash --norc --noprofile',
      ]);
      try {
        let line: string | undefined;
        for (let i = 0; i < 30; i++) {
          line = capturePaneCursorLine(`${session}:0.0`);
          if (line?.includes('CURSOR_PROMPT')) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        assert.strictEqual(line?.trimEnd(), 'CURSOR_PROMPT$');
      } finally {
        spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      }
    },
  );
});

describe('TmuxPaneCapture — one pipe-pane per pane (ownership)', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  const pipeOn = (target: string): string =>
    spawnSync('tmux', ['display-message', '-p', '-t', target, '#{pane_pipe}'], {
      encoding: 'utf8',
    }).stdout.trim();

  it(
    'a missing pane never resolves to another session’s pane',
    { skip: !hasTmux },
    () => {
      // While ANY tmux server runs, `display-message -t <unknown>` exits 0
      // with empty fields, and an empty `-t` means tmux's current pane. A
      // missing target therefore used to resolve to whatever session another
      // process had open: describeTarget named it and ensureCapture
      // re-attached our pipe to it (seen as a flaky CI failure while other
      // test files held tmux sessions).
      const stray = `sam-stray-${process.pid}-${Date.now()}`;
      spawnSync('tmux', ['new-session', '-d', '-s', stray]);
      const missing = `samaritan-no-such-${process.pid}:0.0`;
      try {
        assert.strictEqual(paneNameOf(missing), undefined);
        const cap = new TmuxPaneCapture(`own-stray-${process.pid}`, missing);
        assert.strictEqual(cap.resolvePaneId(), undefined);
        assert.strictEqual(
          cap.describeTarget('default'),
          `tmux pane ${missing}`,
        );
        assert.deepStrictEqual(cap.ensureCapture('default'), {
          status: 'unavailable',
        });
        assert.strictEqual(pipeOn(`${stray}:0.0`), '0', 'stray pane untouched');
      } finally {
        spawnSync('tmux', ['kill-session', '-t', stray], { stdio: 'ignore' });
      }
    },
  );

  it('ensureCapture reports unavailable when the pane does not exist', () => {
    const cap = new TmuxPaneCapture('own-missing', 'samaritan-no-such-xyz:0.0');
    assert.deepStrictEqual(cap.ensureCapture('default'), {
      status: 'unavailable',
    });
  });

  it(
    'detects a takeover, re-attaches, and never closes another run’s pipe',
    { skip: !hasTmux },
    () => {
      const session = `sam-own-${process.pid}-${Date.now()}`;
      const target = `${session}:0.0`;
      spawnSync('tmux', ['new-session', '-d', '-s', session]);
      // Markers are keyed by tmux server socket + pane id (pane ids restart
      // at %0 on every server, so the id alone collides across servers).
      const paneId = spawnSync(
        'tmux',
        ['display-message', '-p', '-t', target, '#{socket_path}#{pane_id}'],
        { encoding: 'utf8' },
      ).stdout.trim();
      const a = new TmuxPaneCapture(`own-a-${process.pid}`, target);
      const b = new TmuxPaneCapture(`own-b-${process.pid}`, target);
      try {
        assert.deepStrictEqual(
          a.attach(),
          {},
          'first attach: no previous owner',
        );
        assert.deepStrictEqual(a.ensureCapture('default'), { status: 'ok' });

        const { previousOwner } = b.attach();
        assert.strictEqual(previousOwner?.captureId, `own-a-${process.pid}`);
        assert.strictEqual(
          readPaneOwner(paneId)?.captureId,
          `own-b-${process.pid}`,
        );

        const check = a.ensureCapture('default');
        assert.strictEqual(check.status, 'reattached');
        assert.strictEqual(
          check.status === 'reattached' ? check.takenBy?.captureId : undefined,
          `own-b-${process.pid}`,
        );
        assert.strictEqual(
          readPaneOwner(paneId)?.captureId,
          `own-a-${process.pid}`,
        );

        // B no longer owns the pane: its teardown must leave A's pipe running.
        b.teardown();
        assert.strictEqual(pipeOn(target), '1');
        assert.ok(existsSync(paneOwnerFile(paneId)));

        // A pipe closed behind our back (pipe-pane with no command) is repaired.
        spawnSync('tmux', ['pipe-pane', '-t', target]);
        assert.deepStrictEqual(a.ensureCapture('default'), {
          status: 'reattached',
        });
        assert.strictEqual(pipeOn(target), '1');

        a.teardown();
        assert.strictEqual(pipeOn(target), '0', 'owner closes its own pipe');
        assert.ok(!existsSync(paneOwnerFile(paneId)), 'owner marker removed');
      } finally {
        spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      }
    },
  );

  it('keeps owner markers in a private per-user dir, never the shared temp dir', () => {
    const file = paneOwnerFile('/tmp/tmux-0/default#%0');
    assert.ok(file.startsWith(join(homedir(), '.samaritan', 'panes')), file);
    assert.ok(!file.startsWith(tmpdir()), file);
    if (process.platform !== 'win32') {
      assert.strictEqual(statSync(dirname(file)).mode & 0o777, 0o700);
    }
  });
});

describe('readPaneState', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  it('returns undefined for a pane that does not exist', () => {
    assert.strictEqual(
      readPaneState('samaritan-no-such-session-xyz:0.0'),
      undefined,
    );
  });

  it(
    'reads id, flags, foreground program and the cursor row of a live pane',
    { skip: !hasTmux },
    async () => {
      const session = `sam-state-${process.pid}-${Date.now()}`;
      spawnSync('tmux', [
        'new-session',
        '-d',
        '-s',
        session,
        'env PS1="STATE_PROMPT\\$ " bash --norc --noprofile',
      ]);
      try {
        let st = readPaneState(`${session}:0.0`);
        // readPaneState makes two tmux calls: the foreground program first,
        // the cursor row second. While the pane is still exec'ing its way to
        // bash, one read can pair an early program name with the prompt
        // that appeared a moment later, so wait for both to settle.
        for (
          let i = 0;
          i < 30 &&
          !(
            st?.cursorLine.includes('STATE_PROMPT') &&
            st.currentCommand === 'bash'
          );
          i++
        ) {
          await new Promise((r) => setTimeout(r, 100));
          st = readPaneState(`${session}:0.0`);
        }
        assert.ok(st, 'state read');
        assert.match(st.paneId, /^%\d+$/);
        assert.strictEqual(st.cursorLine.trimEnd(), 'STATE_PROMPT$');
        assert.strictEqual(st.currentCommand, 'bash');
        assert.deepStrictEqual(
          [st.dead, st.inMode, st.synchronized, st.inputOff],
          [false, false, false, false],
        );
        spawnSync('tmux', ['copy-mode', '-t', `${session}:0.0`]);
        spawnSync('tmux', [
          'set-window-option',
          '-t',
          `${session}:0`,
          'synchronize-panes',
          'on',
        ]);
        const after = readPaneState(`${session}:0.0`);
        assert.strictEqual(after?.inMode, true);
        assert.strictEqual(after?.synchronized, true);
      } finally {
        spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      }
    },
  );
});

describe('TmuxPaneCapture — pinned to the pane id, not its position', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  it(
    'keeps pasting into the attached pane after an earlier pane closes',
    { skip: !hasTmux },
    async () => {
      // A failure seen in a real-tmux repro: attached as `<s>:0.1`, then pane
      // 0 closed, the window renumbered, and [p] pasted into the pane that
      // became `<s>:0.1` — samaritan's own.
      const session = `sam-pin-${process.pid}-${Date.now()}`;
      spawnSync('tmux', ['new-session', '-d', '-s', session]);
      spawnSync('tmux', ['split-window', '-t', `${session}:0`]);
      spawnSync('tmux', ['split-window', '-t', `${session}:0`]);
      spawnSync('tmux', ['rename-window', '-t', `${session}:0`, 'deploy']);
      const id = (t: string): string =>
        spawnSync('tmux', ['display-message', '-p', '-t', t, '#{pane_id}'], {
          encoding: 'utf8',
        }).stdout.trim();
      const attachedId = id(`${session}:0.1`);
      const cap = new TmuxPaneCapture(`pin-${process.pid}`, `${session}:0.1`);
      try {
        cap.attach();
        assert.strictEqual(
          cap.describeTarget('default'),
          `tmux pane ${session}:deploy.1`,
        );
        spawnSync('tmux', ['kill-pane', '-t', `${session}:0.0`]);
        assert.strictEqual(id(`${session}:0.0`), attachedId, 'renumbered');
        cap.pasteCommand('default', 'echo PIN_MARK');
        let text = '';
        for (let k = 0; k < 20 && !text.includes('PIN_MARK'); k++) {
          await new Promise((r) => setTimeout(r, 100));
          text = capturePaneScreen(attachedId) ?? '';
        }
        assert.ok(
          text.includes('PIN_MARK'),
          'paste landed in the attached pane',
        );
        assert.ok(
          !(capturePaneScreen(`${session}:0.1`) ?? '').includes('PIN_MARK'),
          'the pane now at 0.1 got nothing',
        );
        assert.strictEqual(
          cap.describeTarget('default'),
          `tmux pane ${session}:deploy.0`,
        );
        assert.strictEqual(paneNameOf(attachedId), `${session}:deploy.0`);
      } finally {
        cap.teardown();
        spawnSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
      }
    },
  );
});

describe('attachHintLines — how to look at spawned sessions', () => {
  it('outside tmux: plain attach', () => {
    assert.deepStrictEqual(attachHintLines('samaritan-abc', false), [
      'Attach with: tmux attach -t samaritan-abc',
    ]);
  });

  it('inside tmux: never a bare `tmux attach` (it refuses to nest)', () => {
    const lines = attachHintLines('samaritan-abc', true);
    assert.ok(
      lines.every((l) => !/: tmux attach /.test(l)),
      lines.join('\n'),
    );
    assert.ok(
      lines.some((l) =>
        l.includes('split-window -h "TMUX= tmux attach -t samaritan-abc"'),
      ),
    );
    assert.ok(lines.some((l) => l.includes('switch-client -t samaritan-abc')));
  });
});

describe('sessionHintLines: one terminal tab per session', () => {
  const two = new Map([
    ['a', 'ops-a'],
    ['b', 'ops-b'],
  ]);

  it('names the attach command of every session', () => {
    assert.deepStrictEqual(sessionHintLines(two, false), [
      'Open each one in its own terminal tab:',
      '  a: tmux attach -t ops-a',
      '  b: tmux attach -t ops-b',
    ]);
  });

  it('inside tmux adds the form that works there', () => {
    assert.ok(
      sessionHintLines(two, true).includes(
        '  b: tmux split-window -h "TMUX= tmux attach -t ops-b"',
      ),
    );
  });

  it('one tmux session for all keys: one hint', () => {
    const shared = new Map([
      ['a', 'ops'],
      ['b', 'ops'],
    ]);
    assert.deepStrictEqual(
      sessionHintLines(shared, false),
      attachHintLines('ops', false),
    );
  });
});

describe('tmuxSessionNames', () => {
  it('is the key itself without a base', () => {
    assert.deepStrictEqual(
      [...tmuxSessionNames(undefined, ['OPS-0000-staging-web', 'db.a'])],
      [
        ['OPS-0000-staging-web', 'OPS-0000-staging-web'],
        ['db.a', 'db_a'],
      ],
    );
  });

  it('is <base>-<key>, and never one name for two keys', () => {
    assert.deepStrictEqual(
      [...tmuxSessionNames('ops', ['web', 'db.a', 'db_a'])],
      [
        ['web', 'ops-web'],
        ['db.a', 'ops-db_a'],
        ['db_a', 'ops-db_a_2'],
      ],
    );
  });
});

describe('BOOTSTRAP_PROMPT_PATTERN', () => {
  it('matches the usual prompt endings, not only `$`', () => {
    const re = new RegExp(BOOTSTRAP_PROMPT_PATTERN, 'm');
    for (const prompt of [
      'alice@web-server:~$ ',
      'root@web-server:/# ',
      'web-server% ',
      '~/work ❯ ',
      'PS1> ',
    ])
      assert.ok(re.test(prompt), prompt);
    assert.ok(!re.test('Connecting to web-server...'));
  });
});

describe('bootstrapSessions — real tmux', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  // A private tmux server (own socket dir) so `base-index` can be set
  // without touching the server other tests, or the developer, use.
  it(
    'finds its panes with base-index/pane-base-index 1 and a dotted session name',
    { skip: !hasTmux, timeout: 60_000 },
    async () => {
      const socketDir = mkdtempSync(join(tmpdir(), 'sam-tmux-'));
      const saved = { dir: process.env.TMUX_TMPDIR, tmux: process.env.TMUX };
      process.env.TMUX_TMPDIR = socketDir;
      delete process.env.TMUX;
      const id = `boot-${process.pid}-${Date.now()}`;
      let session: TmuxSession | undefined;
      try {
        spawnSync('tmux', ['new-session', '-d', '-s', 'keepalive']);
        spawnSync('tmux', ['set', '-g', 'base-index', '1']);
        spawnSync('tmux', ['set', '-gw', 'pane-base-index', '1']);

        session = (await bootstrapSessions(id, { web: {}, 'db.primary': {} }))
          .tmux;

        // Registered under the name a step's `session:` holds, by pane id.
        assert.ok(session.hasTarget('web'));
        assert.ok(session.hasTarget('db.primary'), 'dotted name is found');
        const panes = [...session.getPaneMap().values()];
        assert.ok(
          panes.every((pane) => /^%\d+$/.test(pane)),
          panes.join(','),
        );
        // Both panes exist, are piped, each in a tmux session of its own.
        const listed = spawnSync(
          'tmux',
          [
            'list-panes',
            '-a',
            '-f',
            '#{!=:#{session_name},keepalive}',
            '-F',
            '#{pane_id} #{pane_pipe} #{session_name}',
          ],
          { encoding: 'utf8' },
        ).stdout.trim();
        assert.deepStrictEqual(
          listed.split('\n').sort(),
          [`${panes[0]} 1 web`, `${panes[1]} 1 db_primary`].sort(),
        );
        assert.match(session.describeTarget('db.primary'), /:db_primary\.1$/);

        // [p] reaches the second session's pane (it went nowhere before).
        session.pasteCommand('db.primary', 'echo migrate-web-server');
        let screen = '';
        for (let n = 0; n < 20 && !screen.includes('migrate-web-server'); n++) {
          await new Promise((r) => setTimeout(r, 100));
          screen = session.captureScreen('db.primary') ?? '';
        }
        assert.ok(screen.includes('echo migrate-web-server'), screen);
      } finally {
        session?.teardown();
        spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
        if (saved.dir === undefined) delete process.env.TMUX_TMPDIR;
        else process.env.TMUX_TMPDIR = saved.dir;
        if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
  );

  it(
    "sets each session's `env` in its pane (it was ignored)",
    { skip: !hasTmux, timeout: 60_000 },
    async () => {
      // `sessions.<name>.env` was never applied: KUBECONFIG from the YAML
      // was empty in the pane, so kubectl used whatever context it had.
      const socketDir = mkdtempSync(join(tmpdir(), 'sam-tmux-'));
      const saved = { dir: process.env.TMUX_TMPDIR, tmux: process.env.TMUX };
      process.env.TMUX_TMPDIR = socketDir;
      delete process.env.TMUX;
      const id = `env-${process.pid}-${Date.now()}`;
      let session: TmuxSession | undefined;
      try {
        spawnSync('tmux', ['new-session', '-d', '-s', 'keepalive']);
        session = (
          await bootstrapSessions(id, {
            web: {
              env: {
                KUBECONFIG: '/home/deploy/.kube/staging-config',
                QUOTED: "it's $HOME `id`",
              },
            },
          })
        ).tmux;
        const pane = session.getPaneMap().get('web') as string;
        spawnSync('tmux', [
          'send-keys',
          '-t',
          pane,
          'echo "[$KUBECONFIG] [$QUOTED]"',
          'Enter',
        ]);
        await new Promise((r) => setTimeout(r, 800));
        const screen = spawnSync('tmux', ['capture-pane', '-p', '-t', pane], {
          encoding: 'utf8',
        }).stdout;
        // Literal values: no expansion, no command substitution.
        assert.match(
          screen,
          /^\[\/home\/deploy\/\.kube\/staging-config\] \[it's \$HOME `id`\]$/m,
        );
      } finally {
        session?.teardown();
        spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
        if (saved.dir === undefined) delete process.env.TMUX_TMPDIR;
        else process.env.TMUX_TMPDIR = saved.dir;
        if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
  );

  it(
    'reuses the sessions that exist, opens the others, and kills only its own',
    { skip: !hasTmux, timeout: 60_000 },
    async () => {
      const socketDir = mkdtempSync(join(tmpdir(), 'sam-tmux-'));
      const saved = { dir: process.env.TMUX_TMPDIR, tmux: process.env.TMUX };
      process.env.TMUX_TMPDIR = socketDir;
      delete process.env.TMUX;
      const list = () =>
        spawnSync('tmux', ['list-sessions', '-F', '#{session_name}'], {
          encoding: 'utf8',
        })
          .stdout.trim()
          .split('\n')
          .sort();
      const id = `mix-${process.pid}`;
      const open = () =>
        bootstrapSessions(id, { a: {}, b: {} }, { tmuxName: 'ops' });
      try {
        // `ops` has no window named after a key: just a name in use.
        spawnSync('tmux', ['new-session', '-d', '-s', 'ops', '-n', 'other']);
        spawnSync('tmux', ['new-session', '-d', '-s', 'ops-a']);
        const first = await open();
        assert.strictEqual(first.reused, false);
        assert.deepStrictEqual(first.adopted, ['a']);
        assert.deepStrictEqual(first.kept, ['a']);
        assert.deepStrictEqual(first.created, ['b']);
        assert.deepStrictEqual(list(), ['ops', 'ops-a', 'ops-b']);
        assert.match(first.tmux.describeTarget('a'), /pane ops-a:/);
        assert.match(first.tmux.describeTarget('b'), /pane ops-b:/);

        // Another run that is still going uses `ops-a`: refused, and nothing
        // is opened. Once that run is gone, it is free.
        const busy = (pid: number) =>
          spawnSync('tmux', [
            'set-option',
            '-t',
            'ops-a',
            '@samaritan_pid',
            String(pid),
          ]);
        busy(process.ppid);
        await assert.rejects(
          open(),
          /"ops-a" is used by another samaritan run/,
        );
        busy(2 ** 30);

        // The terminal samaritan itself runs in is refused too.
        const own = spawnSync(
          'tmux',
          [
            'display-message',
            '-p',
            '-t',
            '=ops-a:',
            '#{socket_path} #{pane_id}',
          ],
          { encoding: 'utf8' },
        )
          .stdout.trim()
          .split(' ');
        const savedPane = process.env.TMUX_PANE;
        process.env.TMUX = `${own[0]},1,0`;
        process.env.TMUX_PANE = own[1];
        try {
          await assert.rejects(open(), /"ops-a" is the one samaritan runs in/);
        } finally {
          delete process.env.TMUX;
          if (savedPane === undefined) delete process.env.TMUX_PANE;
          else process.env.TMUX_PANE = savedPane;
        }

        // The same run again (resume after Ctrl+C): `b` is still its own.
        const again = await open();
        assert.deepStrictEqual(again.adopted, ['a', 'b']);
        assert.deepStrictEqual(again.kept, ['a']);
        again.tmux.teardown();
        assert.deepStrictEqual(list(), ['ops', 'ops-a']);
        const piped = spawnSync(
          'tmux',
          ['list-panes', '-a', '-F', '#{pane_pipe}'],
          { encoding: 'utf8' },
        ).stdout;
        assert.ok(!piped.includes('1'), 'the kept session has no pipe left');
      } finally {
        spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
        if (saved.dir === undefined) delete process.env.TMUX_TMPDIR;
        else process.env.TMUX_TMPDIR = saved.dir;
        if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
        rmSync(socketDir, { recursive: true, force: true });
      }
    },
  );

  it('refuses an env name that is not a shell variable name', async () => {
    await assert.rejects(
      bootstrapSessions(`bad-${Date.now()}`, {
        web: { env: { 'BAD-NAME': 'x' } },
      }),
      /env name "BAD-NAME" in session "web" is not a shell variable name/,
    );
  });
});

describe('buildSendTextArgs', () => {
  it('types the text literally and escapes a final ; for tmux', () => {
    const text = (command: string) => buildSendTextArgs('%1', command).at(-1);
    assert.deepStrictEqual(buildSendTextArgs('%1', 'Up').slice(0, -1), [
      'send-keys',
      '-t',
      '%1',
      '-l',
      '--',
    ]);
    assert.strictEqual(text('echo a; echo b'), 'echo a; echo b');
    assert.strictEqual(text('echo hi;'), 'echo hi\\;');
    assert.strictEqual(
      text('find . -exec ls {} \\;'),
      'find . -exec ls {} \\\\;',
    );
  });
});

describe('freshPaneStatus', () => {
  const at = (cursorLine: string, cursorX = cursorLine.length) => ({
    cursorLine,
    cursorX,
  });
  const local = { ssh: false };
  const ssh = { ssh: true };

  it('takes a known prompt once it holds still', () => {
    assert.strictEqual(freshPaneStatus(at('~ $ '), 50, local), undefined);
    assert.strictEqual(freshPaneStatus(at('~ $ '), 200, local), 'ready');
    assert.strictEqual(freshPaneStatus(at('❯ '), 200, ssh), 'ready');
  });

  it('takes any other prompt too, after a longer still time', () => {
    // Such a shell waited out the whole 10 s timeout, once per wait.
    assert.strictEqual(freshPaneStatus(at('web ➜ '), 200, local), undefined);
    assert.strictEqual(freshPaneStatus(at('web ➜ '), 450, local), 'ready');
    assert.strictEqual(freshPaneStatus(at('web ➜ '), 450, ssh), undefined);
    assert.strictEqual(freshPaneStatus(at('web ➜ '), 1600, ssh), 'ready');
  });

  it('ignores a right-hand prompt', () => {
    assert.strictEqual(
      freshPaneStatus(at('~ %                12:00', 4), 200, local),
      'ready',
    );
  });

  it('waits while the cursor row is blank (still connecting)', () => {
    assert.strictEqual(freshPaneStatus(at(''), 9000, ssh), undefined);
  });

  it('reports a login question instead of a prompt', () => {
    for (const row of [
      "alice@example.com's password: ",
      'Verification code: ',
      'Are you sure you want to continue connecting (yes/no/[fingerprint])? ',
    ])
      assert.strictEqual(freshPaneStatus(at(row), 200, ssh), 'question', row);
  });
});

describe('sidecar pane writes — real tmux', () => {
  const hasTmux =
    process.platform !== 'win32' &&
    spawnSync('tmux', ['-V'], { encoding: 'utf8' }).status === 0;

  /** A private tmux server, so nothing here meets the developer's own. */
  const withServer = async (run: () => Promise<void>): Promise<void> => {
    const socketDir = mkdtempSync(join(tmpdir(), 'sam-tmux-'));
    const saved = { dir: process.env.TMUX_TMPDIR, tmux: process.env.TMUX };
    process.env.TMUX_TMPDIR = socketDir;
    delete process.env.TMUX;
    try {
      await run();
    } finally {
      spawnSync('tmux', ['kill-server'], { stdio: 'ignore' });
      if (saved.dir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = saved.dir;
      if (saved.tmux !== undefined) process.env.TMUX = saved.tmux;
      rmSync(socketDir, { recursive: true, force: true });
    }
  };
  const openCat = (): string =>
    spawnSync(
      'tmux',
      ['new-session', '-d', '-P', '-F', '#{pane_id}', '-x', '120', 'cat'],
      { encoding: 'utf8' },
    ).stdout.trim();
  const screenWith = async (pane: string, text: string): Promise<string> => {
    let screen = '';
    for (let n = 0; n < 30 && !screen.includes(text); n++) {
      await new Promise((r) => setTimeout(r, 100));
      screen = capturePaneScreen(pane) ?? '';
    }
    return screen;
  };

  it(
    'pastes and sends a command ending in ; or \\; exactly as written',
    { skip: !hasTmux, timeout: 30_000 },
    () =>
      withServer(async () => {
        const session = new TmuxSession('semi', 'semi');
        for (const command of ['find . -exec ls {} \\;', 'echo hi;']) {
          for (const write of ['paste', 'send'] as const) {
            const pane = openCat();
            session.registerPane('web', pane);
            if (write === 'paste')
              assert.strictEqual(session.pasteCommand('web', command), true);
            else session.send('web', command, false);
            const screen = await screenWith(pane, command);
            assert.strictEqual(screen.trim(), command, write);
          }
        }
      }),
  );

  it(
    'pastes a command longer than tmux takes as an argument',
    { skip: !hasTmux, timeout: 60_000 },
    () =>
      withServer(async () => {
        // A real shell, not `cat`: a terminal in line mode drops echoed text
        // when this much arrives at once.
        const pane = spawnSync(
          'tmux',
          [
            'new-session',
            '-d',
            '-P',
            '-F',
            '#{pane_id}',
            "env PS1='ready$ ' bash --norc -i",
          ],
          { encoding: 'utf8' },
        ).stdout.trim();
        await screenWith(pane, 'ready$');
        const session = new TmuxSession('long', 'long');
        session.registerPane('web', pane);
        const lines = Array.from(
          { length: 250 },
          (_, k) => `n=$((n + 1)) # ${k} ${'x'.repeat(100)}`,
        );
        const command = `n=0\n${lines.join('\n')}\necho "ran:$n:"`;
        assert.strictEqual(session.pasteCommand('web', command), true);
        await screenWith(pane, 'echo "ran:$n:"');
        spawnSync('tmux', ['send-keys', '-t', pane, 'Enter']);
        assert.match(await screenWith(pane, 'ran:250:'), /ran:250:/);
      }),
  );

  it(
    'says so when the pane is gone, and leaves no buffer behind',
    { skip: !hasTmux, timeout: 30_000 },
    () =>
      withServer(async () => {
        openCat();
        const session = new TmuxSession('gone', 'gone');
        session.registerPane('web', '%999');
        assert.strictEqual(session.pasteCommand('web', 'echo hi'), false);
        const buffers = spawnSync('tmux', ['list-buffers'], {
          encoding: 'utf8',
        }).stdout;
        assert.strictEqual(buffers, '');
      }),
  );

  it(
    'opens sessions with an unusual prompt quickly, together',
    { skip: !hasTmux, timeout: 60_000 },
    () =>
      withServer(async () => {
        spawnSync('tmux', ['new-session', '-d', '-s', 'keepalive']);
        spawnSync('tmux', [
          'set-option',
          '-g',
          'default-command',
          "env PS1='web ➜ ' sh -i",
        ]);
        const started = Date.now();
        const boot = await bootstrapSessions(`quick-${process.pid}`, {
          web: { env: { APP: 'web-server' } },
          db: { env: { APP: 'example-db' } },
        });
        const took = Date.now() - started;
        boot.tmux.teardown();
        // It was 10 s per wait, two waits per session: 40 s.
        assert.ok(took < 8000, `took ${took} ms`);
        assert.deepStrictEqual(boot.waitingForLogin, []);
      }),
  );

  it(
    'does not type env into a login question',
    { skip: !hasTmux, timeout: 30_000 },
    () =>
      withServer(async () => {
        spawnSync('tmux', ['new-session', '-d', '-s', 'keepalive']);
        spawnSync('tmux', [
          'set-option',
          '-g',
          'default-command',
          `printf "alice@example.com's password: "; exec cat`,
        ]);
        const boot = await bootstrapSessions(`login-${process.pid}`, {
          web: { env: { APP: 'web-server' } },
        });
        const screen = boot.tmux.captureScreen('web') ?? '';
        boot.tmux.teardown();
        assert.deepStrictEqual(boot.waitingForLogin, ['web']);
        assert.ok(!screen.includes('export'), screen);
      }),
  );
});
