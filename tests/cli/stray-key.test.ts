import assert from 'node:assert';
import { spawn } from 'node:child_process';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

// `q` at an action bar asks `Abort this run? [y/N]` before acting: a stray
// key after "any key: stop waiting" used to end a run (operator feedback on a
// sidecar run). Piped stdin here; the raw-key path is in the tmux e2e suite.

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

/**
 * Answer each prompt only once the CLI waits at it (stdout ends with `> ` or
 * `: ` and stays there 150 ms): batch stdin loses lines. After the last
 * answer stdin is closed.
 */
function runSequenced(
  args: string[],
  inputs: string[],
  home: string,
): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(CLI, [INDEX, ...args], {
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
    });
    let out = '';
    let next = 0;
    let settle: NodeJS.Timeout | undefined;
    const answerWhenWaiting = () => {
      clearTimeout(settle);
      if (!/[>:] $/.test(out)) return;
      settle = setTimeout(() => {
        if (next < inputs.length) {
          child.stdin.write(`${inputs[next]}\n`);
          next += 1;
        } else {
          child.stdin.end();
        }
      }, 150);
    };
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      answerWhenWaiting();
    });
    child.stderr.on('data', (chunk) => {
      out += chunk.toString();
    });
    const kill = setTimeout(() => child.kill('SIGKILL'), 60_000);
    child.on('close', () => {
      clearTimeout(kill);
      clearTimeout(settle);
      resolve(out);
    });
  });
}

type Event = Record<string, any>;

function runArtifacts(dir: string): { events: Event[]; report: string } {
  const runs = join(dir, '.samaritan-runs');
  const runDir = join(runs, readdirSync(runs)[0]);
  return {
    events: readFileSync(join(runDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)),
    report: readFileSync(join(runDir, 'report.md'), 'utf8'),
  };
}

function sessionStatus(home: string): string {
  const dir = join(home, '.samaritan', 'sessions');
  const file = readdirSync(dir).find((f) => f.endsWith('.json')) as string;
  return JSON.parse(readFileSync(join(dir, file), 'utf8')).status;
}

const OP = `name: Abort Confirm
version: 1.0.0
description: abort confirmation fixture
environments:
  - name: staging
    description: Staging
steps:
  - name: Deploy web-server
    type: manual
    command: echo deploy
  - name: Close out
    type: manual
    command: echo close
`;

const APPROVAL_OP = `name: Abort Confirm Approval
version: 1.0.0
description: abort confirmation at the approval bar
environments:
  - name: staging
    description: Staging
steps:
  - name: Change window approval
    type: approval
    instruction: The change window is open
  - name: Close out
    type: manual
    command: echo close
`;

