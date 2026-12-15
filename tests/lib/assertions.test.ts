import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  assertOutput,
  assertOutputDetailed,
  cleanTerminalOutput,
  commandEchoedIn,
  renderExpectDescription,
  renderExpectParts,
  sliceFromLastCommandEcho,
  sliceFromPaneLine,
  stripCommandEcho,
  stripControlChars,
  stripTrailingPrompt,
} from '../../src/lib/assertions';
import { SessionState } from '../../src/lib/session-state';

describe('assertOutput (issue #12)', () => {
  it('contains - passes when output includes substring', () => {
    const r = assertOutput('pod web-0 Running', { contains: 'Running' });
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'contains');
  });

  it('contains - fails when output does not include substring', () => {
    const r = assertOutput('pod web-0 Pending', { contains: 'Running' });
    assert.strictEqual(r.pass, false);
  });

  it('not_contains - passes when substring absent', () => {
    const r = assertOutput('all pods healthy', { not_contains: 'Error' });
    assert.strictEqual(r.pass, true);
  });

  it('not_contains - fails when substring present', () => {
    const r = assertOutput('Error: pod crashlooping', {
      not_contains: 'Error',
    });
    assert.strictEqual(r.pass, false);
  });

  it('equals - passes on exact match (trimmed)', () => {
    const r = assertOutput('  healthy  ', { equals: 'healthy' });
    assert.strictEqual(r.pass, true);
  });

  it('equals - fails on mismatch', () => {
    const r = assertOutput('unhealthy', { equals: 'healthy' });
    assert.strictEqual(r.pass, false);
  });

  it('matches - passes on regex match', () => {
    const r = assertOutput('sha256:abc123def', { matches: 'sha256:[a-f0-9]+' });
    assert.strictEqual(r.pass, true);
  });

  it('matches - fails when regex does not match', () => {
    const r = assertOutput('no hash here', { matches: 'sha256:[a-f0-9]+' });
    assert.strictEqual(r.pass, false);
  });

  it('not_empty - passes on non-empty output', () => {
    const r = assertOutput('something', { not_empty: true });
    assert.strictEqual(r.pass, true);
  });

  it('not_empty: false is no check (it used to check the same as true)', () => {
    assert.strictEqual(assertOutput('', { not_empty: false }).pass, true);
    const detailed = assertOutputDetailed('', {
      not_empty: false,
      contains: '',
    });
    assert.deepStrictEqual(
      detailed.checks.map((c) => c.type),
      ['contains'],
    );
  });

  it('not_empty - fails on empty output', () => {
    const r = assertOutput('   ', { not_empty: true });
    assert.strictEqual(r.pass, false);
  });

  it('any_line_contains - passes when at least one line matches', () => {
    const r = assertOutput('line1\nRunning\nline3', {
      any_line_contains: 'Running',
    });
    assert.strictEqual(r.pass, true);
  });

  it('any_line_contains - fails when no line matches', () => {
    const r = assertOutput('line1\nline2\nline3', {
      any_line_contains: 'Running',
    });
    assert.strictEqual(r.pass, false);
  });

  it('no_line_contains - passes when no line has the substring', () => {
    const r = assertOutput('line1\nline2\nline3', {
      no_line_contains: 'Error',
    });
    assert.strictEqual(r.pass, true);
  });

  it('no_line_contains - fails when a line has the substring', () => {
    const r = assertOutput('line1\nError: crash\nline3', {
      no_line_contains: 'Error',
    });
    assert.strictEqual(r.pass, false);
  });

  it('line_count - passes on exact count', () => {
    const r = assertOutput('a\nb\nc', { line_count: 3 });
    assert.strictEqual(r.pass, true);
  });

  it('line_count - fails on wrong count', () => {
    const r = assertOutput('a\nb', { line_count: 3 });
    assert.strictEqual(r.pass, false);
  });

  it('line_count_gte - passes when count is sufficient', () => {
    const r = assertOutput('a\nb\nc\nd', { line_count_gte: 3 });
    assert.strictEqual(r.pass, true);
  });

  it('line_count_gte - fails when count too low', () => {
    const r = assertOutput('a\nb', { line_count_gte: 3 });
    assert.strictEqual(r.pass, false);
  });

  it('numeric_gte - passes when first number meets threshold', () => {
    const r = assertOutput('replicas: 5', { numeric_gte: 3 });
    assert.strictEqual(r.pass, true);
  });

  it('numeric_gte - fails when first number below threshold', () => {
    const r = assertOutput('replicas: 1', { numeric_gte: 3 });
    assert.strictEqual(r.pass, false);
  });

  it('jsonpath - evaluates $.status equals', () => {
    const r = assertOutput('{"status":"Running","ready":true}', {
      jsonpath: '$.status',
      equals: 'Running',
    });
    assert.strictEqual(r.pass, true);
  });

  it('jsonpath - fails on wrong value', () => {
    const r = assertOutput('{"status":"Pending"}', {
      jsonpath: '$.status',
      equals: 'Running',
    });
    assert.strictEqual(r.pass, false);
  });

  it('shorthand string is treated as contains', () => {
    const r = assertOutput('pod Running', 'Running');
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'contains');
  });

  it('all_lines_match - passes when every non-empty line matches pattern', () => {
    const r = assertOutput('Running\nReady\nRunning', {
      all_lines_match: 'Running|Ready',
    });
    assert.strictEqual(r.pass, true);
  });

  it('all_lines_match - fails when a line does not match', () => {
    const r = assertOutput('Running\nFailed\nRunning', {
      all_lines_match: 'Running',
    });
    assert.strictEqual(r.pass, false);
  });

  it('any_line_matches - passes when at least one line matches the regex', () => {
    const r = assertOutput('starting\npod/web-12 ready\ndone', {
      any_line_matches: '^pod/web-[0-9]+',
    });
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'any_line_matches');
  });

  it('any_line_matches - fails when no line matches the regex', () => {
    const r = assertOutput('starting\nfinished\ndone', {
      any_line_matches: '^pod/web-[0-9]+',
    });
    assert.strictEqual(r.pass, false);
  });

  it('any_line_matches - ignores empty lines', () => {
    const r = assertOutput('\n\nERROR 42\n\n', { any_line_matches: 'ERROR' });
    assert.strictEqual(r.pass, true);
  });

  it('no_line_matches - passes when no line matches the regex', () => {
    const r = assertOutput('all good\nstill good', {
      no_line_matches: 'ERROR|FATAL',
    });
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'no_line_matches');
  });

  it('no_line_matches - fails when a line matches the regex', () => {
    const r = assertOutput('all good\nFATAL: boom', {
      no_line_matches: 'ERROR|FATAL',
    });
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.needle, 'ERROR|FATAL');
  });

  it('any_line_matches with invalid regex fails the check instead of throwing', () => {
    const r = assertOutput('line1\nline2', { any_line_matches: '[bad' });
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'any_line_matches');
    assert.ok(r.expected.includes('invalid pattern'));
  });

  it('no_line_matches with invalid regex fails the check instead of throwing', () => {
    const r = assertOutput('line1\nline2', { no_line_matches: '[bad' });
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'no_line_matches');
    assert.ok(r.expected.includes('invalid pattern'));
  });

  it('result includes actual and expected fields', () => {
    const r = assertOutput('Running', { equals: 'Stopped' });
    assert.ok('actual' in r, 'should have actual');
    assert.ok('expected' in r, 'should have expected');
    assert.ok('type' in r, 'should have type');
  });
});

