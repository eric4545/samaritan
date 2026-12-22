import assert from 'node:assert';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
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

/**
 * One answer per prompt, sent once the CLI waits at it (output ends at a
 * `> ` / `: ` prompt and stays there a moment); piped readline drops lines
 * that arrive in one chunk. Ends stdin after the last answer.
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

/** How many times the step at `index` was started (rollback entries aside). */
const startsOf = (events: Event[], index: number): number =>
  events.filter(
    (e) => e.type === 'step_start' && e.step === index && !e.context,
  ).length;

describe('run: needs runs an unmet prerequisite first, then comes back', () => {
  let dir: string;
  let home: string;
  let op: string;
  let chain: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-needs-home-'));
    op = join(dir, 'op.yaml');
    chain = join(dir, 'chain.yaml');
    copyFileSync(getFixturePath('needsPrerequisite'), op);
    copyFileSync(getFixturePath('needsPrerequisiteChain'), chain);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('a prerequisite skipped by --from-step runs first; the dependent step comes next', async () => {
    // Gate: Enter → derive; ↵ derive done → back on update; ↵; ↵ verify; ↵ finish.
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '3'],
      ['', '', '', '', ''],
      home,
    );
    assert.ok(
      out.includes('This step needs: Step 1: derive-service-name (skipped)'),
      out.slice(-2000),
    );
    assert.ok(
      out.includes(
        'Running Step 1: derive-service-name first. Step 3: update-service comes next.',
      ),
    );
    assert.ok(
      out.includes(
        'Next     : back to Step 3: update-service (it needs this step)',
      ),
    );
    assert.ok(out.includes('Back at Step 3: update-service.'), out);

    const { events, report } = runArtifacts(dir);
    // Run-once: verify-rollout needs derive too, which completed by then.
    assert.strictEqual(startsOf(events, 0), 1, 'derive ran exactly once');
    assert.strictEqual(
      events.filter((e) => e.action === 'needs_goto').length,
      1,
    );
    // announce (between them) keeps its status: it never ran.
    assert.strictEqual(startsOf(events, 1), 0);
    const order = events
      .filter((e) => e.type === 'step_start')
      .map((e) => e.step);
    assert.deepStrictEqual(order, [0, 2, 3]);

    assert.ok(report.includes('Steps completed: 3/4'), report.slice(0, 600));
    assert.ok(
      report.includes('- ⛓ Run first: Step 3: update-service needs it'),
      report,
    );
    assert.ok(
      report.includes('- ⛓ Its needs ran first: Step 1: derive-service-name'),
      report,
    );
  });

  it('a prerequisite completed in this run is never run again', async () => {
    const out = await runSequenced(
      ['run', op, '--env', 'staging'],
      ['', '', '', '', ''],
      home,
    );
    assert.ok(!out.includes('This step needs'), out.slice(-1500));
    const { events } = runArtifacts(dir);
    assert.strictEqual(startsOf(events, 0), 1);
    assert.ok(!events.some((e) => e.action === 'needs_goto'));
  });

  it('y starts the step without its prerequisite and says so in the report', async () => {
    await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '3'],
      ['y', 'q'],
      home,
    );
    const { events, report } = runArtifacts(dir);
    assert.strictEqual(startsOf(events, 0), 0, 'derive did not run');
    assert.ok(
      report.includes(
        '- ⚠️ Started without its needs: Step 1: derive-service-name (skipped)',
      ),
      report,
    );
  });

  it('runs several prerequisites in listed order, each own needs first, asking once', async () => {
    // apply needs [compute-target, read-region]; compute-target needs
    // read-version. One gate answer, then ↵ per step, ↵ finish.
    const out = await runSequenced(
      ['run', chain, '--env', 'staging', '--from-step', '4'],
      ['', '', '', '', '', ''],
      home,
    );
    assert.strictEqual(
      (out.match(/Start anyway\?/g) ?? []).length,
      1,
      out.slice(-3000),
    );
    const { events, report } = runArtifacts(dir);
    const order = events
      .filter((e) => e.type === 'step_start')
      .map((e) => e.step);
    assert.deepStrictEqual(order, [0, 2, 1, 3]);
    assert.ok(
      report.includes(
        '- ⛓ Its needs ran first: Step 1: read-version, Step 3: compute-target, Step 2: read-region',
      ),
      report,
    );
  });

  it('a prerequisite skipped again does not loop: the gate asks, y starts', async () => {
    // Enter → derive; s skip it → back on update: asked again; y starts.
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '3'],
      ['', 's', 'y', 'q'],
      home,
    );
    assert.strictEqual(
      (out.match(/This step needs/g) ?? []).length,
      2,
      out.slice(-3000),
    );
    const { events } = runArtifacts(dir);
    assert.ok(events.some((e) => e.action === 'needs_override'));
  });

  it('closed stdin at the gate runs the prerequisite once and stops', async () => {
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '3'],
      [],
      home,
    );
    assert.ok(out.includes('This step needs'), out.slice(-1500));
  });

  it('abort while the prerequisite is up → resume runs it, then comes back to the step that needs it', async () => {
    await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '3'],
      ['', 'q'],
      home,
    );
    const { id } = runArtifacts(dir);
    const out = await runSequenced(['resume', id], ['', '', '', ''], home);
    assert.ok(
      out.includes('Resuming at Step 1: derive-service-name'),
      out.slice(0, 2000),
    );
    assert.ok(
      out.includes('Then back to Step 3: update-service (it needs this step).'),
    );
    assert.ok(out.includes('Back at Step 3: update-service.'), out);
    assert.ok(!out.includes('This step needs'), 'derive is not asked again');

    const { events, report } = runArtifacts(dir);
    // Once before the abort (re-opened by resume), once to finish it.
    const order = events
      .filter((e) => e.type === 'step_start')
      .map((e) => e.step);
    assert.deepStrictEqual(order, [0, 0, 2, 3]);
    assert.ok(report.includes('Steps completed: 3/4'), report.slice(0, 800));
    assert.ok(report.includes('| 2 | announce | ⏭ skipped |'), report);
    assert.ok(
      report.includes('- ⛓ Its needs ran first: Step 1: derive-service-name'),
      report,
    );

    const listing = await runSequenced(['sessions', '--all'], [], home);
    assert.ok(listing.includes(id), listing);
  });
});

