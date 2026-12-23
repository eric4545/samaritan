// End-to-end tests for sidecar mode against REAL tmux.
//
// Unlike the piped-stdin tests in tests/cli/run.test.ts (non-TTY → readline
// fallback), these run samaritan inside a genuine tmux pane, drive it with
// `tmux send-keys` (raw-mode action keys), and observe the rendered TUI +
// persisted run record. They cover workflows with little/no real-tmux
// coverage: [v] verify + auto-evidence, [p] send-to-pane, the spawn-own
// `sessions:` lifecycle, and abort → resume.
//
// Run with: npm run test:e2e   (needs a real tmux binary).

import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ENTER_DEBOUNCE_MS } from '../../src/cli/commands/run.ts';
import { TmuxPaneCapture } from '../../src/lib/tmux-session.ts';
import { hasTmux, TmuxDriver, tmux } from './tmux-driver.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = 'node_modules/.bin/tsx';
const CLI = 'src/cli/index.ts';
const FIXTURES = join(ROOT, 'tests/fixtures/operations/features');

const HAVE_TMUX = hasTmux();
// In the dedicated CI e2e job, tmux is installed and MUST be present — a silent
// skip there would let a broken sidecar path pass unnoticed. Fail hard instead.
if (process.env.SAMARITAN_E2E_REQUIRE_TMUX === '1' && !HAVE_TMUX) {
  throw new Error(
    'SAMARITAN_E2E_REQUIRE_TMUX=1 but no working tmux binary was found. ' +
      'Install tmux for the e2e job.',
  );
}
const skip = HAVE_TMUX ? false : 'tmux not available';

/** Copy a fixture into an isolated temp workdir (so run artifacts + sessions
 *  land in temp, not the repo tree). HOME is pointed here per-command. */
function workspace(fixture: string): {
  dir: string;
  op: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), 'sam-e2e-'));
  const op = join(dir, fixture);
  cpSync(join(FIXTURES, fixture), op);
  return {
    dir,
    op,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Build a pane command that runs samaritan from the repo root with an
 *  isolated HOME (for session persistence). */
function launch(home: string, args: string): string {
  return `cd ${ROOT} && HOME=${home} ${TSX} ${CLI} ${args}`;
}

/** Recursively find and read the single report.md under a workdir. */
function readReport(dir: string): string {
  const hit = findFile(dir, 'report.md');
  assert.ok(hit, `report.md not found under ${dir}`);
  return readFileSync(hit, 'utf8');
}

function findFile(dir: string, name: string): string | undefined {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findFile(full, name);
      if (nested) return nested;
    } else if (entry.name === name) {
      return full;
    }
  }
  return undefined;
}

// The resume hint an abort prints (`samaritan resume <session-id>`).
const RESUME_HINT = /samaritan resume ([0-9a-f-]{36})/;

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