describe('SessionState (issue #12)', () => {
  it('captures and retrieves values', () => {
    const state = new SessionState();
    state.capture('IMAGE_ID', 'abc123');
    assert.strictEqual(state.get('IMAGE_ID'), 'abc123');
  });

  it('interpolates ${VAR} in strings', () => {
    const state = new SessionState();
    state.capture('IMAGE_ID', 'sha256:abc');
    const result = state.interpolate('contains: ${IMAGE_ID}');
    assert.strictEqual(result, 'contains: sha256:abc');
  });

  it('throws on undefined ${VAR}', () => {
    const state = new SessionState();
    assert.throws(() => state.interpolate('value is ${MISSING}'), /MISSING/);
  });

  it('multiple vars interpolated in single string', () => {
    const state = new SessionState();
    state.capture('A', 'hello');
    state.capture('B', 'world');
    const result = state.interpolate('${A} ${B}');
    assert.strictEqual(result, 'hello world');
  });

  it('interpolates bare $VAR when captured', () => {
    const state = new SessionState();
    state.capture('APP_VERSION', '1.2.3');
    const result = state.interpolate('$APP_VERSION');
    assert.strictEqual(result, '1.2.3');
  });

  it('leaves bare $VAR untouched when not captured (for shell expansion)', () => {
    const state = new SessionState();
    const result = state.interpolate('$HOME and $USER');
    assert.strictEqual(result, '$HOME and $USER');
  });

  it('leaves shell parameter expansions like ${X:?} untouched instead of throwing', () => {
    const state = new SessionState();
    state.capture('IMAGE_ID', 'sha256:abc');
    const result = state.interpolate(
      'push ${IMAGE_ID} || echo "${ERR:?failed}"',
    );
    assert.strictEqual(result, 'push sha256:abc || echo "${ERR:?failed}"');
  });

  it('resolves bare $VAR in expect equals while leaving unknown shell vars', () => {
    const state = new SessionState();
    state.capture('STATUS', 'Running');
    const result = state.interpolate('$STATUS vs $SHELL_VAR');
    assert.strictEqual(result, 'Running vs $SHELL_VAR');
  });

  it('resolves mixed ${VAR} and $VAR in same string', () => {
    const state = new SessionState();
    state.capture('A', 'alpha');
    state.capture('B', 'beta');
    const result = state.interpolate('${A} and $B');
    assert.strictEqual(result, 'alpha and beta');
  });

  it('extractCapture with pattern and group', () => {
    const state = new SessionState();
    state.extractCapture('ID', 'Successfully built abc123def', {
      pattern: 'Successfully built ([a-f0-9]+)',
      group: 1,
    });
    assert.strictEqual(state.get('ID'), 'abc123def');
  });

  it('extractCapture with line: last', () => {
    const state = new SessionState();
    state.extractCapture('LAST', 'line1\nline2\nlastline', { line: 'last' });
    assert.strictEqual(state.get('LAST'), 'lastline');
  });

  it('extractCapture with line: first', () => {
    const state = new SessionState();
    state.extractCapture('FIRST', 'firstline\nline2\nline3', { line: 'first' });
    assert.strictEqual(state.get('FIRST'), 'firstline');
  });
});

