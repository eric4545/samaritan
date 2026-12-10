import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { CaptureBackend } from '../../src/lib/capture-backend';
import {
  PaneRouter,
  paneBackendOf,
  parseAttachSpecs,
} from '../../src/lib/pane-router';

/** A fake pane: records pastes, serves one fixed output, names itself. */
function fakePane(
  label: string,
  sessions?: string[],
): CaptureBackend & { pasted: string[]; tornDown: boolean } {
  const pane = {
    pasted: [] as string[],
    tornDown: false,
    hasTarget: (s: string) => !sessions || sessions.includes(s),
    currentOffset: () => label.length,
    readOutput: () => `${label} output`,
    describeTarget: () => `tmux pane ${label}`,
    pasteCommand: (_s: string, command: string) => {
      pane.pasted.push(command);
    },
    teardown: () => {
      pane.tornDown = true;
    },
  };
  return pane;
}

describe('parseAttachSpecs', () => {
  it('a bare target is the pane for every step', () => {
    assert.deepStrictEqual(parseAttachSpecs(['work:0.1']), {
      default: 'work:0.1',
      named: {},
    });
  });

  it('name=target is the pane for the steps of that session', () => {
    assert.deepStrictEqual(parseAttachSpecs(['app=%3', 'db=ops:1.0', '%7']), {
      default: '%7',
      named: { app: '%3', db: 'ops:1.0' },
    });
  });

  it("a target starting with tmux's = prefix stays a plain target", () => {
    assert.deepStrictEqual(parseAttachSpecs(['=work:0.1']), {
      default: '=work:0.1',
      named: {},
    });
  });

  it('refuses two default panes, a name twice, an empty pane', () => {
    assert.throws(() => parseAttachSpecs(['%1', '%2']), /name one/);
    assert.throws(() => parseAttachSpecs(['app=%1', 'app=%2']), /twice/);
    assert.throws(() => parseAttachSpecs(['app=']), /give the pane/);
  });
});

describe('PaneRouter', () => {
  it('routes each session to its own pane, the rest to the default', () => {
    const router = new PaneRouter();
    const a = fakePane('A');
    const b = fakePane('B');
    const d = fakePane('D');
    router.set('app', a);
    router.set('db', b);
    router.set(undefined, d);
    router.pasteCommand('app', 'echo app');
    router.pasteCommand('db', 'echo db');
    router.pasteCommand('default', 'echo plain');
    router.pasteCommand('cache', 'echo cache');
    assert.deepStrictEqual(a.pasted, ['echo app']);
    assert.deepStrictEqual(b.pasted, ['echo db']);
    assert.deepStrictEqual(d.pasted, ['echo plain', 'echo cache']);
    assert.strictEqual(router.describeTarget('db'), 'tmux pane B');
    assert.strictEqual(router.readOutput('app', 0), 'A output');
  });

  it('without a default pane, an unattached session has no target', () => {
    const router = new PaneRouter();
    router.set('app', fakePane('A'));
    assert.strictEqual(router.hasTarget('app'), true);
    assert.strictEqual(router.hasTarget('db'), false);
    assert.strictEqual(router.hasTarget('default'), false);
    assert.deepStrictEqual(router.ensureCapture('db'), {
      status: 'unavailable',
    });
  });

  it('an attached pane beats the spawned window; spawned beats the default', () => {
    const spawned = fakePane('S', ['app', 'db']);
    const router = new PaneRouter(spawned);
    const d = fakePane('D');
    router.set(undefined, d);
    assert.strictEqual(paneBackendOf(router, 'db'), spawned);
    assert.strictEqual(paneBackendOf(router, 'default'), d);
    const a = fakePane('A');
    router.set('app', a);
    assert.strictEqual(paneBackendOf(router, 'app'), a);
  });

  it('set returns the pane it replaces; teardown leaves the spawned one alone', () => {
    const spawned = fakePane('S', ['app']);
    const router = new PaneRouter(spawned);
    const first = fakePane('A1');
    assert.strictEqual(router.set('app', first), undefined);
    assert.strictEqual(router.set('app', fakePane('A2')), first);
    router.set(undefined, fakePane('D'));
    assert.deepStrictEqual(
      router.attached().map((e) => e.session),
      ['default', 'app'],
    );
    router.teardown();
    assert.strictEqual(spawned.tornDown, false);
    assert.strictEqual(router.attached().length, 0);
  });
});
