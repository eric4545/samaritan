import assert from 'node:assert';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getFixturePath } from '../fixtures/fixtures';

const CLI = join(process.cwd(), 'node_modules/.bin/tsx');
const INDEX = join(process.cwd(), 'src/cli/index.ts');

type Event = Record<string, any>;

/** One answer per prompt, sent once the CLI waits at it. */
function run(args: string[], inputs: string[], home: string): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn(CLI, [INDEX, ...args], {
      env: { ...process.env, HOME: home, NO_COLOR: '1' },
    });
    const left = [...inputs];
    let out = '';
    let settle: NodeJS.Timeout | undefined;
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      clearTimeout(settle);
      if (!/[>:] $/.test(out)) return;
      settle = setTimeout(() => {
        const next = left.shift();
        if (next === undefined) child.stdin.end();
        else child.stdin.write(`${next}\n`);
      }, 150);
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

// The run took every step with sub-steps for a section heading: it completed
// it without showing its command, and passed its approval and its required
// evidence without asking.
describe('run: a parent with work of its own is a step, its sub-steps follow', () => {
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-parent-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-parent-home-'));
    op = join(dir, 'op.yaml');
    copyFileSync(getFixturePath('parentWithWork'), op);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const artifacts = () => {
    const runs = join(dir, '.samaritan-runs');
    const runDir = join(runs, readdirSync(runs)[0]);
    const events: Event[] = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    return { events, report: readFileSync(join(runDir, 'report.md'), 'utf8') };
  };

  it('shows its command, and holds at its evidence, confirm and approval gates', async () => {
    // drain ↵, check ↵ · ↵ refused, [e] + text, ↵, compare ↵ · ↵ asks: n, ↵ y (no
    // result), close ↵ · ↵ refused, reject
    const out = await run(
      ['run', op, '--env', 'staging'],
      [
        ...['', '', '', 'e', 'state ok', '', '', ''],
        ...['', 'n', '', 'y', '', ''],
        ...['', 'reject', 'not yet'],
      ],
      home,
    );
    assert.ok(out.includes('echo drain'), out.slice(-3000));
    assert.ok(out.includes('This step requires evidence'), out.slice(-3000));
    assert.ok(!out.includes('section — sub-steps follow'), out.slice(-3000));

    const { events, report } = artifacts();
    const switched = events.some(
      (e) => e.type === 'step_start' && e.name === 'Switch traffic',
    );
    assert.ok(!switched, 'nothing after a rejected approval runs');
    assert.ok(report.includes('approval rejected'), report.slice(0, 900));
    assert.ok(report.includes('state ok'), report);
    assert.match(report, /- Confirmed out of band: Step 3$/m);
    // A manual step's command is on its record, not only an automatic one's.
    const drain = report.split('## Step 1: Drain node')[1].split('## Step')[0];
    assert.ok(drain.includes('echo drain'), drain);
  });

  it('a rollback entry with a command and sub-steps runs both', async () => {
    // [r] → y, then ↵ per entry: undrain, its check, the note under a heading.
    await run(
      ['run', op, '--env', 'staging'],
      ['r', 'y', '', '', '', 'q', 'y'],
      home,
    );
    const { events } = artifacts();
    assert.deepStrictEqual(
      events
        .filter((e) => e.type === 'rollback_step')
        .map((e) => [e.index, e.outcome]),
      [
        [0, 'executed'],
        [1, 'executed'],
        [3, 'executed'],
      ],
    );
    const done = events.find((e) => e.type === 'rollback_complete');
    assert.strictEqual(done?.status, 'completed');
    assert.strictEqual(done?.total, 3);
  });
});
