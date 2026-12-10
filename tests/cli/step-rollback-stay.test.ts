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

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

/** One answer per prompt, written once the CLI waits at a `> ` / `: ` prompt. */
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

const OP = `name: Rollback Stays
version: 1.0.0
description: a step rolled back with [r] is not done
environments:
  - name: staging
    description: Staging
steps:
  - name: Deploy web-server
    type: manual
    command: echo deploy
    rollback:
      - name: Undo deploy
        command: echo undo
  - name: Smoke test
    type: manual
    instruction: Open https://example.com and check it loads
`;

describe('run: [r] on the step bar', () => {
  let dir: string;
  let home: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-rb-stay-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-rb-stay-home-'));
    file = join(dir, 'op.yaml');
    writeFileSync(file, OP);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('stays on the rolled-back step: the next key acts on it, not the next step', async () => {
    // r → the rollback entry (↵ = ran it) → back on Step 1 → s skips Step 1
    // → Step 2 → q. Before, the run moved on to Step 2 right after the
    // rollback, so Step 1 stayed `pending` and the `s` skipped Step 2.
    const out = await runSequenced(
      ['run', file, '-e', 'staging'],
      ['r', '', 's', 'q'],
      home,
    );
    assert.match(out, /Still on Step 1: Deploy web-server — not done/);
    const { events, report } = runArtifacts(dir);
    const types = events.map((e) => `${e.type}:${e.step ?? ''}`);
    const rbEnd = types.indexOf('rollback_complete:0');
    assert.ok(rbEnd > 0, types.join(' '));
    assert.equal(types.indexOf('step_skip:0') > rbEnd, true, types.join(' '));
    assert.equal(types.includes('step_skip:1'), false, types.join(' '));
    // The report keeps the rollback on a step skipped after it.
    assert.match(report, /\| 1 \| Deploy web-server \| ↩ rolled back/);
  });
});
