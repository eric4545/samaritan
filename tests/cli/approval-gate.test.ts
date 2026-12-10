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

/**
 * One answer per prompt, sent only once the CLI is waiting at it (its output
 * ends at a `> ` / `: ` prompt and stays there for a moment). Piped readline
 * drops lines that arrive in one chunk, and a fixed delay raced the CLI's
 * start-up on a slow CI runner: two answers landed together and the second
 * was lost. Resolves with everything the CLI printed.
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

function runArtifacts(dir: string): {
  events: Event[];
  report: string;
  id: string;
} {
  const runs = join(dir, '.samaritan-runs');
  const id = readdirSync(runs)[0];
  const runDir = join(runs, id);
  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  return {
    events,
    report: readFileSync(join(runDir, 'report.md'), 'utf8'),
    id,
  };
}

const APPROVAL_OP = `name: Approval Gate
version: 1.0.0
description: approval gate fixture
environments:
  - name: staging
    description: Staging
steps:
  - name: Change window approval
    type: approval
    instruction: Confirm the change window OPS-0000 is open
  - name: Delete old data
    type: manual
    command: echo destructive
`;

const SKIPPABLE_OP = `name: Skippable Approval
version: 1.0.0
description: allow_skip fixture
environments:
  - name: staging
    description: Staging
steps:
  - name: QA sign-off
    type: approval
    instruction: QA signs off
    approval:
      allow_skip: true
  - name: Announce
    type: manual
    instruction: Post the note
`;

const ROLLBACK_OP = `name: Rollback Gate
version: 1.0.0
description: rollback entries walked as steps
environments:
  - name: staging
    description: Staging
  - name: production
    description: Production
steps:
  - name: Deploy
    type: manual
    command: echo deploy
    rollback:
      - name: Restore traffic
        sub_steps:
          - name: Drain canary
            command: echo prod-only-drain
            when: [production]
          - name: Undo rollout
            command: echo undo
      - name: Collect the restore log
        script: scripts/collect.sh
        evidence:
          required: true
      - name: Owner sign-off
        type: approval
        instruction: The owner approves the purge
      - name: Purge cache
        command: echo purge
  - name: Close out
    type: manual
    instruction: Close the change
`;

describe('approval steps fail closed', () => {
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sam-approval-'));
    home = mkdtempSync(join(tmpdir(), 'sam-approval-home-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('reject stops the run; resume asks again and approve continues', async () => {
    op = join(dir, 'approval.yaml');
    writeFileSync(op, APPROVAL_OP);
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['reject', 'window is closed'],
      home,
    );
    assert.match(out, /Approval rejected at Step 1: Change window approval/);
    assert.doesNotMatch(out, /Delete old data\n/);

    const first = runArtifacts(dir);
    // The step after the rejected approval never starts.
    assert.deepStrictEqual(
      first.events.filter((e) => e.type === 'step_start').map((e) => e.step),
      [0],
    );
    const stopped = first.events.find((e) => e.type === 'run_stopped');
    assert.strictEqual(stopped?.reason, 'approval_rejected');
    assert.strictEqual(stopped?.step, 0);
    assert.strictEqual(
      first.events.find((e) => e.type === 'session_end')?.status,
      'cancelled',
    );
    assert.match(
      first.report,
      /- Stopped at Step 1: Change window approval — approval rejected$/m,
    );
    assert.match(
      first.report,
      /\| 1 \| Change window approval \| ⛔ rejected — run stopped \| ❌ rejected \|/,
    );

    const resumed = await runSequenced(
      ['resume', first.id],
      ['approve', 'window open now', ''],
      home,
    );
    assert.match(resumed, /APPROVAL: Change window approval/);
    assert.match(resumed, /Approved\./);
    const second = runArtifacts(dir);
    assert.ok(
      second.events.some(
        (e) => e.type === 'step_complete' && e.step === 1 && !e.context,
      ),
      'the step after the approval runs once approved',
    );
  });

  it('a bare Enter or a typo is not a decision: nothing moves', async () => {
    op = join(dir, 'approval.yaml');
    writeFileSync(op, APPROVAL_OP);
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['', 'aprove', 'q'],
      home,
    );
    assert.match(out, /Not a decision: type approve or reject/);
    assert.match(out, /Not a decision \("aprove"\)/);
    const { events } = runArtifacts(dir);
    assert.ok(!events.some((e) => e.type === 'step_skip'));
    assert.ok(!events.some((e) => e.step === 1));
  });

  it('s is refused unless approval.allow_skip; with it the report says skipped', async () => {
    op = join(dir, 'approval.yaml');
    writeFileSync(op, APPROVAL_OP);
    const refused = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['s', 'q'],
      home,
    );
    assert.match(refused, /This approval cannot be skipped/);
    assert.ok(!runArtifacts(dir).events.some((e) => e.type === 'step_skip'));

    rmSync(join(dir, '.samaritan-runs'), { recursive: true, force: true });
    const skippable = join(dir, 'skippable.yaml');
    writeFileSync(skippable, SKIPPABLE_OP);
    const out = await runSequenced(
      ['run', skippable, '--env', 'staging', '--mode', 'manual'],
      ['s', ''],
      home,
    );
    assert.match(out, /Skipped \(approval\.allow_skip\)/);
    const { events, report } = runArtifacts(dir);
    assert.ok(events.some((e) => e.type === 'step_skip' && e.step === 0));
    assert.match(report, /\| 1 \| QA sign-off \| ⏭ skipped \|/);
    assert.doesNotMatch(report, /QA sign-off\*\* — ✅ approved/);
  });

  it('r on the approval bar comes back to the same approval', async () => {
    op = join(dir, 'approval.yaml');
    writeFileSync(op, APPROVAL_OP);
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      ['r', 'q'],
      home,
    );
    assert.match(out, /No rollback defined for this step/);
    // Still on the approval: Step 2 never starts.
    const { events } = runArtifacts(dir);
    assert.ok(!events.some((e) => e.type === 'step_start' && e.step === 1));
  });
});

describe('a rollback entry is walked as a step', () => {
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sam-rbwalk-'));
    home = mkdtempSync(join(tmpdir(), 'sam-rbwalk-home-'));
    op = join(dir, 'rollback.yaml');
    writeFileSync(op, ROLLBACK_OP);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('labels, nested when, script, evidence gate and an approval that stops the run', async () => {
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      // Step 1: r. Entry 1.2: ↵. Entry 2 (evidence required): ↵ refused,
      // e + text + description, ↵. Entry 3 (approval): reject + rationale.
      [
        'r',
        '',
        '',
        'e',
        'restore log collected',
        '',
        '',
        'reject',
        'owner said no',
      ],
      home,
    );
    // Numbered like steps, the section kept, the production-only sub-step
    // left out in staging with its sibling keeping its number.
    assert.match(out, /\[↩ Rollback 1 · 1\/5\] MANUAL: Restore traffic/);
    assert.match(out, /\[↩ Rollback 1\.2 · 2\/5\] MANUAL: Undo rollout/);
    assert.doesNotMatch(out, /prod-only-drain/);
    // The script entry is offered (it was dropped).
    assert.match(out, /Collect the restore log/);
    assert.match(out, /bash scripts\/collect\.sh/);
    // Its evidence gate holds until [e].
    assert.match(out, /This step requires evidence/);
    // The rejected approval stops the rollback AND the run.
    assert.match(out, /Approval rejected at Rollback 3: Owner sign-off/);
    assert.doesNotMatch(out, /MANUAL: Purge cache/);
    assert.doesNotMatch(out, /MANUAL: Close out/);

    const { events, report } = runArtifacts(dir);
    const entryStarts = events
      .filter((e) => e.type === 'step_start' && e.context === 'rollback')
      .map((e) => `${e.label}:${e.name}${e.section ? ':section' : ''}`);
    assert.deepStrictEqual(entryStarts, [
      '1:Restore traffic:section',
      '1.2:Undo rollout',
      '2:Collect the restore log',
      '3:Owner sign-off',
    ]);
    // Entry events never land on the forward step.
    assert.ok(
      events.some(
        (e) =>
          e.type === 'evidence_captured' &&
          e.context === 'rollback' &&
          e.index === 3,
      ),
    );
    const complete = events.find((e) => e.type === 'rollback_complete');
    assert.strictEqual(complete?.rejected, true);
    assert.strictEqual(complete?.executed, 2);
    assert.strictEqual(complete?.total, 4);
    assert.strictEqual(
      events.find((e) => e.type === 'run_stopped')?.context,
      'rollback',
    );
    assert.ok(!events.some((e) => e.type === 'step_start' && e.step === 1));

    // Report: one line per entry with its number, details under it.
    assert.match(report, /^- ▸ 1 Restore traffic$/m);
    assert.match(
      report,
      /^- ✅ run by operator: 1\.2 Undo rollout — `echo undo`$/m,
    );
    assert.match(report, /^- ✅ run by operator: 2 Collect the restore log/m);
    assert.match(report, /^ {2}\*\*Evidence\*\*: text/m);
    assert.match(
      report,
      /^- ❌ approval rejected — run stopped: 3 Owner sign-off — The owner approves the purge$/m,
    );
    assert.match(
      report,
      /^ {2}- Approval: ❌ rejected by \S+ at .* — owner said no$/m,
    );
    assert.match(
      report,
      /- \*\*Rollback 3 of Step 1: Owner sign-off\*\* — ❌ rejected/,
    );
    assert.match(
      report,
      /- Stopped at Step 1: Deploy — approval rejected in its rollback$/m,
    );
  });

  it('r and g are refused on an entry; q aborts only the rollback', async () => {
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--mode', 'manual'],
      // Step 1: r. Entry 1.2: r (refused), q (abort rollback). Back on
      // Step 1 (a rollback never moves the run on): ↵. Step 2: ↵. All
      // steps done: ↵ finish.
      ['r', 'r', 'q', '', '', ''],
      home,
    );
    assert.match(out, /a rollback has no rollback of its own/);
    assert.match(out, /Rollback aborted by operator/);
    const { events } = runArtifacts(dir);
    const complete = events.find((e) => e.type === 'rollback_complete');
    assert.strictEqual(complete?.aborted, true);
    assert.strictEqual(complete?.status, 'not_executed');
    assert.ok(
      events.some(
        (e) =>
          e.type === 'rollback_step' &&
          e.outcome === 'aborted' &&
          // Index 1 is the production-only sub-step, left out in staging.
          e.index === 2,
      ),
    );
    // The run goes on after the aborted rollback, from the same step.
    assert.match(out, /Still on Step 1: Deploy — not done/);
    assert.ok(events.some((e) => e.type === 'step_complete' && e.step === 0));
    assert.ok(events.some((e) => e.type === 'step_complete' && e.step === 1));
  });
});