describe('assertOutput — array expect (AND semantics)', () => {
  it('passes when all checks pass', () => {
    const r = assertOutput('Running pods: 5', [
      { contains: 'Running' },
      { not_contains: 'Error' },
    ]);
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'all');
  });

  it('fails fast on first failing check and reports its type', () => {
    const r = assertOutput('Running pods: 1', [
      { contains: 'Running' },
      { numeric_gte: 3 },
    ]);
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'numeric_gte');
  });

  it('fails on second check when first passes', () => {
    const r = assertOutput('healthy\nerror detected', [
      { contains: 'healthy' },
      { not_contains: 'error' },
    ]);
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'not_contains');
  });

  it('allows multiple contains checks', () => {
    const r = assertOutput('pod Running\nservice Ready', [
      { contains: 'Running' },
      { contains: 'Ready' },
    ]);
    assert.strictEqual(r.pass, true);
  });

  it('fails when one of multiple contains checks fails', () => {
    const r = assertOutput('pod Running', [
      { contains: 'Running' },
      { contains: 'Ready' },
    ]);
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'contains');
  });
});

describe('renderExpectDescription — array expect', () => {
  it('joins multiple descriptions with semicolons', () => {
    const desc = renderExpectDescription([
      { contains: 'Running' },
      { not_contains: 'Error' },
      { line_count_gte: 3 },
    ]);
    assert.strictEqual(
      desc,
      'contains: Running; does not contain: Error; at least 3 line(s)',
    );
  });

  it('filters out empty descriptions', () => {
    const desc = renderExpectDescription([{ contains: 'ok' }, {} as any]);
    assert.strictEqual(desc, 'contains: ok');
  });

  it('returns empty string for empty array', () => {
    const desc = renderExpectDescription([]);
    assert.strictEqual(desc, '');
  });
});

