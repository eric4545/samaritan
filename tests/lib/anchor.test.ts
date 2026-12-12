import assert from 'node:assert';
import { describe, it } from 'node:test';
import { slug as githubSlug } from 'github-slugger';
import {
  headingSlug,
  rollbackAnchors,
  rollbackLinkFor,
  slugify,
} from '../../src/lib/anchor';
import type { Step } from '../../src/models/operation';

describe('headingSlug: the anchor GitHub gives a heading', () => {
  const corpus = [
    'Rollback for "Deploy app"',
    'Rollback for "Deploy-App"',
    'Rollback for "Deploy v1.2"',
    'Rollback for "Deploy  app"',
    'Rollback for "Scale_up canary"',
    'Rollback for "Stage 1 (1% Traffic)"',
    'Rollback for "web-server" (2)',
    'Rollback for "Deploy 🚀 now!"',
    'Rollback for "Check & verify"',
    'Rollback for "tab\there"',
    ' leading and trailing ',
    '---',
    '',
  ];

  for (const text of corpus) {
    it(`matches github-slugger: ${JSON.stringify(text)}`, () => {
      assert.strictEqual(headingSlug(text), githubSlug(text));
    });
  }

  it('matches github-slugger on every printable ASCII and Latin-1 character', () => {
    for (let cp = 0x20; cp <= 0xff; cp++) {
      const text = `a${String.fromCodePoint(cp)}b`;
      assert.strictEqual(
        headingSlug(text),
        githubSlug(text),
        `U+${cp.toString(16)}`,
      );
    }
  });

  it('never drops a character github-slugger keeps (whole BMP)', () => {
    // github-slugger's tables are older Unicode: a character assigned since may
    // be kept here and dropped there. The other way round would break a link.
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCodePoint(cp);
      if (githubSlug(ch) !== '') {
        assert.strictEqual(
          headingSlug(ch),
          githubSlug(ch),
          `U+${cp.toString(16)}`,
        );
      }
    }
  });

  it('a " (k)" suffix appends "-k": a new anchor for every k', () => {
    // The hypothesis the Lean proof of rollbackAnchors takes (`suffix_inj`).
    for (const base of corpus) {
      for (const k of [2, 3, 10, 123]) {
        assert.strictEqual(
          headingSlug(`${base} (${k})`),
          `${headingSlug(base)}-${k}`,
        );
      }
    }
  });

  it('is not slugify: slugify drops non-ASCII and collapses punctuation', () => {
    assert.strictEqual(
      slugify('Rollback for "Scale_up"'),
      'rollback-for-scale-up',
    );
    assert.strictEqual(
      headingSlug('Rollback for "Scale_up"'),
      'rollback-for-scale_up',
    );
    assert.strictEqual(slugify('Rollback for "v1.2"'), 'rollback-for-v1-2');
    assert.strictEqual(headingSlug('Rollback for "v1.2"'), 'rollback-for-v12');
  });
});

const step = (name: string, extra: Partial<Step> = {}): Step =>
  ({ name, type: 'manual', ...extra }) as Step;
const undo = (command: string) => [{ command }];

describe('rollbackAnchors', () => {
  it('names whose anchors are free keep the plain heading', () => {
    const links = rollbackAnchors([
      step('Deploy app', { rollback: undo('a') }),
      step('Backup database', { rollback: undo('b') }),
    ]);
    assert.deepStrictEqual(links.get('Deploy app'), {
      heading: 'Rollback for "Deploy app"',
      anchor: 'rollback-for-deploy-app',
    });
    assert.deepStrictEqual(links.get('Backup database'), {
      heading: 'Rollback for "Backup database"',
      anchor: 'rollback-for-backup-database',
    });
  });

  it('a later name whose anchor is taken gets the first free " (k)"', () => {
    const links = rollbackAnchors([
      step('Deploy app', { rollback: undo('a') }),
      // A name that already slugs to the " (2)" anchor pushes the next one to 3.
      step('Deploy app 2', { rollback: undo('c') }),
      step('Deploy-App', { rollback: undo('b') }),
    ]);
    assert.strictEqual(
      links.get('Deploy app 2')?.anchor,
      'rollback-for-deploy-app-2',
    );
    assert.deepStrictEqual(links.get('Deploy-App'), {
      heading: 'Rollback for "Deploy-App" (3)',
      anchor: 'rollback-for-deploy-app-3',
    });
  });

  it('walks sub-steps in document order and skips steps without rollback content', () => {
    const links = rollbackAnchors([
      step('Deploy', {
        sub_steps: [step('deploy', { rollback: undo('inner') })],
      }),
      step('DEPLOY', { rollback: undo('outer') }),
      step('Deploy!', { rollback: [{ name: 'empty' }] as Step['rollback'] }),
    ]);
    assert.strictEqual(links.has('Deploy'), false);
    assert.strictEqual(links.has('Deploy!'), false);
    assert.strictEqual(links.get('deploy')?.anchor, 'rollback-for-deploy');
    assert.strictEqual(links.get('DEPLOY')?.anchor, 'rollback-for-deploy-2');
  });

  it('the same name shares one heading', () => {
    const links = rollbackAnchors([
      step('Restart', { rollback: undo('a') }),
      step('Restart', { rollback: undo('b') }),
    ]);
    assert.strictEqual(links.size, 1);
    assert.strictEqual(links.get('Restart')?.anchor, 'rollback-for-restart');
  });

  it('anchors are pairwise distinct and each is the slug of its heading', () => {
    const names = [
      'A b',
      'a-b',
      'A  B',
      'a_b',
      'A B (2)',
      'ab',
      'a.b',
      'a,b',
      'a b',
    ];
    const links = rollbackAnchors(
      names.map((n) => step(n, { rollback: undo(n) })),
    );
    const anchors = [...links.values()].map((l) => l.anchor);
    assert.strictEqual(
      new Set(anchors).size,
      anchors.length,
      anchors.join(' '),
    );
    for (const l of links.values())
      assert.strictEqual(l.anchor, headingSlug(l.heading));
  });

  it('rollbackLinkFor falls back to the plain heading for an unknown step', () => {
    assert.deepStrictEqual(rollbackLinkFor(new Map(), { name: 'X y' }), {
      heading: 'Rollback for "X y"',
      anchor: 'rollback-for-x-y',
    });
  });
});