describe('run: needs a section', () => {
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-section-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-needs-section-home-'));
    op = join(dir, 'op.yaml');
    copyFileSync(getFixturePath('needsSection'), op);
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  // Flat order: 0 Prepare (1), 1 Drain, 2 Warm cache, 3 Page on-call
  // (production only), 4 Snapshot, 5 Deploy (2).
  it('runs every sub-step of it, not only the heading; a resume still says all', async () => {
    // Enter → heading, Drain ↵, "cache cold?" n, then abort on Snapshot.
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '2'],
      ['', '', 'n', 'q'],
      home,
    );
    assert.ok(out.includes('This step needs: Step 1: Prepare (skipped)'), out);
    assert.ok(!out.includes('Page on-call'), 'not in this environment');
    const { id } = runArtifacts(dir);
    await runSequenced(['resume', id], ['', '', ''], home);

    const { events, report } = runArtifacts(dir);
    const order = events
      .filter((e) => e.type === 'step_start')
      .map((e) => e.step);
    assert.deepStrictEqual(order, [0, 1, 2, 4, 4, 5]);
    assert.ok(
      report.includes(
        '- ⛓ Its needs ran first: Step 1: Prepare, Step 1.1: Drain, Step 1.2: Warm cache, Step 1.4: Snapshot',
      ),
      report,
    );
  });

  it('a sub-step its condition left out does not hold the need up', async () => {
    // Drain ↵, "cache cold?" n, Snapshot ↵, Deploy ↵.
    const out = await runSequenced(
      ['run', op, '--env', 'staging'],
      ['', 'n', '', '', ''],
      home,
    );
    assert.ok(!out.includes('This step needs'), out);
    assert.ok(runArtifacts(dir).report.includes('✅ completed'));
  });
});