describe('renderExpectParts — expect.retry', () => {
  it('renders a retry line with a while guard', () => {
    const parts = renderExpectParts({
      contains: 'NLB_SWITCH_OK=true',
      retry: {
        interval: '30s',
        max: 6,
        while: 'draining|NLB_SWITCH_OK=false',
      },
    });
    assert.deepStrictEqual(parts, [
      'contains: NLB_SWITCH_OK=true',
      'retry up to 6× every 30s while "draining|NLB_SWITCH_OK=false"',
    ]);
  });

  it('renders a retry line without a while guard', () => {
    const parts = renderExpectParts({
      contains: 'ready',
      retry: { interval: '5s', max: 3 },
    });
    assert.deepStrictEqual(parts, [
      'contains: ready',
      'retry up to 3× every 5s',
    ]);
  });

  it('leaves a plain expect (no retry) unchanged', () => {
    const parts = renderExpectParts({ contains: 'ready' });
    assert.deepStrictEqual(parts, ['contains: ready']);
  });

  it('renderExpectDescription includes the retry criterion', () => {
    const desc = renderExpectDescription({
      contains: 'ok',
      retry: { interval: '2m', max: 4, while: 'timeout' },
    });
    assert.strictEqual(
      desc,
      'contains: ok; retry up to 4× every 2m while "timeout"',
    );
  });
});

describe('assertOutput — equals_captured fallback (bug fix)', () => {
  it('returns pass:false when equals_captured key was not resolved', () => {
    const result = assertOutput('some output', {
      equals_captured: 'missing_var',
    });
    assert.strictEqual(result.pass, false);
    assert.strictEqual(result.type, 'equals_captured');
    assert.ok(
      result.expected.includes('missing_var'),
      'expected message should name the missing variable',
    );
  });

  it('returns pass:false regardless of actual output content', () => {
    const result = assertOutput('', { equals_captured: 'unset_capture' });
    assert.strictEqual(result.pass, false);
  });
});

describe('numeric expect values (variable substitution can resolve "${VAR}" to a number)', () => {
  // ${VAR} substitution preserves type for bare single-variable strings, so
  // `expect: "${EXPECTED_COUNT}"` with EXPECTED_COUNT: 0 resolves to the
  // literal number 0 — which must not be treated as "no expect" (falsy).
  it('renderExpectParts treats a numeric expect as the string shorthand', () => {
    assert.deepStrictEqual(renderExpectParts(0), ['0']);
    assert.deepStrictEqual(renderExpectParts(3), ['3']);
  });

  it('renderExpectParts treats a boolean expect as the string shorthand', () => {
    assert.deepStrictEqual(renderExpectParts(false), ['false']);
  });

  it('renderExpectParts still returns [] for undefined/null', () => {
    assert.deepStrictEqual(renderExpectParts(undefined), []);
    assert.deepStrictEqual(renderExpectParts(null as any), []);
  });

  it('assertOutput treats a numeric expect as a "contains" check', () => {
    const pass = assertOutput('replicas: 0', 0 as any);
    assert.strictEqual(pass.pass, true);
    assert.strictEqual(pass.type, 'contains');

    const fail = assertOutput('replicas: 5', 0 as any);
    assert.strictEqual(fail.pass, false);
  });

  it('assertOutput treats a boolean expect as a "contains" check', () => {
    const result = assertOutput('healthy: true', true as any);
    assert.strictEqual(result.pass, true);
    assert.strictEqual(result.type, 'contains');
  });
});

describe('assertOutput — invalid user-supplied regex (security hardening)', () => {
  it('matches with invalid regex fails the check instead of throwing', () => {
    const r = assertOutput('some output', { matches: '(unclosed' });
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'matches');
    assert.ok(r.expected.includes('invalid pattern'));
  });

  it('all_lines_match with invalid regex fails the check instead of throwing', () => {
    const r = assertOutput('line1\nline2', { all_lines_match: '[bad' });
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'all_lines_match');
    assert.ok(r.expected.includes('invalid pattern'));
  });
});