describe('q at the action bar asks before aborting', () => {
  let dir: string;
  let home: string;
  let op: string;
  const run = (inputs: string[], yaml = OP) => {
    writeFileSync(op, yaml);
    return runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      inputs,
      home,
    );
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sam-abort-'));
    home = mkdtempSync(join(tmpdir(), 'sam-abort-home-'));
    op = join(dir, 'abort.yaml');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  for (const [why, answer] of [
    ['n', 'n'],
    ['Enter', ''],
    ['any other key', 'x'],
  ]) {
    it(`q then ${why}: back at the bar, run state unchanged`, async () => {
      // q + answer on step 1, then ↵ ↵ completes both steps.
      const out = await run(['q', answer, '', '']);
      assert.match(out, /Abort this run\? \[y\/N\]/);
      assert.match(out, /Not aborted — back at the step, nothing changed/);
      assert.doesNotMatch(out, /aborted by operator/);

      const { events, report } = runArtifacts(dir);
      // Step 1 started once: the bar was asked again, not the step.
      assert.strictEqual(
        events.filter((e) => e.type === 'step_start' && e.step === 0).length,
        1,
      );
      assert.ok(events.some((e) => e.type === 'step_complete' && e.step === 0));
      assert.ok(events.some((e) => e.type === 'step_complete' && e.step === 1));
      assert.strictEqual(
        events.find((e) => e.type === 'session_end')?.status,
        'completed',
      );
      assert.doesNotMatch(report, /Aborted at/);
      assert.strictEqual(sessionStatus(home), 'completed');
    });
  }

  it('q then y: aborts, the report records it, the session is resumable', async () => {
    const out = await run(['q', 'y']);
    assert.match(out, /Abort this run\? \[y\/N\]/);
    assert.match(out, /Execution aborted by operator/);
    assert.match(out, /samaritan resume [0-9a-f-]{36}/);

    const { events, report } = runArtifacts(dir);
    assert.ok(!events.some((e) => e.type === 'step_complete'));
    assert.strictEqual(
      events.find((e) => e.type === 'session_end')?.status,
      'cancelled',
    );
    assert.match(report, /^- Aborted at Step 1: Deploy web-server$/m);
    assert.strictEqual(sessionStatus(home), 'paused');
  });

  it('the typed word quit is deliberate: aborts without asking', async () => {
    const out = await run(['quit']);
    assert.doesNotMatch(out, /Abort this run\?/);
    assert.match(out, /Execution aborted by operator/);
    assert.strictEqual(sessionStatus(home), 'paused');
  });

  it('q with stdin closed: no one can answer, so it aborts (saved)', async () => {
    const out = await run(['q']);
    assert.match(out, /Abort this run\? \[y\/N\]/);
    assert.match(out, /Execution aborted by operator/);
    assert.strictEqual(sessionStatus(home), 'paused');
  });

  it('the approval bar: q then n keeps the approval open, q then y aborts', async () => {
    const out = await run(['q', 'n', 'q', 'y'], APPROVAL_OP);
    assert.strictEqual(out.match(/Abort this run\? \[y\/N\]/g)?.length, 2);
    assert.match(out, /Not aborted — back at the step, nothing changed/);
    assert.match(out, /Execution aborted by operator/);

    const { events } = runArtifacts(dir);
    assert.ok(!events.some((e) => e.type === 'step_complete'));
    assert.ok(!events.some((e) => e.type === 'step_start' && e.step === 1));
    assert.strictEqual(sessionStatus(home), 'paused');
  });
});

const AUTO_OP = `name: Stray Rollback Key
version: 1.0.0
description: r on a step whose rollback does not run
environments:
  - name: staging
    description: Staging
steps:
  - name: Restart web-server
    type: automatic
    command: echo restart
  - name: Drain web-server
    type: manual
    command: echo drain
    rollback:
      - command: echo undrain
  - name: Close out
    type: manual
    instruction: Close the change.
`;

describe('a rollback that does not run keeps the step on its bar', () => {
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sam-stray-r-'));
    home = mkdtempSync(join(tmpdir(), 'sam-stray-r-home-'));
    op = join(dir, 'stray.yaml');
    writeFileSync(op, AUTO_OP);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('r with nothing to roll back, then r declined: each step still runs', async () => {
    // Step 1 (automatic bar): r → nothing to roll back → ↵ executes it.
    // Step 2 (step bar): r → n → ↵ completes it. Step 3: ↵. All steps
    // done (step 2 can be rolled back): ↵ finish.
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['r', '', 'r', 'n', '', '', ''],
      home,
    );
    assert.match(out, /No rollback defined for this step/);
    assert.match(out, /Run this step's rollback\? \[y\/N\]/);
    assert.match(out, /\$ echo undrain/);
    assert.match(out, /Rollback not started — back at the step/);

    const { events } = runArtifacts(dir);
    // Before: r moved on to the next step, leaving this one unrun, unlogged.
    for (const step of [0, 1, 2])
      assert.ok(
        events.some((e) => e.type === 'step_complete' && e.step === step),
        `step ${step + 1} completed`,
      );
    assert.ok(!events.some((e) => e.type === 'rollback_start'));
    assert.ok(!events.some((e) => e.type === 'step_skip'));
  });

  it('r then y walks the step rollback, as before', async () => {
    // Step 1: ↵. Step 2: r → y → ↵ (entry done). Step 3: ↵.
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['', 'r', 'y', '', ''],
      home,
    );
    assert.match(out, /\[↩ Rollback 1 · 1\/1\]/);
    const { events } = runArtifacts(dir);
    assert.strictEqual(
      events.find((e) => e.type === 'rollback_complete')?.executed,
      1,
    );
  });
});
