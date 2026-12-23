import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const home = realpathSync(mkdtempSync(join(tmpdir(), 'replay-cli-')));
after(() => rmSync(home, { recursive: true, force: true }));

function cli(args: string[], input?: string) {
  const r = spawnSync('node_modules/.bin/tsx', ['src/cli/index.ts', ...args], {
    encoding: 'utf8',
    timeout: 30_000,
    input,
    env: { ...process.env, HOME: home, TMUX: '' },
  });
  return { out: r.stdout ?? '', err: r.stderr ?? '', status: r.status };
}

const HEAD = `name: Replay demo
version: 1.0.0
description: d
environments:
  - name: staging
    description: s
    variables: {APP: web-server}
  - name: production
    description: p
    variables: {APP: web-server}
steps:
`;

let n = 0;
/** An operation file and the log of a run of it. */
function recorded(
  steps: string,
  events: Array<Record<string, unknown>>,
  start: Record<string, unknown> = {},
): { op: string; dir: string } {
  n += 1;
  const id = `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const base = join(home, `case-${n}`);
  const dir = join(base, '.samaritan-runs', id);
  mkdirSync(dir, { recursive: true });
  const op = join(base, 'op.yaml');
  writeFileSync(op, HEAD + steps);
  const all = [
    {
      type: 'session_start',
      op,
      operation: 'Replay demo',
      environment: 'staging',
      var_overrides: {},
      ...start,
    },
    ...events,
  ];
  writeFileSync(
    join(dir, 'events.jsonl'),
    all
      .map((e) =>
        JSON.stringify({ ts: '2026-01-01T00:00:00Z', session_id: id, ...e }),
      )
      .join('\n'),
  );
  return { op, dir };
}

const oneStep = (expect: string, command = 'echo ready') =>
  `  - name: Check\n    type: manual\n    command: ${command}\n    expect: ${expect}\n`;
const checkRun = (output: string, command = 'echo ready') => [
  { type: 'step_start', step: 0, name: 'Check' },
  { type: 'command_displayed', step: 0, command },
  { type: 'assert_result', step: 0, pass: false, output, checks: [] },
  { type: 'step_complete', step: 0 },
];
const STEPS = { steps: [{ label: '1', name: 'Check' }] };

describe('run --mock --from-run', () => {
  it('judges the edited expect on the recorded output, exit 0 / 1', () => {
    const good = recorded(
      oneStep("{any_line_matches: 'at 2026-01-01T'}"),
      checkRun('ready at 2026-01-01T00:00:00Z'),
      STEPS,
    );
    // No operation argument: the file the run recorded.
    const ok = cli(['run', '--mock', '--from-run', good.dir]);
    assert.strictEqual(ok.status, 0, ok.err);
    assert.match(ok.out, /✅ Step 1: Check/);
    assert.match(ok.out, /1 passed, 0 failed, 0 skipped/);
    assert.deepStrictEqual(readdirSync(good.dir), ['events.jsonl']);

    const bad = recorded(
      oneStep("{any_line_matches: 'at 2026-01-01$'}"),
      checkRun('ready at 2026-01-01T00:00:00Z'),
      STEPS,
    );
    const fail = cli(['run', bad.op, '--mock', '--from-run', bad.dir]);
    assert.strictEqual(fail.status, 1);
    assert.match(fail.out, /missing: at 2026-01-01\$/);
  });

  it('uses the --var values of the run; --var here wins', () => {
    const r = recorded(
      oneStep(`{contains: '\${APP} ready'}`, `'echo \${APP} ready'`),
      checkRun('api-gateway ready', 'echo api-gateway ready'),
      { ...STEPS, var_overrides: { APP: 'api-gateway' } },
    );
    const same = cli(['run', '--mock', '--from-run', r.dir]);
    assert.strictEqual(same.status, 0, same.out);
    assert.doesNotMatch(same.out, /command changed/);
    const other = cli([
      'run',
      '--mock',
      '--from-run',
      r.dir,
      '--var',
      'APP=cache',
    ]);
    assert.strictEqual(other.status, 1);
    assert.match(other.out, /the command changed since this output/);
  });

  it('says when an old log does not tell the --var values', () => {
    const r = recorded(oneStep('{contains: ready}'), checkRun('ready'), {
      ...STEPS,
      var_overrides: undefined,
    });
    const res = cli(['run', '--mock', '--from-run', r.dir]);
    assert.match(res.out, /does not record --var values/);
  });

  it('refuses another environment or group, and --from-run without --mock', () => {
    const r = recorded(oneStep('{contains: ready}'), checkRun('ready'), STEPS);
    const env = cli([
      'run',
      '--mock',
      '--from-run',
      r.dir,
      '--env',
      'production',
    ]);
    assert.strictEqual(env.status, 1);
    assert.match(env.err, /for environment 'staging', not 'production'/);
    const group = cli(['run', '--mock', '--from-run', r.dir, '-g', 'app']);
    assert.match(group.err, /for no group, not 'app'/);
    const live = cli(['run', r.op, '--from-run', r.dir]);
    assert.strictEqual(live.status, 1);
    assert.match(live.err, /add --mock/);
    assert.match(cli(['run']).err, /missing required argument/);
  });

  it('--fail-on-skipped fails a step whose output was not recorded', () => {
    const r = recorded(
      oneStep('{contains: ready}'),
      [
        { type: 'step_start', step: 0, name: 'Check' },
        { type: 'step_complete', step: 0 },
      ],
      STEPS,
    );
    const lax = cli(['run', '--mock', '--from-run', r.dir]);
    assert.strictEqual(lax.status, 0);
    assert.match(lax.out, /not verified with \[v\]/);
    assert.match(lax.out, /No expect was evaluated/);
    const strict = cli([
      'run',
      '--mock',
      '--from-run',
      r.dir,
      '--fail-on-skipped',
    ]);
    assert.strictEqual(strict.status, 1);
  });

  it('report evidence prints YAML that run --mock accepts', () => {
    const output = `ready: yes # not a comment\n  indented\n${home}/case/x.log`;
    const r = recorded(
      oneStep('{contains: indented}'),
      checkRun(output),
      STEPS,
    );
    const file = join(home, 'evidence.yaml');
    const res = cli(['report', 'evidence', r.dir, '-o', file]);
    assert.strictEqual(res.status, 0, res.err);
    assert.match(res.err, /Remove secrets/);
    const snippet = readFileSync(file, 'utf8');
    assert.match(snippet, /^# Step 1: Check\n/);
    assert.ok(!snippet.includes(home), 'local paths are stripped');
    writeFileSync(
      r.op,
      HEAD + oneStep('{contains: indented}') + snippet.replace(/^/gm, '    '),
    );
    const mock = cli([
      'run',
      r.op,
      '--env',
      'staging',
      '--mock',
      '--fail-on-skipped',
    ]);
    assert.strictEqual(mock.status, 0, mock.out + mock.err);
  });

  it('a run records only what --var set over the file', () => {
    const { op } = recorded(oneStep('{contains: ready}'), []);
    cli(['run', op, '--env', 'staging', '--var', 'TICKET=OPS-0000'], 'q\n');
    const runs = join(op, '..', '.samaritan-runs');
    const starts = readdirSync(runs)
      .map((id) => readFileSync(join(runs, id, 'events.jsonl'), 'utf8'))
      .map((text) => JSON.parse(text.split('\n')[0]))
      .filter((e) => 'total_steps' in e);
    assert.deepStrictEqual(
      starts.map((s) => s.var_overrides),
      [{ TICKET: 'OPS-0000' }],
    );
    // `resume` records them again.
    const id = starts[0].session_id;
    cli(['resume', id], 'q\n');
    const resumed = readFileSync(join(runs, id, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
      .filter((e) => e.type === 'session_start');
    assert.deepStrictEqual(
      resumed.map((s) => s.var_overrides),
      [{ TICKET: 'OPS-0000' }, { TICKET: 'OPS-0000' }],
    );
  });
});