describe('SessionState.extractCapture — invalid pattern (security hardening)', () => {
  it('skips the capture instead of throwing on invalid regex', () => {
    const state = new SessionState();
    state.extractCapture('BAD', 'output text', { pattern: '(unclosed' });
    assert.strictEqual(state.get('BAD'), undefined);
  });
});

describe('cleanTerminalOutput — raw tmux pipe-pane capture normalization', () => {
  it('drops NUL, SI, charset-select and keypad escapes (plain text only)', () => {
    const e = '\u001b';
    assert.strictEqual(
      cleanTerminalOutput(`ok\u0000 ${e}(B\u000fdone`),
      'ok done',
    );
    assert.strictEqual(cleanTerminalOutput(`${e}=${e}7x${e}8`), 'x');
    assert.strictEqual(cleanTerminalOutput(`${e}P1$r0m${e}\\x`), 'x');
    assert.strictEqual(cleanTerminalOutput('a\u007f\u0085b\tc'), 'ab\tc');
  });

  it('applies backspaces like the terminal (readline erase)', () => {
    assert.strictEqual(cleanTerminalOutput('ab\b \bc'), 'ac');
  });

  it('strips ANSI color codes wrapped around expected text', () => {
    const raw = '\u001b[32msuccessfully rolled out\u001b[0m';
    assert.strictEqual(cleanTerminalOutput(raw), 'successfully rolled out');
  });

  it('strips color codes embedded INSIDE the expected substring', () => {
    // kubectl/grep often colorize part of a line — contains: "pod Running"
    // must still match
    const raw = 'pod \u001b[1;32mRunning\u001b[0m';
    const cleaned = cleanTerminalOutput(raw);
    assert.strictEqual(cleaned, 'pod Running');
    assert.strictEqual(
      assertOutput(cleaned, { contains: 'pod Running' }).pass,
      true,
    );
  });

  it('normalizes \\r\\n line endings so equals/line checks work', () => {
    const raw = 'line one\r\nline two\r\n';
    assert.strictEqual(cleanTerminalOutput(raw), 'line one\nline two\n');
    assert.strictEqual(
      assertOutput(cleanTerminalOutput(raw), { equals: 'line one\nline two' })
        .pass,
      true,
    );
  });

  it('resolves carriage-return overwrites (progress bars)', () => {
    const raw = 'progress 10%\rprogress 50%\rprogress 100%';
    assert.strictEqual(cleanTerminalOutput(raw), 'progress 100%');
  });

  it('strips OSC title sequences', () => {
    const raw = '\u001b]0;my-terminal-title\u0007actual output';
    assert.strictEqual(cleanTerminalOutput(raw), 'actual output');
  });

  it('leaves plain text untouched', () => {
    const raw = 'deployment.apps/web created\npod/web-0 Running';
    assert.strictEqual(cleanTerminalOutput(raw), raw);
  });
});