describe('run: needs on a sub-step', () => {
  // Flat order: 0 prepare (1), 1 rotate-web-server (2), 2 enter-workdir
  // (2.1), 3 restart (2.2), 4 rotate-api-gateway (3), 5 enter-workdir (3.1),
  // 6 restart (3.2). Each `restart` needs [enter-workdir, prepare]: its own
  // sibling, then the top-level step.
  let dir: string;
  let home: string;
  let op: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-sub-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-needs-sub-home-'));
    op = join(dir, 'op.yaml');
    copyFileSync(getFixturePath('needsSubstep'), op);
    cpSync(
      'tests/fixtures/operations/features/needs-substep',
      join(dir, 'needs-substep'),
      { recursive: true },
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('a sub-step walks its sibling and the top-level step it needs, then comes back', async () => {
    // Gate: Enter → 2.1 ↵ → back on 2.2 (still needs 1) → 1 ↵ → back on 2.2
    // ↵ → 3 (section) → 3.1 ↵ → 3.2 ↵ (its needs completed: no gate).
    const out = await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '2.2'],
      ['', '', '', '', '', '', '', ''],
      home,
    );
    assert.ok(
      out.includes(
        'This step needs: Step 1: prepare (skipped), Step 2.1: enter-workdir (skipped)',
      ),
      out.slice(-3000),
    );
    assert.ok(
      out.includes(
        'Running Step 2.1: enter-workdir first. Step 2.2: restart comes next.',
      ),
      out,
    );
    assert.ok(out.includes('Back at Step 2.2: restart.'), out);
    assert.strictEqual(
      (out.match(/Start anyway\?/g) ?? []).length,
      1,
      'asked once',
    );

    const { events, report } = runArtifacts(dir);
    const order = events
      .filter((e) => e.type === 'step_start' && !e.context)
      .map((e) => e.step);
    // The sibling first (listed first), then the top-level step, then back.
    assert.deepStrictEqual(order.slice(0, 3), [2, 0, 3], String(order));
    // Run-once: Step 3.2 needs prepare too; it completed, so not again.
    assert.strictEqual(startsOf(events, 0), 1);
    assert.strictEqual(startsOf(events, 2), 1, "2.2 used 2.1, not 3.1's copy");
    assert.ok(order.includes(6), String(order));
    assert.ok(
      report.includes(
        '- ⛓ Its needs ran first: Step 2.1: enter-workdir, Step 1: prepare',
      ),
      report,
    );
    assert.ok(
      report.includes('- ⛓ Run first: Step 2.2: restart needs it'),
      report,
    );
  });

  it('abort on the sibling prerequisite → resume runs it, then comes back to the sub-step', async () => {
    await runSequenced(
      ['run', op, '--env', 'staging', '--from-step', '2.2'],
      ['', 'q', 'y'],
      home,
    );
    const { id } = runArtifacts(dir);
    const out = await runSequenced(
      ['resume', id],
      ['', '', '', '', '', '', ''],
      home,
    );
    assert.ok(
      out.includes('Resuming at Step 2.1: enter-workdir'),
      out.slice(0, 2000),
    );
    assert.ok(
      out.includes('Then back to Step 2.2: restart (it needs this step).'),
      out.slice(0, 2000),
    );
    assert.ok(out.includes('Back at Step 2.2: restart.'), out);
    const { events } = runArtifacts(dir);
    assert.strictEqual(
      events.filter((e) => e.action === 'needs_goto').length,
      2,
      '2.1 before the abort, then 1 after the resume',
    );
  });
});

describe('run: needs inside a rollback list', () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-needs-rb-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-needs-rb-home-'));
    copyFileSync('examples/needs-prerequisite.yaml', join(dir, 'op.yaml'));
    cpSync('examples/templates', join(dir, 'templates'), { recursive: true });
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('[r]: an entry whose sibling prerequisite was skipped runs it first, then comes back', async () => {
    // derive ↵, announce ↵, restart: r, y → rollback: s (skip the derive
    // entry) → undo's gate: Enter → derive ↵ → back on undo ↵ → q.
    const out = await runSequenced(
      [
        'run',
        join(dir, 'op.yaml'),
        '--env',
        'staging',
        '--no-require-evidence',
      ],
      ['', '', 'r', 'y', 's', '', '', '', 'q'],
      home,
    );
    assert.ok(
      out.includes(
        'This step needs: Rollback 1: Derive the active color (skipped)',
      ),
      out.slice(-3000),
    );
    assert.ok(out.includes('Back at Rollback 2: Undo the restart.'), out);
    const { report } = runArtifacts(dir);
    assert.ok(
      report.includes(
        '  - Note: ⛓ Its needs ran first: Rollback 1: Derive the active color',
      ),
      report,
    );
  });
});

describe('resume: [b] re-run only, aborted during the re-run', () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'samaritan-rerun-resume-'));
    home = mkdtempSync(join(tmpdir(), 'samaritan-rerun-resume-home-'));
    copyFileSync(
      'tests/fixtures/operations/features/rerun-step.yaml',
      join(dir, 'op.yaml'),
    );
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  it('resumes on the re-run step, then comes back; the steps between stay completed', async () => {
    // A, B, C done → on D: [b] 1 y → on A: q.
    await runSequenced(
      ['run', join(dir, 'op.yaml'), '--env', 'default'],
      ['', '', '', 'b', '1', 'y', 'q'],
      home,
    );
    const { id } = runArtifacts(dir);
    // A ↵ → back on D ↵ → done.
    const out = await runSequenced(['resume', id], ['', '', ''], home);
    assert.ok(
      out.includes('Then back to Step 4: Rerun delta.'),
      out.slice(0, 2000),
    );
    assert.ok(out.includes('Back at Step 4: Rerun delta.'), out);
    const { events, report } = runArtifacts(dir);
    const order = events
      .filter((e) => e.type === 'step_start')
      .map((e) => e.step);
    assert.deepStrictEqual(order, [0, 1, 2, 3, 0, 0, 3]);
    assert.ok(report.includes('Steps completed: 4/4'), report.slice(0, 600));
  });
});
