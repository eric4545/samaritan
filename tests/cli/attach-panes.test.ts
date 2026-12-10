import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

const OP = `name: two-sessions
version: 1.0.0
environments:
  - name: staging
sessions:
  app: {}
  db: {}
steps:
  - name: Deploy web-server
    type: automatic
    session: app
    command: echo app
  - name: Migrate database
    type: automatic
    session: db
    command: echo db
`;

describe('run --attach <session>=<pane>', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sam-attach-'));
    writeFileSync(join(dir, 'op.yaml'), OP);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const run = (args: string[], input = 'q\n') =>
    spawnSync(CLI, [INDEX, 'run', join(dir, 'op.yaml'), ...args], {
      input,
      encoding: 'utf8',
      timeout: 30_000,
      // No tmux server for this run: every pane target is invalid.
      env: { ...process.env, HOME: dir, NO_COLOR: '1', TMUX: '' },
      cwd: dir,
    });

  it('a session named twice fails before anything is saved', () => {
    const r = run([
      '--env',
      'staging',
      '--attach',
      'app=%1',
      '--attach',
      'app=%2',
    ]);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /--attach: session "app" is given twice/);
    assert.ok(!existsSync(join(dir, '.samaritan-runs')), 'no run started');
  });

  it('two panes for every step must be named', () => {
    const r = run(['--env', 'staging', '--attach', '%1', '--attach', '%2']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /name one: --attach <session>=<pane>/);
  });

  it('a pane that is not there warns per session and the run goes on', () => {
    const r = run(['--env', 'staging', '--attach', 'app=no-such-session:9.9']);
    const out = r.stdout + r.stderr;
    assert.match(
      out,
      /--attach target "no-such-session:9\.9" is not a valid tmux pane — press \[t\] on a step of session app/,
    );
    assert.match(out, /\[Step 1 · 1\/2\]/, 'the run starts');
    assert.match(out, /\[t\] attaches a pane/, 'no pane: [t] is offered');
  });

  it('warns when no step runs in the named session', () => {
    const r = run([
      '--env',
      'staging',
      '--attach',
      'cache=no-such-session:9.9',
    ]);
    assert.match(
      r.stdout + r.stderr,
      /--attach cache=no-such-session:9\.9: no step runs in session "cache"/,
    );
  });
});