describe('stripCommandEcho — drop the echoed command from a pane capture', () => {
  const command = [
    'aws ec2 describe-instances --no-cli-pager --region us-east-1 \\',
    '  --filters "Name=tag:Name,Values=web-server-1" "Name=instance-state-name,Values=stopped" \\',
    "  --query 'Reservations[].Instances[].{Name:Tags[?Key==`Name`].Value|[0],State:State.Name,InstanceId:InstanceId}' | jq",
  ].join('\n');

  it('returns output unchanged when no command is given', () => {
    const out = 'pod/web-0 Running\npod/web-1 Running';
    assert.strictEqual(stripCommandEcho(out), out);
    assert.strictEqual(stripCommandEcho(out, ''), out);
    assert.strictEqual(stripCommandEcho(out, '   \n  '), out);
  });

  it('strips the prompt-prefixed multi-line command, keeping the output', () => {
    const captured = [
      `[demo|user@host]$ ${command.split('\n')[0]}`,
      command.split('\n')[1],
      command.split('\n')[2],
      '',
      '{',
      '  "State": "stopped"',
      '}',
    ].join('\n');
    const stripped = stripCommandEcho(captured, command);
    assert.ok(!stripped.includes('describe-instances'), 'echo removed');
    assert.ok(stripped.includes('"State": "stopped"'), 'output kept');
  });

  it('skips redraw-duplicated echoes by matching the LAST command block', () => {
    const echo = `[demo|user@host]$ ${command.split('\n')[0]}\n${command
      .split('\n')
      .slice(1)
      .join('\n')}`;
    // The command block appears twice (readline/SSH redraw), then the output.
    const captured = [echo, echo, '', '{', '  "State": "stopped"', '}'].join(
      '\n',
    );
    const stripped = stripCommandEcho(captured, command);
    assert.ok(!stripped.includes('describe-instances'), 'both echoes removed');
    assert.ok(stripped.includes('"State": "stopped"'), 'output kept');
  });

  it('strips a single-line command echoed after the prompt', () => {
    const captured = 'user@host:~$ kubectl get pods\npod/web-0 Running';
    assert.strictEqual(
      stripCommandEcho(captured, 'kubectl get pods'),
      'pod/web-0 Running',
    );
  });

  it('returns output unchanged when the command is not found (safe fallback)', () => {
    const out = 'pod/web-0 Running\npod/web-1 Running';
    assert.strictEqual(stripCommandEcho(out, 'kubectl get svc'), out);
  });

  it('keeps a result line that merely ends with a short command', () => {
    // The echo precedes its output, so anchor on the FIRST occurrence. A result
    // line ending with the command (`file1.ls` ends with `ls`) must NOT be
    // mistaken for the echo and dropped.
    const captured = 'user@host:~$ ls\nfile1.ls\nfile2.txt';
    const stripped = stripCommandEcho(captured, 'ls');
    assert.strictEqual(stripped, 'file1.ls\nfile2.txt');
    assert.strictEqual(
      assertOutput(stripped, { contains: 'file1.ls' }).pass,
      true,
    );
  });
});

describe('assertOutputDetailed — no short-circuit', () => {
  it('returns a check for every active field on a single ExpectConfig', () => {
    const detailed = assertOutputDetailed('Running pods: 1', {
      contains: 'Running',
      numeric_gte: 3,
    });
    assert.strictEqual(detailed.checks.length, 2);
    assert.strictEqual(detailed.checks[0].type, 'contains');
    assert.strictEqual(detailed.checks[0].pass, true);
    assert.strictEqual(detailed.checks[1].type, 'numeric_gte');
    assert.strictEqual(detailed.checks[1].pass, false);
    // overall pass = every check passes
    assert.strictEqual(detailed.pass, false);
  });

  it('pass is true only when every check passes', () => {
    const detailed = assertOutputDetailed('Running pods: 5', {
      contains: 'Running',
      numeric_gte: 3,
    });
    assert.strictEqual(detailed.checks.length, 2);
    assert.ok(detailed.checks.every((c) => c.pass));
    assert.strictEqual(detailed.pass, true);
  });

  it('flattens all elements of an array expect into a single checks list', () => {
    const detailed = assertOutputDetailed('pod web-0 Running', [
      { contains: 'Running' },
      { numeric_gte: 3 },
      { not_contains: 'Error' },
    ]);
    assert.strictEqual(detailed.checks.length, 3);
    assert.deepStrictEqual(
      detailed.checks.map((c) => c.type),
      ['contains', 'numeric_gte', 'not_contains'],
    );
    // contains passes, numeric_gte fails (no number found), not_contains passes
    assert.strictEqual(detailed.checks[0].pass, true);
    assert.strictEqual(detailed.checks[1].pass, false);
    assert.strictEqual(detailed.checks[2].pass, true);
    assert.strictEqual(detailed.pass, false);
  });

  it('does NOT short-circuit — evaluates every check even after an early failure', () => {
    const detailed = assertOutputDetailed('nope', [
      { contains: 'Running' },
      { contains: 'Ready' },
      { not_contains: 'nope' },
    ]);
    assert.strictEqual(detailed.checks.length, 3);
    assert.ok(detailed.checks.every((c) => !c.pass));
  });

  it('delegates string shorthand the same way assertOutput does', () => {
    const detailed = assertOutputDetailed('pod Running', 'Running');
    assert.strictEqual(detailed.checks.length, 1);
    assert.strictEqual(detailed.checks[0].type, 'contains');
    assert.strictEqual(detailed.pass, true);
  });

  it('delegates primitive shorthand the same way assertOutput does', () => {
    const detailed = assertOutputDetailed('replicas: 3', 3);
    assert.strictEqual(detailed.checks.length, 1);
    assert.strictEqual(detailed.checks[0].type, 'contains');
    assert.strictEqual(detailed.pass, true);
  });

  it('returns pass=true with zero checks when expect has no active fields', () => {
    const detailed = assertOutputDetailed('anything', {});
    assert.strictEqual(detailed.checks.length, 0);
    assert.strictEqual(detailed.pass, true);
  });

  it('actual is the trimmed output', () => {
    const detailed = assertOutputDetailed('  pod Running  \n', {
      contains: 'Running',
    });
    assert.strictEqual(detailed.actual, 'pod Running');
  });
});