describe('sidecar e2e (real tmux)', () => {
  it(
    'golden path: attach → [v] verify PASS → auto-evidence → complete → report',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));

        // Step 1 prompt. Wait for the ${TOKEN}-RESOLVED command to render in the
        // box — not just the step header, which paints a beat earlier (waiting
        // on the header races the command box and can miss it). Reaching this
        // line at all proves ${TOKEN} resolved to E2E_DEPLOY_OK.
        await d.waitFor('Deploy App', { timeoutMs: 40_000 });
        await d.waitFor('echo "deploy E2E_DEPLOY_OK"', { timeoutMs: 15_000 });
        // The capture offset is baselined AFTER the command box renders; the
        // action bar prints after it. Output typed before the bar can land
        // before the baseline and [v] then sees nothing.
        await d.waitFor('v verify', { timeoutMs: 15_000 });

        // Operator runs the command in the work pane, then verify.
        d.type('echo "deploy E2E_DEPLOY_OK"', d.work);
        await d.waitFor('E2E_DEPLOY_OK', { pane: d.work, timeoutMs: 15_000 });
        d.key('v');
        const pass1 = await d.waitFor('✅ contains: E2E_DEPLOY_OK', {
          timeoutMs: 15_000,
        });
        assert.ok(pass1.includes('✅ PASS'), 'verify shows PASS header');
        // The evidence line prints just after the checklist — wait for it
        // rather than asserting on the checklist snapshot (avoids a race).
        await d.waitFor('Verified output captured as evidence', {
          timeoutMs: 10_000,
        });

        // Complete step 1 → advance to step 2.
        d.enter();
        // NOT 'Verify Health': step 1's 'Next : Verify Health' line already
        // shows it. Wait for step 2's own action bar (after its heading),
        // which prints after the step-2 capture baseline.
        await d.waitFor(/\[Step 2 · 2\/2\][\s\S]*\? more/, {
          timeoutMs: 15_000,
        });
        d.type('echo "health E2E_HEALTH_OK"', d.work);
        await d.waitFor('E2E_HEALTH_OK', { pane: d.work, timeoutMs: 15_000 });
        d.key('v');
        await d.waitFor('✅ contains: E2E_HEALTH_OK', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes('Steps completed: 2/2'),
          'report records both steps complete',
        );
        assert.ok(
          report.includes('Auto-captured on passing verify'),
          'report embeds the auto-captured verify evidence',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[p] send-to-pane pastes the command WITHOUT executing it (no trailing newline)',
    { skip, timeout: 90_000 },
    async () => {
      const ws = workspace('e2e-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('Paste check', { timeoutMs: 40_000 });

        d.key('p'); // paste the resolved command into the work pane (no Enter)
        // Wait for the pasted command to land rather than a fixed sleep. Because
        // [p] never sends Enter, the runtime-joined marker PASTE_EXECMARK cannot
        // appear unless the command executed — so once the paste is visible, its
        // absence proves the "no trailing newline" contract.
        const work = await d.waitFor("printf '%s_%s", {
          pane: d.work,
          timeoutMs: 15_000,
        });
        assert.ok(
          !work.includes('PASTE_EXECMARK'),
          `command must NOT have executed on [p] (no Enter); ` +
            `the runtime-joined marker appeared:\n${work.slice(-400)}`,
        );

        // Now the operator presses Enter in the work pane → it executes.
        d.enter(d.work);
        await d.waitFor('PASTE_EXECMARK', { pane: d.work, timeoutMs: 15_000 });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'Enter after [v]: a burst `v⏎` only verifies, and a quick second ↵ is ignored (#116)',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_DEPLOY_OK"', { timeoutMs: 40_000 });
        await d.waitFor('v verify', { timeoutMs: 15_000 });
        d.type('echo "deploy E2E_DEPLOY_OK"', work);
        await d.waitFor('E2E_DEPLOY_OK', { pane: work, timeoutMs: 15_000 });

        // `v` and Enter in ONE send-keys → one input chunk ("v\r"). The Enter
        // used to vanish here (fast) or complete the step (slow): now the
        // type-ahead is discarded, deterministically.
        tmux(['send-keys', '-t', d.main, 'v', 'Enter']);
        await d.waitFor('✅ contains: E2E_DEPLOY_OK', { timeoutMs: 15_000 });
        await d.waitFor('The step is not done yet', { timeoutMs: 10_000 });
        await sleep(800);
        assert.ok(
          !d.capture().includes('Step marked complete'),
          'a burst v⏎ must not complete the step',
        );

        // ↵ completes step 1; a second ↵ 100 ms later must NOT complete step 2.
        d.enter();
        await sleep(100);
        d.enter();
        await d.waitFor('Enter ignored: pressed twice', { timeoutMs: 15_000 });
        await sleep(500);
        assert.strictEqual(
          d.capture().split('Step marked complete').length - 1,
          1,
          'only step 1 was completed',
        );

        // A deliberate ↵ on step 2 still works.
        d.type('echo "health E2E_HEALTH_OK"', work);
        await d.waitFor('E2E_HEALTH_OK', { pane: work, timeoutMs: 15_000 });
        d.key('v');
        await d.waitFor('✅ contains: E2E_HEALTH_OK', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        assert.ok(readReport(ws.dir).includes('Steps completed: 2/2'));
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'un-run [p] paste: ↵ asks first, and the next [p] is refused instead of appending (#115)',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-paste-guard.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('p paste', { timeoutMs: 40_000 });

        // Step 1: paste, do NOT run it, press ↵ here.
        d.key('p');
        await d.waitFor('echo PG_ONE', { pane: d.work, timeoutMs: 15_000 });
        await d.waitFor('Pasted into', { timeoutMs: 10_000 });
        d.enter();
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('n'); // go back: still on step 1
        await sleep(500);
        assert.ok(
          !d.capture().includes('Paste guard two\n'),
          'n keeps the operator on step 1',
        );
        d.enter();
        // The SECOND prompt: `y` sent to the bar instead would be [y] run it.
        await d.waitFor(/Mark done anyway\?[\s\S]*Mark done anyway\?/, {
          timeoutMs: 15_000,
        });
        d.key('y');

        // Step 2 opens with a warning about step 1's un-run paste.
        await d.waitFor('MANUAL: Paste guard two', { timeoutMs: 15_000 });
        await d.waitFor('still has the paste from "Paste guard one"', {
          timeoutMs: 15_000,
        });

        // [p] is refused, and the pane line is left untouched.
        d.key('p');
        await d.waitFor('Nothing pasted.', { timeoutMs: 15_000 });
        await sleep(500);
        const work = d.capture(d.work);
        assert.ok(
          !work.includes('PG_ONEecho PG_TWO'),
          `[p] must not append to the un-run paste:\n${work.slice(-300)}`,
        );

        // Clear the line in the work pane → [p] pastes; run it → ↵ asks nothing.
        tmux(['send-keys', '-t', d.work as string, 'C-u']);
        await sleep(300);
        d.key('p');
        await d.waitFor('echo PG_TWO', { pane: d.work, timeoutMs: 15_000 });
        d.enter(d.work);
        await d.waitFor('\nPG_TWO', { pane: d.work, timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            'Marked done while the pasted command was not run: echo PG_ONE',
          ),
          'report records the override on step 1',
        );
        assert.strictEqual(
          report.split('Marked done while the pasted command').length - 1,
          1,
          'step 2 (run before ↵) carries no override note',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'spawn-own sessions: bootstrap spawns a tmux session, verifies, and tears it down',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-sessions-local.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('Bootstrapping tmux sessions', { timeoutMs: 40_000 });
        await d.waitFor('Echo tag', { timeoutMs: 20_000 });
        // Wait for the ${TAG}-RESOLVED command in the box, not just the step
        // header (which paints first) — reaching here proves ${TAG} resolved.
        await d.waitFor('built v1 E2E_BUILD_OK', { timeoutMs: 15_000 });

        // A spawned samaritan-* session must now exist on the tmux server.
        const during = TmuxDriver.listSessions();
        const spawned = during.find((s) => s.startsWith('samaritan-'));
        assert.ok(
          spawned,
          `bootstrap must spawn a samaritan-* session; saw: ${during.join(', ')}`,
        );

        // Paste the command into the spawned pane; wait until it lands there
        // (no fixed sleep). [p] pastes WITHOUT a trailing newline, so it is not
        // executed yet — the string that appears here is the echoed command.
        d.key('p');
        await d.waitFor('built v1 E2E_BUILD_OK', {
          pane: spawned,
          timeoutMs: 15_000,
        });
        // Run it: press Enter in the spawned pane, then wait for the command's
        // OUTPUT line on its own (not the echoed `echo "..."`). Verify asserts
        // against the command output — the echoed command is stripped — so the
        // command must actually execute before [v].
        d.enter(spawned);
        // `greeting=hi`: the session's env was set in the spawned pane.
        await d.waitFor(/^built v1 E2E_BUILD_OK greeting=hi$/m, {
          pane: spawned,
          timeoutMs: 15_000,
        });
        d.key('v');
        await d.waitFor('✅ contains: E2E_BUILD_OK', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });

        // Teardown must kill the spawned session (poll briefly for exit).
        const left = await TmuxDriver.waitUntil(
          () =>
            TmuxDriver.listSessions().filter((s) => s.startsWith('samaritan-')),
          (sessions) => sessions.length === 0,
        );
        assert.deepStrictEqual(
          left,
          [],
          'teardown must kill the spawned samaritan-* session',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'run.tmux_session: reuses an existing same-named session, adopts its window, routes a sessionless step via default_session, never kills it',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-tmux-session-name.yaml');
      const ticket = `SAMTEST-${process.pid}-${Date.now()}`;
      const opSession = `${ticket}-staging`; // run.tmux_session: ${TICKET}-${ENV}
      // The operator's own session: a `work` window (matches a sessions: key)
      // and an unrelated window samaritan must never touch.
      tmux(['new-session', '-d', '-s', opSession, '-n', 'work']);
      tmux(['new-window', '-d', '-t', `=${opSession}:`, '-n', 'other']);
      const work = `=${opSession}:work`;
      const d = TmuxDriver.create();
      try {
        d.type(
          launch(ws.dir, `run ${ws.op} --env staging --var TICKET=${ticket}`),
        );
        await d.waitFor(`Reusing existing tmux session: ${opSession}`, {
          timeoutMs: 40_000,
        });
        await d.waitFor('Adopted windows: work', { timeoutMs: 10_000 });
        await d.waitFor('Added windows: aux', { timeoutMs: 10_000 });
        // Inside tmux the hint is switch-client / a nested attach in a split.
        await d.waitFor(`tmux switch-client -t ${opSession}`);
        await d.waitFor('built v1 E2E_NAMED_OK', { timeoutMs: 15_000 });
        // Step 1 has no `session:` — default_session routes it to `work`.
        await d.waitFor('Session  : work');

        // [p] lands in the ADOPTED window (not a new one, not `other`).
        d.key('p');
        await d.waitFor('built v1 E2E_NAMED_OK', { pane: work });
        assert.ok(
          !d.capture(`=${opSession}:other`).includes('E2E_NAMED_OK'),
          'the unrelated operator window must stay untouched',
        );
        d.enter(work);
        await d.waitFor(/^built v1 E2E_NAMED_OK$/m, { pane: work });
        d.key('v');
        await d.waitFor('✅ contains: E2E_NAMED_OK', { timeoutMs: 15_000 });

        // Abort ends the run through the normal teardown path.
        d.type('abort');
        await d.waitFor('Run aborted', { timeoutMs: 15_000 });

        // Not ours → never killed; every window survives, pipes closed.
        const panes = await TmuxDriver.waitUntil(
          () =>
            tmux([
              'list-panes',
              '-s',
              '-t',
              `=${opSession}`,
              '-F',
              '#{window_name}=#{pane_pipe}',
            ]).stdout,
          (out) => !out.includes('=1'),
        );
        assert.ok(
          TmuxDriver.listSessions().includes(opSession),
          'a reused operator session must not be killed',
        );
        for (const win of ['work=0', 'other=0', 'aux=0']) {
          assert.ok(panes.includes(win), `expected ${win} in:\n${panes}`);
        }
      } finally {
        d.kill();
        tmux(['kill-session', '-t', `=${opSession}`]);
        ws.cleanup();
      }
    },
  );

  it(
    'spawn-own sessions: a sub-step runs in the session its parent declares',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-substep-session.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('Bootstrapping tmux sessions', { timeoutMs: 40_000 });
        await d.waitFor('substep v1 E2E_SUBSTEP_OK', { timeoutMs: 20_000 });
        const spawned = TmuxDriver.listSessions().find((s) =>
          s.startsWith('samaritan-'),
        );
        assert.ok(spawned, 'bootstrap must spawn a samaritan-* session');
        const appPane = `${spawned}:app`;

        // The sub-step has no `session:`; it inherits `app` from its parent,
        // so [p] pastes into the app window (before: the first, active one).
        d.key('p');
        await d.waitFor('substep v1 E2E_SUBSTEP_OK', {
          pane: appPane,
          timeoutMs: 15_000,
        });
        assert.ok(
          !d.capture(`${spawned}:first`).includes('E2E_SUBSTEP_OK'),
          'nothing is pasted into the first session',
        );
        d.enter(appPane);
        await d.waitFor(/^substep v1 E2E_SUBSTEP_OK$/m, {
          pane: appPane,
          timeoutMs: 15_000,
        });
        d.key('v');
        await d.waitFor('✅ contains: E2E_SUBSTEP_OK', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });

        const report = readReport(ws.dir);
        assert.match(
          report,
          /## Step 1\.1: Echo in app pane\n\n\*\*Time\*\*: [^\n]*\*\*Session\*\*: app /,
          'report.md names the inherited session',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    "spawn-own sessions: [r] pastes a rollback entry into its step's session",
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-rollback-session.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('Bootstrapping tmux sessions', { timeoutMs: 40_000 });
        await d.waitFor('deploy E2E_RBS_DEPLOY', { timeoutMs: 20_000 });
        const spawned = TmuxDriver.listSessions().find((s) =>
          s.startsWith('samaritan-'),
        );
        assert.ok(spawned, 'bootstrap must spawn a samaritan-* session');
        const appPane = `${spawned}:app`;

        // The rollback entry sets no `session:`; it inherits `app` from its
        // step. Before, the sidecar rollback bar offered no [p] at all.
        d.key('r');
        await d.waitFor("Run this step's rollback? [y/N]", {
          timeoutMs: 15_000,
        });
        d.key('y');
        // Walked as a step: the step bar's keys, numbered like a step.
        await d.waitFor('[↩ Rollback 1 · 1/1] MANUAL: Undo in app pane', {
          timeoutMs: 15_000,
        });
        await d.waitFor('p paste', { timeoutMs: 15_000 });
        d.key('p');
        await d.waitFor('undo E2E_RBS_UNDO', {
          pane: appPane,
          timeoutMs: 15_000,
        });
        assert.ok(
          !d.capture(`${spawned}:first`).includes('E2E_RBS_UNDO'),
          'nothing is pasted into the first session',
        );
        d.enter(appPane);
        await d.waitFor(/^undo E2E_RBS_UNDO$/m, {
          pane: appPane,
          timeoutMs: 15_000,
        });
        d.enter(); // ↵ done
        await d.waitFor('Rollback complete', { timeoutMs: 15_000 });
        // The only step was rolled back: the run ends and writes its log.
        await d.waitFor('Execution Summary', { timeoutMs: 15_000 });

        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        )
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        const shown = events.find(
          (e) =>
            e.type === 'step_start' &&
            e.context === 'rollback' &&
            e.command === 'echo "undo E2E_RBS_UNDO"',
        );
        // A rollback entry records the pane it was shown for (before: `default`).
        assert.match(String(shown?.session), /:app\.0$/, JSON.stringify(shown));
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a variable nothing defines is asked before the run; the answer is in the steps, the report and after resume',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-runtime-var.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        // Asked once; APP is the step's own variable, so it is not asked.
        const asked = await d.waitFor('REPORT_DATE = ', { timeoutMs: 40_000 });
        assert.ok(!asked.includes('APP = '), asked);
        d.type('2026-01-01');
        await d.waitFor('Report for 2026-01-01', { timeoutMs: 15_000 });
        await d.waitFor('echo "report web-server 2026-01-01"');

        d.type('abort');
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const sessionId = aborted.match(RESUME_HINT)?.[1] as string;
        assert.ok(sessionId, aborted.slice(-400));

        // resume keeps the answer: nothing is asked again.
        d.type(launch(ws.dir, `resume ${sessionId}`));
        await d.waitFor('Resuming session', { timeoutMs: 20_000 });
        const resumed = await d.waitFor('echo "report web-server 2026-01-01"', {
          timeoutMs: 15_000,
        });
        assert.ok(
          !resumed
            .slice(resumed.lastIndexOf('Resuming session'))
            .includes('REPORT_DATE = '),
          'asked once only',
        );
        d.enter();
        await d.waitFor('Archive 2026-01-01', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });

        const report = readReport(ws.dir);
        assert.match(report, /## Step 1: Report for 2026-01-01/);
        assert.match(report, /## Step 2: Archive 2026-01-01/);
        assert.doesNotMatch(report, /\$\{REPORT_DATE\}/);
        const first = JSON.parse(
          readFileSync(
            findFile(ws.dir, 'events.jsonl') as string,
            'utf8',
          ).split('\n')[0],
        );
        assert.strictEqual(first.type, 'session_start');
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a run.tmux_session variable nothing defines is asked too, and names the spawned session',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-runtime-tmux-name.yaml');
      const ticket = `OPS-${process.pid}-${Date.now()}`;
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('TICKET = ', { timeoutMs: 40_000 });
        d.type(ticket);
        await d.waitFor('Bootstrapping tmux sessions', { timeoutMs: 20_000 });
        await d.waitFor(`-t ${ticket}-staging`, { timeoutMs: 20_000 });
        await d.waitFor('echo "E2E_RUNTIME_TMUX_OK"', { timeoutMs: 20_000 });
        assert.ok(TmuxDriver.listSessions().includes(`${ticket}-staging`));
        d.type('abort');
        await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
      } finally {
        d.kill();
        tmux(['kill-session', '-t', `=${ticket}-staging`]);
        ws.cleanup();
      }
    },
  );

  it(
    'abort → resume: a paused session resumes at the same step under real tmux',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('Deploy App', { timeoutMs: 40_000 });

        // Abort at step 1 → paused + resume hint.
        d.type('abort');
        // Wait for the resume HINT itself, not "Run aborted" (printed one line
        // earlier): tmux can capture the screen between the two writes.
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const m = aborted.match(RESUME_HINT);
        assert.ok(
          m,
          `abort must print a resume hint with a session id; got:\n${aborted.slice(-400)}`,
        );
        const sessionId = m[1];

        // Resume → must re-enter the loop at step 1 (not re-run step 0 as done).
        d.type(launch(ws.dir, `resume ${sessionId}`));
        await d.waitFor('Resuming session', { timeoutMs: 20_000 });
        const resumed = await d.waitFor('Resuming at Step 1: Deploy App', {
          timeoutMs: 15_000,
        });
        assert.ok(
          resumed.includes('paused'),
          'resume reports the prior status was paused',
        );
        await d.waitFor('Deploy App', { timeoutMs: 15_000 });

        // Clean up: abort the resumed run.
        d.type('abort');
        await d.waitFor('Run aborted', { timeoutMs: 15_000 });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'abort → resume re-attaches the --attach pane (by stable pane id) so [v] still verifies',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create({ split: true });
      const paneId = (target: string): string =>
        tmux([
          'display-message',
          '-p',
          '-t',
          target,
          '#{pane_id}',
        ]).stdout.trim();
      try {
        const work = d.work as string;
        // The session saves the STABLE pane id, never the positional target.
        const workId = paneId(work);
        const main = paneId(d.main);
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_DEPLOY_OK"', { timeoutMs: 40_000 });
        d.type('abort');
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id, 'abort prints the resume hint');

        // No --attach on resume: the saved pane is re-attached automatically.
        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor(`Re-attached capture to tmux pane: ${workId}`, {
          timeoutMs: 30_000,
        });
        await d.waitFor(/Resuming at Step [\s\S]*\? more/, {
          timeoutMs: 15_000,
        });
        d.type('echo "deploy E2E_DEPLOY_OK"', work);
        await d.waitFor(/^deploy E2E_DEPLOY_OK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        d.key('v');
        const verified = await d.waitFor('✅ contains: E2E_DEPLOY_OK', {
          timeoutMs: 15_000,
        });
        assert.ok(!verified.includes('Verify requires an attached capture'));
        d.type('abort');
        await d.waitFor(/(Run aborted[\s\S]*){2}/, { timeoutMs: 15_000 });

        // Close the work pane: tmux renumbers the window, so the old positional
        // target (`:0.0`) now names samaritan's OWN pane. The saved id does not
        // — resume must warn that the pane is gone, never attach to itself.
        tmux(['kill-pane', '-t', workId]);
        d.type(launch(ws.dir, `resume ${id}`), main);
        await d.waitFor(`Saved tmux pane "${workId}" no longer exists`, {
          pane: main,
          timeoutMs: 30_000,
        });
        d.type('abort', main);
        await d.waitFor(/(Run aborted[\s\S]*){3}/, {
          pane: main,
          timeoutMs: 15_000,
        });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'resume after [y] sent the command: recap, scrollback verify PASS, ↵ completes without running it again',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-resume-sent.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Scale web-server', { timeoutMs: 40_000 });
        await d.waitFor('v verify', { timeoutMs: 15_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        // Stop the run while the command is still running in the work pane.
        await sleep(500);
        tmux(['send-keys', '-t', d.main, 'C-c']);
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 20_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id, 'the stop prints the resume hint');
        // The command finishes in the pane after samaritan stopped.
        await d.waitFor(/^web-server scaled E2E_SCALED_OK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });

        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor('This step was started before the run stopped', {
          timeoutMs: 30_000,
        });
        await d.waitFor('Enter sent from samaritan at', { timeoutMs: 5_000 });
        await d.waitFor('It already ran and passed', { timeoutMs: 15_000 });
        await d.waitFor('? more', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        const next = await d.waitFor('[Step 2 · 2/2]', { timeoutMs: 15_000 });
        assert.ok(
          !next.includes('Mark done anyway?'),
          'a scrollback PASS needs no stray-Enter confirmation',
        );
        // Nothing was pasted or run again in the work pane.
        const runs = d
          .capture(work)
          .split('\n')
          .filter((l) => l.trim() === 'web-server scaled E2E_SCALED_OK');
        assert.strictEqual(runs.length, 1, 'the command ran exactly once');

        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor(/(Report:[\s\S]*){2}/, { timeoutMs: 20_000 });
        const report = readReport(ws.dir);
        assert.match(
          report,
          /## Step 1: Scale web-server[\s\S]*↻ Resumed after the run stopped on this step\. Before it: pasted, Enter sent from samaritan\./,
        );
        assert.match(report, /\| 1 \| Scale web-server \| ✅ completed \|/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'resume after [y] sent the command: a scrollback FAIL leaves the step open',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-resume-sent.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('v verify', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await sleep(500);
        tmux(['send-keys', '-t', d.main, 'C-c']);
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 20_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id);
        await d.waitFor(/^web-server scaled E2E_SCALED_OK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        // The expect changed after the stop (the step list did not): the
        // output left in the pane no longer passes it.
        writeFileSync(
          ws.op,
          readFileSync(ws.op, 'utf8').replace(
            'contains: E2E_SCALED_OK',
            'contains: E2E_NOT_IN_OUTPUT',
          ),
        );

        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor('Checking the output it left in the pane', {
          timeoutMs: 30_000,
        });
        const failed = await d.waitFor('Enter=back to step', {
          timeoutMs: 15_000,
        });
        assert.ok(!failed.includes('It already ran and passed'));
        d.enter();
        await d.waitFor('Back to the step', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('n');
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor(/(Report:[\s\S]*){2}/, { timeoutMs: 20_000 });
        assert.match(
          readReport(ws.dir),
          /\| 1 \| Scale web-server \| (?!✅ completed)/,
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'resume keeps the note and evidence recorded on the step before the stop in report.md',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-resume-sent.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('? more', { timeoutMs: 40_000 });
        d.key('n');
        await d.waitFor('Note', { timeoutMs: 10_000 });
        await sleep(300);
        d.type('note before the stop');
        await d.waitFor('Note recorded', { timeoutMs: 10_000 });
        d.key('e');
        await d.waitFor('Evidence >', { timeoutMs: 10_000 });
        await sleep(300);
        d.type('evidence before the stop');
        await d.waitFor(/Description/i, { timeoutMs: 10_000 });
        await sleep(300);
        d.enter();
        await sleep(800);
        tmux(['send-keys', '-t', d.main, 'C-c']);
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 20_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id);

        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor('This step was started before the run stopped', {
          timeoutMs: 30_000,
        });
        await d.waitFor('? more', { timeoutMs: 10_000 });
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor(/(Report:[\s\S]*){2}/, { timeoutMs: 20_000 });
        const step1 = readReport(ws.dir).split('## Step 1')[1] ?? '';
        assert.match(step1, /- note before the stop/);
        assert.match(step1, /evidence before the stop/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'resume after a [p] paste that was never run: no verify from scrollback, ↵ still asks',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-resume-sent.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('v verify', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        tmux(['send-keys', '-t', d.main, 'C-c']);
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 20_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id);

        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor('The paste was not run from samaritan', {
          timeoutMs: 30_000,
        });
        const screen = await d.waitFor('? more', { timeoutMs: 15_000 });
        assert.ok(!screen.includes('It already ran and passed'));
        assert.ok(!screen.includes('Checking the output it left'));
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        // The un-run paste is still on the work pane's input line.
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('n');
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor(/(Report:[\s\S]*){2}/, { timeoutMs: 20_000 });
        assert.match(
          readReport(ws.dir),
          /↻ Resumed after the run stopped on this step\. Before it: pasted\./,
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'resume of an --attach run on an operation with sessions: re-attaches the pane, never spawns',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-sessions-local.yaml');
      const d = TmuxDriver.create({ split: true });
      const spawned = (): string[] =>
        TmuxDriver.listSessions().filter((s) => s.startsWith('samaritan-'));
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        // --attach wins over sessions: — told once, nothing spawned.
        await d.waitFor(
          'sessions: (work) are not spawned with an attached pane',
          {
            timeoutMs: 40_000,
          },
        );
        // The session's env is not applied to an attached pane: said so.
        await d.waitFor('Their env is NOT set in this pane: GREETING', {
          timeoutMs: 15_000,
        });
        await d.waitFor('echo "built v1 E2E_BUILD_OK greeting=$GREETING"', {
          timeoutMs: 15_000,
        });
        assert.deepStrictEqual(spawned(), [], 'run --attach spawns nothing');
        d.type('abort');
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const id = aborted.match(RESUME_HINT)?.[1];
        assert.ok(id, 'abort prints the resume hint');

        d.type(launch(ws.dir, `resume ${id}`));
        const resumed = await d.waitFor(
          /Re-attached capture to tmux pane: %\d+/,
          {
            timeoutMs: 30_000,
          },
        );
        assert.ok(
          !resumed.includes('Bootstrapping tmux sessions'),
          'resume must not spawn sessions: for an attached run',
        );
        assert.deepStrictEqual(spawned(), [], 'resume spawns nothing');
        await d.waitFor(/Resuming at Step [\s\S]*\? more/, {
          timeoutMs: 15_000,
        });
        d.type('echo "built v1 E2E_BUILD_OK"', work);
        await d.waitFor(/^built v1 E2E_BUILD_OK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        d.key('v');
        await d.waitFor('✅ contains: E2E_BUILD_OK', { timeoutMs: 15_000 });
        d.type('abort');
        await d.waitFor(/(Run aborted[\s\S]*){2}/, { timeoutMs: 15_000 });
      } finally {
        for (const s of spawned()) tmux(['kill-session', '-t', s]);
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'two runs on one pane: the run whose pipe was taken re-attaches and still verifies',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create({ split: true });
      // A third pane for the second samaritan run (B), below run A.
      tmux(['split-window', '-t', d.main, '-v']);
      const paneB = `${d.session}:0.2`;
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_DEPLOY_OK"', { timeoutMs: 40_000 });

        // Run B attaches to the SAME pane — tmux replaces A's pipe-pane.
        d.type(
          launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`),
          paneB,
        );
        await d.waitFor('This pane was captured by samaritan session', {
          pane: paneB,
          timeoutMs: 40_000,
        });

        d.type('echo "deploy E2E_DEPLOY_OK"', work);
        await d.waitFor(/^deploy E2E_DEPLOY_OK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });

        // A verifies: detects the takeover, re-attaches, reads scrollback.
        d.key('v');
        const verified = await d.waitFor('✅ contains: E2E_DEPLOY_OK', {
          timeoutMs: 15_000,
        });
        assert.match(verified, /was taken over by samaritan session/);
        assert.match(verified, /Pipe capture was interrupted this step/);

        // A now owns the pipe; B's exit must NOT close it.
        d.type('abort', paneB);
        await d.waitFor('Run aborted', { pane: paneB, timeoutMs: 15_000 });
        const pipe = tmux([
          'display-message',
          '-p',
          '-t',
          work,
          '#{pane_pipe}',
        ]);
        assert.strictEqual(pipe.stdout.trim(), '1', "B left A's pipe open");

        d.type('abort');
        await d.waitFor('Run aborted', { timeoutMs: 15_000 });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '--attach rollback: [g] after the last step pastes each RESOLVED command into the pane and records what the operator ran',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-rollback.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_RB_MARK"', { timeoutMs: 40_000 });

        // Complete the step (global rollback aggregates COMPLETED steps'
        // rollbacks), then trigger [g] from the all-steps-done screen. Nothing
        // ran in the pane, so ↵ asks first (stray-Enter guard).
        d.enter();
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('All steps done.', { timeoutMs: 15_000 });

        // Global rollback: preview → single-key y (no Enter) → entry 1/2.
        d.key('g');
        await d.waitFor('Run global rollback and abort the operation?');
        d.key('y');
        await d.waitFor('[↩ Rollback 1 · 1/2] MANUAL: Restore traffic', {
          timeoutMs: 15_000,
        });

        // [p] pastes the ${MARK}-resolved command WITHOUT running it.
        d.key('p');
        await d.waitFor('echo "GLOBAL_RESTORE E2E_RB_MARK"', {
          pane: work,
          timeoutMs: 15_000,
        });
        assert.ok(
          !/^GLOBAL_RESTORE E2E_RB_MARK$/m.test(d.capture(work)),
          'paste must not execute the rollback command',
        );
        d.enter(work);
        await d.waitFor(/^GLOBAL_RESTORE E2E_RB_MARK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        d.enter(); // ↵ done

        // Entry 2 (aggregated step rollback): paste, run, [v] its expect.
        await d.waitFor('[↩ Rollback 2 · 2/2]', { timeoutMs: 15_000 });
        d.key('p');
        await d.waitFor('echo "UNDO_DEPLOY E2E_RB_MARK"', {
          pane: work,
          timeoutMs: 15_000,
        });
        d.enter(work);
        await d.waitFor(/^UNDO_DEPLOY E2E_RB_MARK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        d.key('v');
        await d.waitFor('✅ contains: UNDO_DEPLOY', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Rollback complete — 2/2 step(s) run by the operator', {
          timeoutMs: 15_000,
        });
        await d.waitFor('Run aborted', { timeoutMs: 15_000 });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            '- ✅ run by operator: 1 Restore traffic — `echo "GLOBAL_RESTORE E2E_RB_MARK"` (pasted into pane)',
          ),
          report,
        );
        assert.ok(report.includes('(pasted into pane, verify ✅)'), report);
        assert.ok(
          report.includes(
            '**Status**: ✅ completed — 2/2 step(s) confirmed run',
          ),
          report,
        );
        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        );
        assert.ok(
          !events.includes('${MARK}'),
          'audit log holds resolved commands',
        );
        assert.ok(
          !events.includes('"command_sent"'),
          'nothing claimed as sent',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'completion screen: after the last step, [r] still rolls a step back',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-rollback.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_RB_MARK"', { timeoutMs: 40_000 });
        d.enter(); // complete the only step (nothing ran: the guard asks)
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('y');

        await d.waitFor('All steps done.', { timeoutMs: 15_000 });
        d.key('r');
        await d.waitFor('Roll back which step?');
        d.type('1');
        await d.waitFor('[↩ Rollback 1 · 1/1] MANUAL: Undo deploy', {
          timeoutMs: 15_000,
        });
        d.key('s'); // skip it → rollback NOT complete
        await d.waitFor(
          'Rollback NOT complete — 0/1 step(s) confirmed run, 1 skipped',
          {
            timeoutMs: 15_000,
          },
        );
        await d.waitFor(/All steps done\.[\s\S]*All steps done\./, {
          timeoutMs: 15_000,
        });
        d.enter(); // finish
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        assert.ok(
          readReport(ws.dir).includes('**Status**: ❌ NOT executed'),
          'a skipped rollback is never reported as success',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[p] then [y]: samaritan presses Enter, waits for the command, auto-verifies, report credits [y]',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Paste check', { timeoutMs: 40_000 });
        // With a pane attached the header points at [p], and the compact bar
        // shows the flow keys + `?` (copy/note/… live under it).
        await d.waitFor(
          `Command — [!] pastes and runs it in tmux pane ${work} ([p] pastes only):`,
        );
        await d.waitFor(/↵ done .*p paste .*v verify .*\? more/);

        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        await d.waitFor(/y run it .*↵ done/);
        assert.ok(
          !d.capture(work).includes('PASTE_EXECMARK'),
          'nothing runs on [p] alone',
        );
        d.key('y');
        await d.waitFor('Enter sent to', { timeoutMs: 15_000 });
        await d.waitFor('PASTE_EXECMARK', { pane: work, timeoutMs: 15_000 });
        // No [v]: verify runs by itself once the command is back at the prompt.
        const main = await d.waitFor(
          /Finished\.[\s\S]*✅ contains: PASTE_EXECMARK[\s\S]*Verify passed/,
          { timeoutMs: 15_000 },
        );
        assert.ok(!main.includes('❌'), 'no premature FAIL before it finished');
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        assert.ok(
          readReport(ws.dir).includes('⏎ Enter sent from samaritan `[y]`'),
          'the report credits samaritan for pressing Enter',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'needs: the prerequisite runs first in the same pane, the step comes back, abort → resume comes back too',
    { skip, timeout: 180_000 },
    async () => {
      const ws = workspace('e2e-needs.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        // Start at Step 3: the derivation (Step 1) is recorded as skipped.
        d.type(
          launch(
            ws.dir,
            `run ${ws.op} --env staging --attach ${work} --from-step 3`,
          ),
        );
        await d.waitFor('This step needs: Step 1: Derive service name', {
          timeoutMs: 40_000,
        });
        await d.waitFor('Enter=run Step 1: Derive service name first');
        d.enter();
        await d.waitFor(
          'Next     : back to Step 3: Update service (it needs this step)',
          { timeoutMs: 15_000 },
        );
        await d.waitFor(/↵ done .*\? more/);
        // Abort while the prerequisite is up.
        await d.quit();
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const sessionId = (aborted.match(RESUME_HINT) as RegExpMatchArray)[1];

        d.type(launch(ws.dir, `resume ${sessionId}`));
        await d.waitFor('Resuming at Step 1: Derive service name', {
          timeoutMs: 30_000,
        });
        await d.waitFor(
          'Then back to Step 3: Update service (it needs this step).',
        );
        await d.waitFor(/↵ done .*\? more/, { timeoutMs: 15_000 });
        // Run the derivation in the work pane: it sets SERVICE_NAME there.
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('✅ contains: derived web-blue', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Back at Step 3: Update service.', {
          timeoutMs: 15_000,
        });
        await d.waitFor(/\[Step 3 · \d+\/\d+\][\s\S]*\? more/, {
          timeoutMs: 15_000,
        });
        // The variable reached this step through the pane's shell.
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('✅ contains: updating web-blue', {
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Session resumed and completed', {
          timeoutMs: 20_000,
        });

        const report = readReport(ws.dir);
        assert.ok(report.includes('Steps completed: 2/3'), report);
        assert.ok(
          report.includes('⛓ Run first: Step 3: Update service needs it'),
          report,
        );
        assert.ok(
          report.includes('⛓ Its needs ran first: Step 1: Derive service name'),
          report,
        );
        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        );
        // Run-once: the derivation completed exactly once.
        assert.strictEqual(
          events
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
            .filter((e) => e.type === 'step_complete' && e.step === 0).length,
          1,
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'needs: y at the gate starts the step without its prerequisite, which never runs',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-needs.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(
          launch(
            ws.dir,
            `run ${ws.op} --env staging --attach ${work} --from-step 3`,
          ),
        );
        await d.waitFor('Enter=run Step 1: Derive service name first', {
          timeoutMs: 40_000,
        });
        // The gate reads a line on a TTY too: `y` then Enter.
        d.type('y');
        await d.waitFor(/\[Step 3 · \d+\/\d+\][\s\S]*\? more/, {
          timeoutMs: 15_000,
        });
        // Without the derivation the variable is unset in the pane.
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor(/SERVICE_NAME: parameter (null or )?not set/, {
          pane: work,
          timeoutMs: 15_000,
        });
        await d.waitFor('Assertion failed', { timeoutMs: 15_000 });
        d.enter(); // back to the step bar
        await d.waitFor('Back to the step', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        await d.quit();
        await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            '⚠️ Started without its needs: Step 1: Derive service name',
          ),
          report,
        );
        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        )
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
        assert.ok(
          !events.some((e) => e.type === 'step_start' && e.step === 0),
          'the prerequisite never started',
        );
        assert.ok(!events.some((e) => e.action === 'needs_goto'));
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'needs in a rollback list: [r] → skip the derivation → the undo entry walks it first in the same pane, then comes back',
    { skip, timeout: 180_000 },
    async () => {
      const ws = workspace('e2e-needs-rollback.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Deploy the new version.', { timeoutMs: 40_000 });
        d.enter(); // the step has no command: ↵ completes it
        await d.waitFor('All steps done.', { timeoutMs: 15_000 });
        d.key('r');
        await d.waitFor('Roll back which step?');
        d.type('1');
        await d.waitFor('MANUAL: Derive service name', { timeoutMs: 15_000 });
        d.key('s'); // skip the derivation entry
        await d.waitFor(
          'This step needs: Rollback 1: Derive service name (skipped)',
          { timeoutMs: 15_000 },
        );
        await d.waitFor('Enter=run Rollback 1: Derive service name first');
        d.enter();
        await d.waitFor(
          /\[↩ Rollback 1 · \d+\/\d+\] MANUAL: Derive service name[\s\S]*back to Rollback 2: Undo the deploy/,
          { timeoutMs: 15_000 },
        );
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('✅ contains: derived web-blue', { timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Back at Rollback 2: Undo the deploy.', {
          timeoutMs: 15_000,
        });
        // The variable the derivation set reached the undo through the pane.
        d.key('p');
        await d.waitFor(/\[y\] to run it[\s\S]*\[y\] to run it/, {
          timeoutMs: 15_000,
        });
        d.key('y');
        await d.waitFor('✅ contains: undoing web-blue', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Rollback complete', { timeoutMs: 15_000 });
        await d.waitFor(/All steps done\.[\s\S]*All steps done\./, {
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            '⛓ Its needs ran first: Rollback 1: Derive service name',
          ),
          report,
        );
        assert.ok(
          report.includes('⛓ Run first: Rollback 2: Undo the deploy needs it'),
          report,
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'rollback [p] then [y]: Enter sent for the rollback entry, auto-verified, credited in the report',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-rollback.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "deploy E2E_RB_MARK"', { timeoutMs: 40_000 });
        d.enter(); // complete the only step (nothing ran: the guard asks)
        await d.waitFor('Mark done anyway?', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('All steps done.', { timeoutMs: 15_000 });
        d.key('r');
        await d.waitFor('Roll back which step?');
        d.type('1');
        await d.waitFor('[↩ Rollback 1 · 1/1] MANUAL: Undo deploy', {
          timeoutMs: 15_000,
        });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor(/^UNDO_DEPLOY E2E_RB_MARK$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        // Auto-verify of the rollback entry's expect — no [v] needed.
        await d.waitFor('✅ contains: UNDO_DEPLOY', { timeoutMs: 15_000 });
        d.enter(); // ↵ done
        await d.waitFor('Rollback complete — 1/1', { timeoutMs: 15_000 });
        await d.waitFor(/All steps done\.[\s\S]*All steps done\./, {
          timeoutMs: 15_000,
        });
        // Two bare Enters closer than ENTER_DEBOUNCE_MS are a double press
        // (#116): the second is ignored. A person reads the new screen first.
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        assert.ok(
          readReport(ws.dir).includes(
            '(pasted into pane, Enter sent from samaritan `[y]`, verify ✅)',
          ),
          readReport(ws.dir),
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'failed verify: y=re-run pastes + runs the command again and re-verifies; ↵ with nothing run asks first',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-rerun.yaml');
      const d = TmuxDriver.create({ split: true });
      const work = d.work as string;
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Env status', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        // First run: still LAUNCHING → the failure prompt offers y=re-run.
        await d.waitFor('Assertion failed. [y=re-run', { timeoutMs: 15_000 });
        await d.waitFor(/^STATUS_LAUNCHING$/m, { pane: work });

        // ONE key: paste again + guarded Enter + wait + verify again.
        d.key('y');
        await d.waitFor('Pasted again into', { timeoutMs: 15_000 });
        await d.waitFor('Verify passed', { timeoutMs: 15_000 });
        assert.strictEqual(
          (d.capture(work).match(/^STATUS_READY$/gm) ?? []).length,
          1,
          'the command ran exactly once more',
        );
        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        );
        assert.strictEqual(
          (events.match(/"action":"enter_sent"/g) ?? []).length,
          2,
          'each run is its own audited Enter',
        );

        // ↵ completes step 1. The next ↵ lands on step 2 with nothing pasted
        // or run in the pane: asked, not silently confirmed.
        d.enter();
        await d.waitFor('MANUAL: Next step', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Nothing was pasted or run', { timeoutMs: 15_000 });
        d.key('n');
        await sleep(500);
        assert.ok(
          !d.capture().includes('Operation completed'),
          'n keeps the operator on step 2',
        );
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor(/Mark done anyway\?[\s\S]*Mark done anyway\?/, {
          timeoutMs: 15_000,
        });
        d.key('y');
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            'Marked done with nothing pasted or run in the attached pane',
          ),
          'the override is recorded on step 2',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[y] on a slow command: any key stops waiting, [v] later still verifies',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-slow-run.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Slow rollout', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('Running… verify follows', { timeoutMs: 15_000 });
        d.key('z'); // any key: hand the bar back while it still runs
        await d.waitFor('Stopped waiting', { timeoutMs: 15_000 });
        assert.ok(!d.capture().includes('❌'), 'no verify while it runs');
        await d.waitFor(/^SLOW_DONE$/m, { pane: work, timeoutMs: 20_000 });
        d.key('v');
        await d.waitFor('✅ contains: SLOW_DONE', { timeoutMs: 15_000 });
        assert.ok(
          !/> z/.test(d.capture()),
          'the stop key must not leak into the next prompt',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'q after "stop waiting" only asks: n / Enter / any key keep the run, y aborts (resumable), Ctrl+C at the wait still saves',
    { skip, timeout: 150_000 },
    async () => {
      // Operator feedback on a sidecar run: a key pressed to stop waiting,
      // then `q`, ended the run with no prompt. A single `q` now asks first.
      const ws = workspace('e2e-slow-run.yaml');
      const d = TmuxDriver.create({ split: true });
      const count = (s: string, re: RegExp): number =>
        (s.match(re) ?? []).length;
      const ASKED = /Abort this run\? \[y\/N\]/g;
      const DECLINED = /Not aborted — back at the step/g;
      const events = (): Array<Record<string, any>> => {
        const path = findFile(ws.dir, 'events.jsonl') as string;
        return readFileSync(path, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
      };
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Slow rollout', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('Running… verify follows', { timeoutMs: 15_000 });
        d.key(' '); // stop waiting while the command still runs
        await d.waitFor('Stopped waiting', { timeoutMs: 15_000 });

        // q then n, q then Enter, q then any other key: back at the bar.
        for (const [k, answer] of [
          [1, 'n'],
          [2, 'Enter'],
          [3, 'x'],
        ] as const) {
          d.key('q');
          await d.waitFor((s) => count(s, ASKED) === k);
          if (answer === 'Enter') d.enter();
          else d.key(answer);
          await d.waitFor((s) => count(s, DECLINED) === k);
        }
        assert.ok(!d.capture().includes('aborted by operator'));
        assert.ok(
          !events().some((e) => e.type === 'session_end'),
          'the run is still going',
        );

        // Run state unchanged: the same step, and its command verifies.
        await d.waitFor(/^SLOW_DONE$/m, { pane: work, timeoutMs: 20_000 });
        d.key('v');
        await d.waitFor('✅ contains: SLOW_DONE', { timeoutMs: 15_000 });
        assert.strictEqual(
          events().filter((e) => e.type === 'step_start').length,
          1,
        );

        // q then y: aborted, recorded, resumable.
        await d.quit();
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        const id = RESUME_HINT.exec(aborted)?.[1] as string;
        assert.ok(aborted.includes('Execution aborted by operator'));
        assert.strictEqual(
          events().find((e) => e.type === 'session_end')?.status,
          'cancelled',
        );
        assert.match(
          readReport(ws.dir),
          /^- Aborted at Step 1: Slow rollout$/m,
        );

        // Ctrl+C at the wait is unchanged: saves and aborts, no question.
        d.type('clear');
        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor(/Resuming at Step [\s\S]*\? more/, {
          timeoutMs: 40_000,
        });
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('Running… verify follows', { timeoutMs: 15_000 });
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        assert.ok(!d.capture().includes('Abort this run?'));
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a stray key while the command still runs: [!] / ↵ / s ask first, [r] asks before its rollback, nothing reaches the program',
    { skip, timeout: 120_000 },
    async () => {
      // A program waiting for input after "any key: stop waiting": a stray
      // `!` pasted the command into it and pressed Enter, so the program
      // took the command text as its answer.
      const ws = workspace('e2e-busy-pane.yaml');
      const d = TmuxDriver.create({ split: true });
      const count = (s: string, re: RegExp): number =>
        (s.match(re) ?? []).length;
      const events = (): Array<Record<string, any>> =>
        readFileSync(findFile(ws.dir, 'events.jsonl') as string, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l));
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Ask for the release tag', { timeoutMs: 40_000 });
        d.key('!');
        await d.waitFor('Release tag:', { pane: work, timeoutMs: 15_000 });
        await d.waitFor('Running…', { timeoutMs: 15_000 });
        d.key(' '); // stop waiting: the program still waits for input
        await d.waitFor('Stopped waiting', { timeoutMs: 15_000 });

        // [!] again: asks; any other key = nothing pasted.
        d.key('!');
        await d.waitFor('Paste anyway? [y/N]', { timeoutMs: 15_000 });
        d.key(' ');
        await d.waitFor('Nothing pasted', { timeoutMs: 15_000 });
        // ↵ and s ask too; n / any key = back at the step.
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Mark done anyway? [y/N]', { timeoutMs: 15_000 });
        d.key('n');
        await d.waitFor(
          (s) => count(s, /Back to the step\. Wait for it/g) === 1,
        );
        d.key('s');
        await d.waitFor('Skip anyway? [y/N]', { timeoutMs: 15_000 });
        d.key('x');
        await d.waitFor(
          (s) => count(s, /Back to the step\. Wait for it/g) === 2,
        );
        // [r] previews the step's rollback and asks.
        d.key('r');
        await d.waitFor("Run this step's rollback? [y/N]", {
          timeoutMs: 15_000,
        });
        assert.ok(d.capture().includes('$ echo UNDO_TAG'));
        d.key('n');
        await d.waitFor('Rollback not started', { timeoutMs: 15_000 });

        // The program got nothing; the run state did not move.
        assert.strictEqual(
          count(d.capture(work), /read -p/g),
          1,
          'the command was not pasted into the running program',
        );
        const types = events().map((e) => e.type);
        for (const t of ['step_complete', 'step_skip', 'rollback_start'])
          assert.ok(!types.includes(t), `no ${t}`);
        assert.ok(!d.capture(work).includes('UNDO_TAG\n'));

        // Answer the program: the pane is back at its prompt, nothing asks.
        d.type('v1.2.3', work);
        await d.waitFor(/^TAG=v1\.2\.3$/m, { pane: work, timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Close out', { timeoutMs: 15_000 });
        d.key('!');
        await d.waitFor(/^BYE_DONE$/m, { pane: work, timeoutMs: 15_000 });
        assert.strictEqual(count(d.capture(), /Mark done anyway\?/g), 1);
        assert.strictEqual(count(d.capture(), /Paste anyway\?/g), 1);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'failed verify: o then a bare Enter does not override; a reason does',
    { skip, timeout: 90_000 },
    async () => {
      const ws = workspace('e2e-override.yaml');
      const d = TmuxDriver.create({ split: true });
      const overrides = (): Array<Record<string, any>> =>
        readFileSync(findFile(ws.dir, 'events.jsonl') as string, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((e) => e.action === 'override');
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Check web-server health', { timeoutMs: 40_000 });
        d.key('!');
        await d.waitFor('o=override with reason', { timeoutMs: 20_000 });
        d.key('o');
        await d.waitFor('Reason for override (Enter = cancel):');
        d.enter(); // a stray Enter: no reason, no override
        await d.waitFor('No reason given — not overridden.');
        assert.strictEqual(overrides().length, 0);
        await d.waitFor(/o=override with reason[\s\S]*o=override with reason/);
        d.key('o');
        await d.waitFor(
          /Reason for override[\s\S]*Reason for override \(Enter = cancel\): $/m,
        );
        d.type('degraded is expected during the drill');
        await d.waitFor('Override accepted.');
        const [ov] = overrides();
        assert.strictEqual(ov?.reason, 'degraded is expected during the drill');
        await d.quit();
        await d.waitFor(RESUME_HINT, { timeoutMs: 15_000 });
        assert.match(readReport(ws.dir), /OVERRIDDEN/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[y] refuses unless the pane is exactly as the paste left it (copy-mode, typed input, synchronize-panes)',
    { skip, timeout: 150_000 },
    async () => {
      const ws = workspace('e2e-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      const runs = (): number =>
        (d.capture(work).match(/^PASTE_EXECMARK$/gm) ?? []).length;
      const work = d.work as string;
      const refusals = (): number =>
        (d.capture().match(/Enter NOT sent/g) ?? []).length;
      const window = work.replace(/\.\d+$/, '');
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Paste check', { timeoutMs: 40_000 });

        // 1. Copy-mode would swallow Enter: refused, stays armed, and works
        //    once the pane leaves copy-mode.
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        tmux(['copy-mode', '-t', work]);
        d.key('y');
        await d.waitFor('Enter NOT sent: the pane is in copy/view mode');
        assert.strictEqual(runs(), 0, 'refused [y] must not run anything');
        tmux(['send-keys', '-t', work, '-X', 'cancel']);
        d.key('y');
        await d.waitFor('Verify passed', { timeoutMs: 15_000 });
        assert.strictEqual(runs(), 1);

        // 2. The operator typed in the pane after the paste: refused.
        d.key('p');
        await d.waitFor(/\[y\] to run it[\s\S]*\[y\] to run it/, {
          timeoutMs: 15_000,
        });
        d.key(' #edited', work);
        await d.waitFor('#edited', { pane: work });
        d.key('y');
        await d.waitFor(
          'Enter NOT sent: the pane printed output since the paste',
        );
        assert.strictEqual(runs(), 1, 'an edited command is never run');

        // 3. synchronize-panes would send Enter to every pane: refused.
        tmux(['send-keys', '-t', work, 'C-c']);
        await sleep(300);
        d.key('p');
        await d.waitFor(/(\[y\] to run it[\s\S]*){3}/, { timeoutMs: 15_000 });
        tmux(['set-window-option', '-t', window, 'synchronize-panes', 'on']);
        const before = refusals();
        d.key('y');
        await d.waitFor(/synchronize-panes is on/, { timeoutMs: 15_000 });
        assert.strictEqual(refusals(), before + 1);
        tmux(['set-window-option', '-t', window, 'synchronize-panes', 'off']);
        assert.strictEqual(runs(), 1, 'nothing ran while synchronized');
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[p] multi-line paste: pastes straight away on every step, no confirm prompt',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-multiline-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('MULTILINE_ONE', { timeoutMs: 40_000 });

        for (const [mark, out] of [
          ['MULTILINE_ONE', /^FIRST MULTILINE_ONE$/m],
          ['MULTILINE_TWO', /^SECOND MULTILINE_TWO$/m],
        ] as const) {
          d.key('p');
          // The block lands in the work pane with no question asked first.
          await d.waitFor(mark, { pane: work, timeoutMs: 15_000 });
          assert.ok(!out.test(d.capture(work)), 'paste must not execute');
          d.enter(work);
          await d.waitFor(out, { pane: work });
          d.enter(); // complete the step
        }
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 15_000,
        });
        const main = d.capture();
        assert.ok(!main.includes('Paste it?'), main);
        assert.ok(!main.includes('Multi-line command'), main);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[p] paste keeps a CRLF backslash-continuation block intact (no blank line, one command)',
    { skip, timeout: 60_000 },
    async () => {
      // Regression: tmux paste-buffer rewrites LF→CR, so a `\\\r\n` line end
      // arrived as `\\\r\r` — readline drew a blank line after each `\\` and the
      // continuation broke into separate commands (`b: command not found`).
      const d = TmuxDriver.create({ width: 120, height: 20 });
      try {
        d.type("exec env -i TERM=screen PS1='$ ' bash --norc --noprofile");
        await d.waitFor(/^\$ $/m);
        new TmuxPaneCapture('e2e-paste', d.main).pasteCommand(
          '',
          'echo a \\\r\n  --arg src x \\\r\n  b\r\n',
        );
        const pasted = await d.waitFor(/ {2}b$/m);
        assert.match(
          pasted,
          /echo a \\\n {2}--arg src x \\\n {2}b/,
          'pasted block must keep its line breaks with no blank line inserted',
        );
        // Nothing ran yet — the operator presses Enter.
        assert.ok(!/^a --arg src x b$/m.test(pasted), 'paste must not execute');
        d.enter();
        const ran = await d.waitFor(/^a --arg src x b$/m);
        assert.ok(!ran.includes('command not found'), 'continuation intact');
      } finally {
        d.kill();
      }
    },
  );

  it(
    '[y] on a polling loop behind a hop: "still running", not a failure; [e] captures the pane',
    {
      skip:
        skip || (process.platform !== 'linux' && 'needs util-linux script -c'),
      timeout: 150_000,
    },
    async () => {
      const ws = workspace('e2e-poll-loop.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        // `script` keeps ONE program in front of the pane, like ssh to a
        // bastion: the loop's silent sleep looks finished to the quiet
        // fallback (a failure seen in a real run).
        d.type('script -q -c "bash --norc --noprofile" /dev/null', work);
        await sleep(1000);
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Wait for web-server', { timeoutMs: 40_000 });
        // Printed a few lines after the heading: wait for it, never read once.
        await d.waitFor('Flow: ! pastes the command into the pane and runs it');
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        const dialog = await d.waitFor(
          '⏳ Command may still be running — output not final yet. [v=re-verify',
          { timeoutMs: 20_000 },
        );
        assert.ok(dialog.includes('the command may still be running'));
        assert.ok(!dialog.includes('Assertion failed'), 'not called a failure');
        assert.ok(
          !/may still be running.*y=re-run/.test(dialog),
          'no re-run into a running command',
        );
        d.enter(); // Enter = back to the step, the run goes on
        await d.waitFor('Back to the step — not marked done');
        await d.waitFor(/^web-server: rollout ready$/m, {
          pane: work,
          timeoutMs: 30_000,
        });
        d.key('v');
        await d.waitFor('✅ contains: web-server: rollout ready', {
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('[Step 2 · 2/2]');
        await d.waitFor('e evidence'); // required + missing: [e] is in the bar
        d.key('e');
        await d.waitFor(
          '↵ alone    capture the pane screen (no new output this step)',
        );
        await d.waitFor('Evidence > ');
        d.enter();
        await d.waitFor('Description (optional');
        d.enter();
        await d.waitFor('📎 Evidence recorded: pane output');
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Report:', { timeoutMs: 20_000 });
        // Step 2's evidence is the pane screen, holding step 1's final line.
        const report = readReport(ws.dir);
        const step2 = report.slice(report.indexOf('Record web-server status'));
        assert.match(step2, /web-server: rollout ready/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  // Seen in a real run: a multi-line paste at the evidence prompt kept only
  // its first line; line 2 became the description and the rest were read by
  // the step bar, where a one-letter line fired that action key.
  it(
    '[e] multi-line paste is ONE evidence item (bracketed and plain paste)',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('evidence-kinds.yaml');
      const d = TmuxDriver.create({ split: true });
      const paste = (text: string, bracketed: boolean): void => {
        tmux(['set-buffer', '-b', 'sam-e2e-paste', '--', text]);
        tmux([
          'paste-buffer',
          '-d',
          ...(bracketed ? ['-p'] : []),
          '-b',
          'sam-e2e-paste',
          '-t',
          d.main,
        ]);
      };
      const recorded = async (count: number): Promise<void> => {
        await d.waitFor(
          new RegExp(`(📎 Evidence recorded[\\s\\S]*){${count}}`),
        );
      };
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('[Step 1 · 1/2]');
        await d.waitFor('Evidence : required — screenshot');

        // Bracketed paste (what tmux and modern terminals send): `s` and
        // `q` lines would skip the step / abort the run if they leaked.
        d.key('e');
        await d.waitFor('Evidence > ');
        paste('web-server: 3/3 ready\ns\n\nq\nlast line\n', true);
        await d.waitFor('last line');
        d.enter();
        await d.waitFor('Recording text, 5 lines');
        await d.waitFor('Description (optional');
        d.type('pod status');
        await recorded(1);

        // A terminal without bracketed paste delivers one burst of keys.
        d.key('e');
        await d.waitFor(/(Evidence > [\s\S]*){2}/);
        paste('alpha line\ns\nomega line', false);
        await d.waitFor('omega line');
        d.enter();
        await d.waitFor('Recording text, 3 lines');
        d.enter(); // no description
        await recorded(2);

        // Still on step 1, not skipped, not aborted.
        const screen = d.capture();
        assert.ok(
          !screen.includes('[Step 2'),
          'no pasted line reached the bar',
        );
        assert.ok(!screen.includes('Execution aborted'), 'run still going');

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('[Step 2 · 2/2]');
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor('Report:', { timeoutMs: 20_000 });

        const report = readReport(ws.dir);
        assert.ok(
          report.includes(
            '**Evidence**: text — pod status\n\n```text\nweb-server: 3/3 ready\ns\n\nq\nlast line\n```',
          ),
          report,
        );
        assert.ok(
          report.includes('```text\nalpha line\ns\nomega line\n```'),
          report,
        );
        assert.match(report, /Step 1: Announce the deploy\n/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  // A minimal valid-looking PNG header: enough for the type sniffing.
  const PNG_BYTES = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  /** Wait until the run has printed `count` "Evidence recorded" lines. */
  const evidenceRecorded = (d: TmuxDriver, count: number): Promise<string> =>
    d.waitFor(new RegExp(`(📎 Evidence recorded[\\s\\S]*){${count}}`));
  /** Wait for the `count`-th `Evidence > ` prompt. */
  const evidencePrompt = (d: TmuxDriver, count: number): Promise<string> =>
    d.waitFor(new RegExp(`(Evidence > [\\s\\S]*){${count}}`));
  const runEvidenceDir = (dir: string): string => {
    const report = findFile(dir, 'report.md');
    assert.ok(report, `report.md not found under ${dir}`);
    return join(report, '..', 'evidence');
  };

  // Operator feedback: a screenshot attached with [e] did not open from the
  // report, and a URL could only be recorded as "command output".
  it(
    '[e] kinds: dragged file with a space, URL, Esc, missing path, approval step',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('evidence-kinds.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const shot = join(ws.dir, 'dash board.png');
        writeFileSync(shot, PNG_BYTES);
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('[Step 1 · 1/2]');

        // A file dragged into the terminal arrives as a quoted path.
        d.key('e');
        await evidencePrompt(d, 1);
        d.type(`'${shot}'`);
        await d.waitFor('Recording screenshot dash board.png');
        await d.waitFor('Description (optional');
        d.type('Dashboard after deploy');
        await evidenceRecorded(d, 1);

        // A URL is a link, and the step is told it asked for a screenshot.
        d.key('e');
        await evidencePrompt(d, 2);
        d.type('https://ci.example.com/job/web-server-deploy/42/console');
        await d.waitFor('Recording link https://ci.example.com');
        d.type('CI build');
        await evidenceRecorded(d, 2);
        await d.waitFor('asks for screenshot; recorded: link');
        assert.strictEqual(
          d.capture().split('asks for screenshot; recorded:').length - 1,
          1,
          'the screenshot itself gets no mismatch note',
        );

        // Esc cancels; a path that is not there records nothing.
        d.key('e');
        await evidencePrompt(d, 3);
        tmux(['send-keys', '-t', d.main, 'Escape']);
        await d.waitFor('Cancelled — no evidence recorded', {
          timeoutMs: 10_000,
        });
        d.key('e');
        await evidencePrompt(d, 4);
        d.type('/nope/missing.png');
        await d.waitFor('File not found: /nope/missing.png');

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('[Step 2 · 2/2] APPROVAL');

        // The approval bar has the same gate and the same [e].
        d.type('approve');
        await d.waitFor('This step requires evidence');
        d.key('e');
        await evidencePrompt(d, 5);
        d.type('reviewed with bob, no open alerts');
        await d.waitFor('Recording text, 1 line');
        d.enter();
        await evidenceRecorded(d, 3);
        d.type('approve');
        await d.waitFor('Rationale (optional)');
        d.enter();
        // Both steps completed (the evidence-required one used to stay
        // `waiting`), so the one with a rollback is offered on the
        // completion screen: finish from there.
        await d.waitFor('All steps done.', { timeoutMs: 20_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Report:', { timeoutMs: 20_000 });

        const report = readReport(ws.dir);
        const [stored, ...others] = readdirSync(runEvidenceDir(ws.dir));
        assert.deepStrictEqual(others, [], 'only the one attached file');
        assert.match(stored, /^[0-9a-f]{8}-dash-board\.png$/);
        assert.ok(
          report.includes(`![Dashboard after deploy](evidence/${stored})`),
          report,
        );
        assert.ok(
          readFileSync(join(runEvidenceDir(ws.dir), stored)).equals(PNG_BYTES),
          'the copy beside the report is the file',
        );
        assert.ok(
          report.includes(
            '**Evidence**: link — CI build\n\n<https://ci.example.com/job/web-server-deploy/42/console>',
          ),
          report,
        );
        assert.ok(
          report.includes('```text\nreviewed with bob, no open alerts\n```'),
          report,
        );
        assert.ok(!report.includes('missing.png'), report);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  // The OS clipboard helper is replaced by a stand-in on PATH, so this
  // covers the key, the prompt, the file and the report: not the real
  // helper. Linux only (macOS would run the real osascript).
  it(
    '[e] Ctrl+V takes the image on the clipboard (stand-in helper)',
    {
      skip: skip || (process.platform === 'linux' ? false : 'linux only'),
      timeout: 120_000,
    },
    async () => {
      const ws = workspace('evidence-kinds.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const bin = join(ws.dir, 'bin');
        mkdirSync(bin);
        const clip = join(bin, 'clipboard.bin');
        writeFileSync(
          join(bin, 'xclip'),
          '#!/bin/sh\ncat "$(dirname "$0")/clipboard.bin"\n',
        );
        chmodSync(join(bin, 'xclip'), 0o755);
        writeFileSync(clip, 'just some copied text');

        d.type(
          `cd ${ROOT} && HOME=${ws.dir} DISPLAY=:99 WAYLAND_DISPLAY= PATH=${bin}:$PATH ${TSX} ${CLI} run ${ws.op} --env staging --attach ${d.work}`,
        );
        await d.waitFor('[Step 1 · 1/2]');

        // Text on the clipboard is not an image: nothing recorded.
        d.key('e');
        await evidencePrompt(d, 1);
        await d.waitFor('Ctrl+V     the screenshot on your clipboard');
        tmux(['send-keys', '-t', d.main, 'C-v']);
        await d.waitFor('No image taken: the clipboard holds no image');
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('This step requires evidence');

        writeFileSync(clip, PNG_BYTES);
        d.key('e');
        await evidencePrompt(d, 2);
        tmux(['send-keys', '-t', d.main, 'C-v']);
        await d.waitFor('Recording screenshot from the clipboard');
        await d.waitFor('Description (optional');
        d.type('Alert panel');
        await evidenceRecorded(d, 1);
        assert.ok(
          !d.capture().includes('asks for screenshot; recorded'),
          'a clipboard image is the screenshot the step asked for',
        );

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('[Step 2 · 2/2]');
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor('Report:', { timeoutMs: 20_000 });

        const [stored, ...others] = readdirSync(runEvidenceDir(ws.dir));
        assert.deepStrictEqual(others, [], 'the failed attempt left no file');
        assert.match(stored, /^[0-9a-f]{8}-clipboard\.png$/);
        assert.ok(
          readFileSync(join(runEvidenceDir(ws.dir), stored)).equals(PNG_BYTES),
        );
        assert.ok(
          readReport(ws.dir).includes(`![Alert panel](evidence/${stored})`),
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  // A Mac terminal sends NOTHING for Cmd+V when the clipboard holds an image
  // or a copied file, so the prompt cannot wait for a paste: the run looks
  // at the clipboard when the step starts and again at [e] / ↵. The stand-in
  // xclip answers TARGETS and text/uri-list like the real one (the probe's
  // Linux path); the macOS probe script is not run here.
  it(
    '[e] offers a screenshot or file copied during the step (Cmd+V sends nothing)',
    {
      skip: skip || (process.platform === 'linux' ? false : 'linux only'),
      timeout: 120_000,
    },
    async () => {
      const ws = workspace('evidence-kinds.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const bin = join(ws.dir, 'bin');
        mkdirSync(bin);
        writeFileSync(
          join(bin, 'xclip'),
          [
            '#!/bin/sh',
            'd="$(dirname "$0")"',
            'case "$*" in',
            '  *TARGETS*) cat "$d/targets" ;;',
            '  *text/uri-list*) cat "$d/uri" ;;',
            '  *) cat "$d/clipboard.bin" ;;',
            'esac',
            '',
          ].join('\n'),
        );
        chmodSync(join(bin, 'xclip'), 0o755);
        const copyText = () => {
          writeFileSync(join(bin, 'targets'), 'TARGETS\nUTF8_STRING\n');
          writeFileSync(join(bin, 'clipboard.bin'), 'some text');
        };
        copyText();

        d.type(
          `cd ${ROOT} && HOME=${ws.dir} DISPLAY=:99 WAYLAND_DISPLAY= PATH=${bin}:$PATH ${TSX} ${CLI} run ${ws.op} --env staging --attach ${d.work}`,
        );
        await d.waitFor(/\[Step 1 · 1\/2\][\s\S]*\? more/);

        // A screenshot copied to the clipboard during the step; Cmd+V would
        // send nothing, so the operator only presses ↵.
        writeFileSync(join(bin, 'targets'), 'TARGETS\nimage/png\n');
        writeFileSync(join(bin, 'clipboard.bin'), PNG_BYTES);
        d.key('e');
        await d.waitFor('📋 On your clipboard: the screenshot you just copied');
        await d.waitFor('↵ alone    attach the screenshot you just copied');
        await evidencePrompt(d, 1);
        d.enter();
        await d.waitFor('Recording screenshot from the clipboard');
        await d.waitFor('Description (optional');
        d.type('Alert panel');
        await evidenceRecorded(d, 1);

        // Taken once: the next [e] does not offer the same copy on ↵.
        d.key('e');
        await d.waitFor('(on it now: screenshot, not a new copy)');
        await evidencePrompt(d, 2);
        tmux(['send-keys', '-t', d.main, 'Escape']);
        await d.waitFor(/(Cancelled — no evidence recorded[\s\S]*){1}/);

        // A file copied in the file manager: Ctrl+V takes the FILE (on a
        // Mac its icon is on the clipboard too, as an image).
        const shot = join(ws.dir, 'alert shot.png');
        writeFileSync(shot, PNG_BYTES);
        writeFileSync(
          join(bin, 'uri'),
          `file://${shot.replace(/ /g, '%20')}\r\n`,
        );
        writeFileSync(
          join(bin, 'targets'),
          'TARGETS\ntext/uri-list\nimage/png\n',
        );
        d.key('e');
        await d.waitFor('attach the file alert shot.png you just copied');
        await evidencePrompt(d, 3);
        tmux(['send-keys', '-t', d.main, 'C-v']);
        await d.waitFor('Recording screenshot alert shot.png');
        await d.waitFor(/(Description \(optional[\s\S]*){2}/);
        d.enter();
        await evidenceRecorded(d, 2);

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('[Step 2 · 2/2]');
        tmux(['send-keys', '-t', d.main, 'C-c']);
        await d.waitFor('Report:', { timeoutMs: 20_000 });

        const stored = readdirSync(runEvidenceDir(ws.dir)).sort();
        assert.strictEqual(stored.length, 2, stored.join(', '));
        const report = readReport(ws.dir);
        const clip = stored.find((f) => f.endsWith('-clipboard.png'));
        const file = stored.find((f) => f.endsWith('-alert-shot.png'));
        assert.ok(clip && file, stored.join(', '));
        assert.ok(report.includes(`![Alert panel](evidence/${clip})`), report);
        assert.ok(report.includes(`(evidence/${file})`), report);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'abort → resume keeps the evidence; [x] deletes the stored copy and the gate returns',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('evidence-kinds.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const shot = join(ws.dir, 'dashboard.png');
        writeFileSync(shot, PNG_BYTES);
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('[Step 1 · 1/2]');
        d.key('e');
        await evidencePrompt(d, 1);
        d.type(shot);
        await d.waitFor('Description (optional');
        d.enter();
        await evidenceRecorded(d, 1);
        await d.quit();
        const aborted = await d.waitFor(RESUME_HINT);
        const sessionId = aborted.match(RESUME_HINT)?.[1] as string;
        const [stored] = readdirSync(runEvidenceDir(ws.dir));
        assert.ok(
          readReport(ws.dir).includes(`](evidence/${stored})`),
          'the aborted run already links the file',
        );

        tmux(['send-keys', '-t', d.main, 'clear', 'Enter']);
        tmux(['clear-history', '-t', d.main]);
        d.type(launch(ws.dir, `resume ${sessionId}`));
        await d.waitFor('[Step 1 · 1/2]');
        // The evidence survived: [e] is not pushed into the bar as missing.
        await d.waitFor(/↵ done {2}· {2}s skip/);
        d.key('x');
        await d.waitFor(`1) screenshot (`);
        await d.waitFor('Remove which?');
        d.type('1');
        await d.waitFor('Evidence removed');
        assert.ok(
          !existsSync(join(runEvidenceDir(ws.dir), stored)),
          'the stored copy is deleted',
        );
        assert.ok(existsSync(shot), "the operator's own file is untouched");

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('This step requires evidence (screenshot)');
        await d.quit();
        await d.waitFor(RESUME_HINT); // screen was cleared: this run's hint
        assert.ok(
          !readReport(ws.dir).includes('**Evidence**'),
          'removed evidence is not in the report',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[t] picker lists panes by name and re-reads them when answered',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        tmux(['rename-window', '-t', `${d.session}:0`, 'ops']);
        // A pane that closes between the list and the answer.
        const extra = tmux([
          'new-window',
          '-d',
          '-P',
          '-F',
          '#{pane_id}',
          '-t',
          d.session,
          '-n',
          'scratch',
        ]).stdout.trim();
        d.type(launch(ws.dir, `run ${ws.op} --env staging`));
        await d.waitFor('Paste check', { timeoutMs: 40_000 });
        const numberOf = (screen: string, name: string): string => {
          const rows = [...screen.matchAll(/^ +(\d+)\) (\S+) /gm)];
          const row = rows.reverse().find((m) => m[2] === name);
          assert.ok(row, `${name} listed by name in:\n${screen}`);
          return row[1];
        };
        d.key('t');
        let screen = await d.waitFor('r=refresh');
        const workName = `${d.session}:ops.0`;
        const gone = numberOf(screen, `${d.session}:scratch.0`);
        numberOf(screen, workName);
        tmux(['kill-pane', '-t', extra]);
        d.type(gone);
        await d.waitFor('is gone — the pane list changed');
        await d.waitFor(/r=refresh[\s\S]*r=refresh/);
        screen = d.capture();
        const tail = screen.slice(screen.lastIndexOf('is gone'));
        assert.ok(!tail.includes(`${d.session}:scratch.0`), 'fresh list');
        d.type(numberOf(tail, workName));
        await d.waitFor(`Attached capture to: tmux pane ${workName}`);
        d.key('p');
        await d.waitFor(/printf '%s_%s\\n' PASTE EXECMARK/, { pane: work });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'confirm gate: n keeps the step open, y + result completes it, abort → resume keeps it',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-confirm.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor(
          'Confirm before done: Error rate below 1% for web-server?',
          { timeoutMs: 40_000 },
        );
        d.enter();
        await d.waitFor('Confirmed? [y / n=not yet]');
        d.key('n');
        await d.waitFor('Not confirmed — not marked done');
        assert.ok(!d.capture().includes('Step marked complete'));

        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor(/Confirmed\? \[y \/ n=not yet\]:[\s\S]*Confirmed\?/);
        d.key('y');
        await d.waitFor('Result (required: what you saw)');
        d.enter(); // an empty required result is asked for once more
        await d.waitFor('A result is required here');
        d.type('rate 0.3 over 5 minutes');
        await d.waitFor('Step marked complete');

        // Abort on step 2, resume: the confirmation is in the log, not asked again.
        await d.waitFor('Close out');
        await d.quit();
        const aborted = await d.waitFor(RESUME_HINT, { timeoutMs: 20_000 });
        const id = RESUME_HINT.exec(aborted)?.[1] as string;
        d.type('clear');
        d.type(launch(ws.dir, `resume ${id}`));
        await d.waitFor('Close the change.', { timeoutMs: 40_000 });
        assert.ok(!d.capture().includes('Confirm before done'));
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });

        const report = readReport(ws.dir);
        assert.match(
          report,
          /\*\*Confirmation \(out of band\)\*\*: ✅ CONFIRMED by \S+ at .* \(answered "no" 1× first\)\n- Asked: Error rate below 1% for web-server\?\n- Result: rate 0\.3 over 5 minutes/,
        );
        assert.match(report, /- Confirmed out of band: Step 1$/m);
        assert.match(
          report,
          /\| 1 \| Check the dashboard \| ✅ completed \| ☑️ confirmed \|/,
        );
        assert.match(report, /\| 2 \| Close out \| ✅ completed \| — \|/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[!] pastes and runs in one key; advance_on_pass completes on PASS, stops on FAIL and without expect; s is reported skipped',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-advance.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor(/! paste \+ run .*↵ done .*p paste/, {
          timeoutMs: 40_000,
        });
        // One key: paste, guarded Enter, verify PASS, step done.
        d.key('!');
        await d.waitFor(/^ROLLOUT_DONEMARK$/m, { pane: work });
        await d.waitFor('Completing the step (run.advance_on_pass)');
        await d.waitFor('Check replicas');

        // A failed verify never advances.
        d.key('!');
        await d.waitFor('❌ contains: REPLICAS_NINE', { timeoutMs: 20_000 });
        await d.waitFor('Assertion failed.');
        d.enter(); // back to the step
        await d.waitFor('Back to the step');
        assert.ok(!d.capture().includes('[Step 3'), 'still on step 2');
        d.key('s');
        await d.waitFor('Skipped.');

        // No expect: [!] runs it, the operator still presses ↵.
        await d.waitFor('[Step 3');
        d.key('!');
        await d.waitFor(/^PLAIN_MARK$/m, { pane: work });
        await d.waitFor(/Finished\.[\s\S]*! paste \+ run/);
        assert.ok(!d.capture().includes('Operation completed'));
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });

        const report = readReport(ws.dir);
        assert.match(report, /- Steps completed: 2\/3/);
        assert.match(report, /- Steps skipped: 1/);
        assert.match(
          report,
          /\| 1 \| Roll out web-server \| ✅ completed \| ✅ verify \|/,
        );
        assert.match(
          report,
          /\| 2 \| Check replicas \| ⏭ skipped \| ❌ verify \|/,
        );
        assert.match(report, /\| 3 \| No expect \| ✅ completed \| — \|/);
        assert.match(report, /Enter sent from samaritan/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'run.capture_output keeps unverified output; run --mock --from-run judges an expect added later',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-capture-output.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(
          launch(
            ws.dir,
            `run ${ws.op} --env staging --var APP=api-gateway --attach ${work}`,
          ),
        );
        await d.waitFor(/! paste \+ run .*↵ done .*p paste/, {
          timeoutMs: 40_000,
        });
        d.key('!');
        await d.waitFor('Verify passed', { timeoutMs: 20_000 });
        d.enter();
        // Completed without a verify: only capture_output records it.
        await d.waitFor('[Step 2');
        d.key('!');
        await d.waitFor(/^REPLICAS_THREE$/m, { pane: work });
        await d.waitFor(/REPLICAS[\s\S]*Finished\./);
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        // Nothing run on this one: no output may be made up for it.
        await d.waitFor('[Step 3');
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Mark done anyway?');
        d.key('y');
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });

        const log = findFile(ws.dir, 'events.jsonl') as string;
        const kept = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((l) => JSON.parse(l))
          .filter((e) => e.type === 'pane_captured');
        assert.deepStrictEqual(
          kept.map((e) => [e.step, e.output, e.partial]),
          [[1, 'REPLICAS_THREE', undefined]],
        );
        assert.match(
          readReport(ws.dir),
          /\*\*Output\*\*\s+```\w*\s+REPLICAS_THREE\s+```/,
        );

        // Edit the runbook after the run, then replay by session id.
        const id = JSON.parse(readFileSync(log, 'utf8').split('\n')[0])
          .session_id as string;
        const authored = readFileSync(ws.op, 'utf8');
        const replayWith = (expect: string) => {
          writeFileSync(
            ws.op,
            authored.replace(
              'REPLICAS THREE',
              `REPLICAS THREE\n    expect: {contains: ${expect}}`,
            ),
          );
          return spawnSync(
            TSX,
            [CLI, 'run', '--mock', '--from-run', id, '--fail-on-skipped'],
            {
              cwd: ROOT,
              encoding: 'utf8',
              env: { ...process.env, HOME: ws.dir },
            },
          );
        };
        const pass = replayWith('REPLICAS_THREE');
        assert.strictEqual(pass.status, 0, pass.stdout + pass.stderr);
        assert.match(pass.stdout, /Step 1: Roll out api-gateway/);
        assert.match(pass.stdout, /2 passed, 0 failed, 0 skipped/);
        // Step 1's output must not satisfy step 2's expect.
        assert.strictEqual(replayWith('ROLLOUT_api-gateway').status, 1);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a y meant for a prompt never starts a command: [y] with nothing pasted sends nothing',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-paste.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('! paste + run', { timeoutMs: 40_000 });
        d.key('y');
        await sleep(1500);
        assert.ok(
          !d.capture(work).includes('PASTE'),
          'nothing pasted or run in the work pane',
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );
  it(
    '[b] picker: shows step ids, narrows on a fragment, picks by id',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-step-ids.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        // 1 → 2 (a section: passes by itself) → 2.1 → 2.2 → 3 Notify.
        for (const heading of [
          /\[Step 1 · 1\/5\][\s\S]*\? more/,
          /\[Step 2\.1 · 3\/5\][\s\S]*\? more/,
          /\[Step 2\.2 · 4\/5\][\s\S]*\? more/,
        ]) {
          await d.waitFor(heading, { timeoutMs: 40_000 });
          // A second Enter inside the debounce window is dropped on purpose.
          await sleep(ENTER_DEBOUNCE_MS + 100);
          d.enter();
        }
        await d.waitFor(/\[Step 3 · 5\/5\][\s\S]*\? more/, {
          timeoutMs: 15_000,
        });

        d.key('b');
        // The id column, aligned, beside the manual number.
        await d.waitFor(/2\.1 {2}scale-down {2}Scale down old/, {
          timeoutMs: 10_000,
        });
        // A fragment that matches two steps narrows the list and asks again.
        d.type('scale');
        await d.waitFor('🔎 2 steps match "scale":', { timeoutMs: 10_000 });
        // The id picks the step outright.
        d.type('scale-down');
        await d.waitFor('Re-run only Step 2.1: Scale down old', {
          timeoutMs: 10_000,
        });
        d.key('y');
        // The revisit: Step 2.1's heading a SECOND time, then its bar.
        await d.waitFor(/(\[Step 2\.1 · 3\/5\][\s\S]*){2}\? more/, {
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        // Back where [b] was pressed: Step 3's heading a second time.
        await d.waitFor(/(\[Step 3 · 5\/5\][\s\S]*){2}\? more/, {
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });

        const eventsPath = findFile(ws.dir, 'events.jsonl');
        assert.ok(eventsPath, 'events.jsonl written');
        assert.match(
          readFileSync(eventsPath, 'utf8'),
          /"action":"rerun".*re-running Step 2\.1: Scale down old only/,
        );
        const report = readReport(ws.dir);
        assert.ok(report.includes('Steps completed: 5/5'), report);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );
  it(
    'step conditions: nothing is shown or pasted before ask_if is answered; if: skips; report records both',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-conditions.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('echo "RESTORED_E2E_MARK"', { timeoutMs: 40_000 });

        // [r]: the preview names entry 1's question, not its command; then
        // entry 1 asks first. Its command is not on screen, not offered to
        // [p], and not in the pane.
        d.key('r');
        await d.waitFor("Run this step's rollback?", { timeoutMs: 15_000 });
        d.key('y');
        const asking = await d.waitFor('Does it hold?', { timeoutMs: 15_000 });
        assert.ok(asking.includes('❓ Condition: The original web-cache'));
        assert.ok(!asking.includes('SWITCH_E2E_MARK'), 'not shown before y');
        assert.ok(!d.capture(work).includes('SWITCH_E2E_MARK'));
        d.key('y');
        await d.waitFor('echo "SWITCH_E2E_MARK"');
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor(/^SWITCH_E2E_MARK\s*$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        // Entry 2: `if: success()` holds because entry 1 was run. It is
        // walked as a step: paste, run, done.
        await d.waitFor('echo "DELETE_E2E_MARK"');
        d.key('p');
        await d.waitFor('[y] to run it', { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor(/^DELETE_E2E_MARK\s*$/m, {
          pane: work,
          timeoutMs: 15_000,
        });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Rollback complete — 2/2', { timeoutMs: 15_000 });

        // Step 2: `if:` false → skipped with the reason, command never shown.
        await d.waitFor(
          "Skipped — condition not met: if: ${TIER} == 'premium' (TIER=standard)",
        );
        // Step 3: asked before its command; Enter = no.
        const step3 = await d.waitFor(
          /The incident channel asked for an update\n\s*Does it hold\?/,
        );
        assert.ok(!step3.includes('POST_E2E_MARK'));
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Condition does not hold — skipped.');
        await d.waitFor('Report:', { timeoutMs: 20_000 });
        assert.ok(!d.capture().includes('WARM_E2E_MARK'));
        assert.ok(!d.capture(work).includes('POST_E2E_MARK'));

        const report = readReport(ws.dir);
        assert.match(
          report,
          /- ✅ run by operator: 1 Switch traffic back — `echo "SWITCH_E2E_MARK"` \(pasted into pane, Enter sent from samaritan `\[y\]`\)\n {2}\*\*Condition \(asked before the command\)\*\*: ✅ HOLDS — attested by \S+/,
        );
        assert.match(
          report,
          /- ✅ run by operator: 2 Delete the restored copy — `echo "DELETE_E2E_MARK"`/,
        );
        assert.match(
          report,
          /\| 2 \| Warm the premium tier \| ⏭ skipped \(condition\) \|/,
        );
        assert.match(
          report,
          /\| 3 \| Post a status update \| ⏭ skipped \(condition\) \| ❓ answered no \|/,
        );
        assert.match(report, /- Steps skipped: 2 \(2 by condition\)/);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );
  it(
    'approval bar on a TTY: ↵ is not a decision, reject is typeable and stops the run',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-approval.yaml');
      const d = TmuxDriver.create();
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --mode manual`));
        await d.waitFor('APPROVAL: Change window approval', {
          timeoutMs: 40_000,
        });
        await d.waitFor('reject (stops the run)', { timeoutMs: 15_000 });
        // A bare Enter used to skip the approval and run the next step.
        d.enter();
        await d.waitFor('Not a decision: type approve or reject', {
          timeoutMs: 15_000,
        });
        // `r` used to fire rollback on the first letter of `reject`.
        d.type('reject');
        await d.waitFor('Rationale (optional)', { timeoutMs: 15_000 });
        d.type('window closed');
        await d.waitFor('Approval rejected at Step 1: Change window approval', {
          timeoutMs: 15_000,
        });
        await d.waitFor('Run aborted', { timeoutMs: 15_000 });
        const screen = d.capture();
        assert.ok(
          !screen.includes('E2E_APPROVAL_DESTRUCTIVE'),
          'the step after a rejected approval never shows',
        );
        assert.ok(!screen.includes('Initiating rollback'), screen);
        const report = readReport(ws.dir);
        assert.match(
          report,
          /- Stopped at Step 1: Change window approval — approval rejected/,
        );
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'busy pane: ↵ on a rollback entry with nothing sent asks, even while an earlier command prints',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-busy-nothing-run.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('p paste', { timeoutMs: 40_000 });
        // Step 1: paste, run it in the pane by hand, ↵ done. It keeps printing.
        d.key('p');
        await d.waitFor('Pasted into', { timeoutMs: 15_000 });
        d.enter(work);
        await d.waitFor('BUSY_TICK 2', { pane: work, timeoutMs: 15_000 });
        d.enter();
        await d.waitFor('Scale web-server', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        // Step 2: [r] → its rollback entry. Nothing is pasted there.
        d.key('r');
        await d.waitFor("Run this step's rollback?", { timeoutMs: 15_000 });
        d.key('y');
        await d.waitFor('[↩ Rollback 1 · 1/1]', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Nothing was pasted or run', { timeoutMs: 15_000 });
        await d.waitFor("but not this step's command", { timeoutMs: 5_000 });
        d.key('n');
        await sleep(500);
        const events = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        );
        assert.ok(
          !events.includes('"type":"rollback_step"'),
          'a stray ↵ must not record the rollback entry as executed',
        );
        assert.ok(!d.capture(work).includes('BUSY_ROLLED_BACK'));
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'paste guard: a run command whose output row ends with its last line does not lock [p]',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-paste-guard-loop.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('p paste', { timeoutMs: 40_000 });
        d.key('p');
        await d.waitFor('Pasted into', { timeoutMs: 15_000 });
        // Run it by hand: the cursor row is now `LOOP_SYNC n/30 done`.
        d.enter(work);
        await d.waitFor('LOOP_SYNC 2/30 done', {
          pane: work,
          timeoutMs: 15_000,
        });
        d.enter();
        await d.waitFor('[Step 2 · 2/2]', { timeoutMs: 15_000 });
        assert.ok(
          !d.capture().includes('was not run'),
          'the paste ran: ↵ must not ask about an un-run paste',
        );
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.key('p');
        await d.waitFor('Pasted into', { timeoutMs: 15_000 });
        assert.ok(!d.capture().includes('Nothing pasted.'), d.capture());
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a second Enter right after a typed answer is debounced on the next bar',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-confirm.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('Confirm before done', { timeoutMs: 40_000 });
        d.enter();
        await d.waitFor('Confirmed? [y / n=not yet]');
        d.key('y');
        await d.waitFor('Result (required: what you saw)');
        // The answer's Enter, then one more pressed while finishing it.
        d.type('rate 0.3 over 5 minutes');
        await sleep(120);
        d.enter();
        await d.waitFor('Enter ignored: pressed twice', { timeoutMs: 15_000 });
        assert.ok(
          !d.capture().includes('Operation completed'),
          'the stray Enter must not complete step 2',
        );
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.enter();
        await d.waitFor('Operation completed successfully', {
          timeoutMs: 20_000,
        });
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'a prompt that shows the directory: after a cd the pane is back at its prompt, [!] does not ask',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-prompt-cd.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        d.type("PS1='[staging|alice@web-01:\\W]$ '; cd ~; clear", work);
        await d.waitFor(']$', { pane: work, timeoutMs: 10_000 });
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('! paste + run', { timeoutMs: 40_000 });
        d.key('!');
        await d.waitFor('Verify passed', { timeoutMs: 20_000 });
        d.enter();
        await d.waitFor('[Step 2 · 2/2]', { timeoutMs: 15_000 });
        await sleep(ENTER_DEBOUNCE_MS + 100);
        d.key('!');
        await d.waitFor(/Verify passed[\s\S]*Verify passed/, {
          timeoutMs: 20_000,
        });
        const screen = d.capture();
        assert.ok(!screen.includes('Paste anyway?'), screen);
        assert.ok(!screen.includes('may still be running'), screen);
        assert.strictEqual((screen.match(/✔ {2}Finished\./g) ?? []).length, 2);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    '[t] on samaritan itself keeps the capture; [p] into a closed pane says nothing was pasted',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-sidecar.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        const work = d.work as string;
        const paneId = (pane: string): string =>
          tmux([
            'display-message',
            '-p',
            '-t',
            pane,
            '#{pane_id}',
          ]).stdout.trim();
        const [workId, ownId] = [paneId(work), paneId(d.main)];
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${work}`));
        await d.waitFor('v verify', { timeoutMs: 40_000 });
        d.type('echo "deploy E2E_DEPLOY_OK"', work);
        await d.waitFor(/^deploy E2E_DEPLOY_OK$/m, { pane: work });

        // Refused, and the output from before it is still verifiable.
        d.key('t');
        await d.waitFor('Select pane', { timeoutMs: 15_000 });
        d.type(ownId);
        await d.waitFor('That is the pane samaritan runs in');
        d.key('v');
        await d.waitFor('✅ contains: E2E_DEPLOY_OK', { timeoutMs: 15_000 });
        assert.ok(!d.capture().includes('was closed'), d.capture());

        tmux(['kill-pane', '-t', workId]);
        d.key('p', ownId);
        const screen = await d.waitFor('Nothing pasted', { pane: ownId });
        assert.ok(!screen.includes('Pasted into'), screen);
        await d.quit(ownId);
        await d.waitFor('Run aborted', { pane: ownId });
        const log = readFileSync(
          findFile(ws.dir, 'events.jsonl') as string,
          'utf8',
        );
        assert.ok(!log.includes('send_to_pane'), log);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );

  it(
    'the running line counts up in place',
    { skip, timeout: 120_000 },
    async () => {
      const ws = workspace('e2e-slow-run.yaml');
      const d = TmuxDriver.create({ split: true });
      try {
        d.type(launch(ws.dir, `run ${ws.op} --env staging --attach ${d.work}`));
        await d.waitFor('! paste + run', { timeoutMs: 40_000 });
        d.key('!');
        await d.waitFor(/Running….* · \ds · /, { timeoutMs: 15_000 });
        const screen = await d.waitFor(/Finished\. \(\ds\)/, {
          timeoutMs: 20_000,
        });
        assert.strictEqual(screen.split('Running…').length, 2, screen);
      } finally {
        d.kill();
        ws.cleanup();
      }
    },
  );
});