describe('assertOutput still short-circuits on array expect', () => {
  it('stops at the first failing check and does not evaluate later checks', () => {
    // numeric_gte would fail too (no number in output), but assertOutput
    // should report the FIRST failure (contains) and stop there.
    const r = assertOutput('nope', [
      { contains: 'Running' },
      { numeric_gte: 3 },
    ]);
    assert.strictEqual(r.pass, false);
    assert.strictEqual(r.type, 'contains');
  });

  it('still returns "all" with all checks passed when every check passes', () => {
    const r = assertOutput('Running pods: 5', [
      { contains: 'Running' },
      { numeric_gte: 3 },
    ]);
    assert.strictEqual(r.pass, true);
    assert.strictEqual(r.type, 'all');
  });
});

describe('stripTrailingPrompt — drop the shell prompt after the output', () => {
  it('removes the exact pane prompt from the unterminated last line', () => {
    assert.strictEqual(
      stripTrailingPrompt('a\nb\nroot@vm:/srv# ', 'root@vm:/srv# '),
      'a\nb',
    );
  });

  it('keeps output that lacked a trailing newline (printf abc)', () => {
    assert.strictEqual(
      stripTrailingPrompt('abcroot@vm:/srv# ', 'root@vm:/srv# '),
      'abc',
    );
  });

  it('leaves a newline-terminated capture alone (no prompt captured yet)', () => {
    assert.strictEqual(stripTrailingPrompt('a\nb\n', 'x$ '), 'a\nb\n');
    assert.strictEqual(stripTrailingPrompt('a\nb\n'), 'a\nb\n');
  });

  it('does not strip a last line that is not the pane prompt', () => {
    assert.strictEqual(
      stripTrailingPrompt('a\nstill running', 'root@vm:/srv# '),
      'a\nstill running',
    );
  });

  it('falls back to prompt sigils when the pane prompt is unknown', () => {
    for (const prompt of ['user@host:~$ ', 'root# ', 'host% ', '❯ ', '> ']) {
      assert.strictEqual(stripTrailingPrompt(`a\nb\n${prompt}`), 'a\nb');
    }
    assert.strictEqual(
      stripTrailingPrompt('a\nprogress 40'),
      'a\nprogress 40',
      'no sigil → kept',
    );
  });

  it('treats an empty pane prompt as unknown', () => {
    assert.strictEqual(stripTrailingPrompt('a\nb\n$ ', '   '), 'a\nb');
  });
});

describe('stripControlChars', () => {
  it('keeps LF/TAB/CR, drops other C0, DEL and C1', () => {
    assert.strictEqual(
      stripControlChars('a\u0000b\n\tc\r\u007f\u009bd'),
      'ab\n\tc\rd',
    );
  });
});

// The stray-Enter guard: only this step's command echoed in the pane counts as
// "it ran". An earlier command still printing is not proof.
describe('commandEchoedIn', () => {
  it('true when the command was typed or pasted (colors, spacing, CRLF)', () => {
    const raw =
      '\x1b[32m$\x1b[0m kubectl  rollout restart web-server\r\nrestarted\r\n';
    assert.ok(commandEchoedIn(raw, 'kubectl rollout restart web-server'));
    assert.ok(commandEchoedIn('$ echo a \\\r\n> b\r\n', 'echo a \\\n  b'));
  });

  it('false for other output, an empty pane or an empty command', () => {
    assert.ok(!commandEchoedIn('tick 4\r\ntick 5\r\n', 'echo SCALED'));
    assert.ok(!commandEchoedIn('', 'echo SCALED'));
    assert.ok(!commandEchoedIn('echo SCALED', '  \n'));
  });
});

describe('sliceFromLastCommandEcho — scrollback fallback for a lost pipe', () => {
  const screen = [
    '$ echo MARK',
    'old MARK',
    '$ ls',
    'a b',
    '$ echo MARK',
    'MARK',
    '$ ',
  ].join('\n');

  it('starts at the LAST echo of the command', () => {
    assert.strictEqual(
      sliceFromLastCommandEcho(screen, 'echo MARK'),
      '$ echo MARK\nMARK\n$ ',
    );
  });

  it('is undefined without a command or when it was never run', () => {
    assert.strictEqual(sliceFromLastCommandEcho(screen), undefined);
    assert.strictEqual(
      sliceFromLastCommandEcho(screen, 'kubectl get pods'),
      undefined,
    );
  });
});

describe('sliceFromPaneLine — paste-anchored scrollback slice for a lost pipe', () => {
  // A `-S -N` scrollback capture whose first row is pane-absolute line 40
  // (baseLine). The command was [p]asted at absolute line 44; a previous
  // attempt of the same command sits at 42-43 and must be excluded — the
  // failure seen in a real run, where stale output of an earlier run
  // tripped `not_contains` on the fresh output.
  const history = [
    'older scrollback',
    'still older',
    '$ aws route53 list-resource-record-sets',
    'stale env row carrying the old CNAME',
    '$ aws route53 list-resource-record-sets',
    'live env row',
    '$ ',
  ].join('\n');

  it('starts at the absolute paste line, excluding earlier attempts', () => {
    assert.strictEqual(
      sliceFromPaneLine(history, 44, 40),
      '$ aws route53 list-resource-record-sets\nlive env row\n$ ',
    );
  });

  it('anchors on the first captured row (baseLine itself)', () => {
    assert.strictEqual(sliceFromPaneLine(history, 40, 40), history);
  });

  it('is undefined when the anchor fell outside the captured window', () => {
    // scrolled off the top (before baseLine) / beyond the last row
    assert.strictEqual(sliceFromPaneLine(history, 39, 40), undefined);
    assert.strictEqual(sliceFromPaneLine(history, 99, 40), undefined);
  });

  it('is undefined without a usable anchor line', () => {
    assert.strictEqual(sliceFromPaneLine(history, undefined, 40), undefined);
    assert.strictEqual(sliceFromPaneLine(history, Number.NaN, 40), undefined);
  });

  it('slices from line 0 when the capture base is unknown', () => {
    assert.strictEqual(
      sliceFromPaneLine(history, 4, undefined),
      '$ aws route53 list-resource-record-sets\nlive env row\n$ ',
    );
  });

  const cmd = 'aws route53 list-resource-record-sets';

  it('keeps the anchor when its row echoes the command', () => {
    assert.strictEqual(
      sliceFromPaneLine(history, 44, 40, cmd),
      '$ aws route53 list-resource-record-sets\nlive env row\n$ ',
    );
  });

  it('walks back to the nearest echo when a full scrollback shifted the anchor', () => {
    // history-limit reached: history_size stayed put while lines dropped off,
    // so the recorded line now points at the output, below the live echo
    // (seen in real tmux: the slice began at `39`, `40`, `$ `). The nearest
    // earlier echo is the live one, never the stale attempt above it.
    assert.strictEqual(
      sliceFromPaneLine(history, 46, 40, cmd),
      '$ aws route53 list-resource-record-sets\nlive env row\n$ ',
    );
  });

  it('is undefined when no echo is at or before the anchor', () => {
    assert.strictEqual(sliceFromPaneLine(history, 41, 40, cmd), undefined);
  });
});
