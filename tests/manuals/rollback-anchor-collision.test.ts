import assert from 'node:assert';
import { describe, it } from 'node:test';
import GithubSlugger from 'github-slugger';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManual,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import { parseFixture } from '../fixtures/fixtures';

// aggregate_step_rollbacks turns each step's inline rollback into a jump-link to
// its heading in the Rollback Plan. Steps whose names slug the same ("Deploy
// app" / "Deploy-App") used to share ONE anchor: both links landed on the
// second step's undo, and the first step's undo rendered without a heading.
// "Scale up canary" / "Scale_up canary" collided too: the old slug turned `_`
// into `-`, where GitHub keeps it.

/** The undo command each step's link must lead to. */
const UNDO: Record<string, string> = {
  'Deploy app': 'kubectl delete -f web-server-a.yaml',
  'Deploy-App': 'kubectl delete -f web-server-b.yaml',
  'Scale up canary': 'kubectl delete -f api-gateway.yaml',
  'Scale_up canary': 'kubectl delete pod -l app=api-gateway',
};

interface Heading {
  level: number;
  line: number;
}

/**
 * Slug every heading the way GitHub does (github-slugger, one slugger per
 * document, so a repeated heading gets `-1`, `-2`), skipping fenced code.
 */
function githubHeadings(lines: string[]): Map<string, Heading> {
  const slugger = new GithubSlugger();
  const headings = new Map<string, Heading>();
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    if (fence) return;
    const m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) headings.set(slugger.slug(m[2]), { level: m[1].length, line: i });
  });
  return headings;
}

/** The lines under a heading, up to the next heading of the same or higher level. */
function section(lines: string[], h: Heading): string {
  const out: string[] = [];
  for (let i = h.line + 1; i < lines.length; i++) {
    const m = /^(#{1,6})\s/.exec(lines[i]);
    if (m && m[1].length <= h.level) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

/**
 * Every inline rollback link lands on a heading GitHub generates, that heading
 * holds THAT step's undo, and no two steps share an anchor.
 */
function assertMarkdownLinksLandOnOwnUndo(md: string, steps: string[]): void {
  const lines = md.split('\n');
  const headings = githubHeadings(lines);
  const links = [
    ...md.matchAll(/\[Rollback for "(.+?)"(?: \((\d+)\))? ↓\]\(#([^)]+)\)/g),
  ];
  const byStep = new Map<string, string>();
  for (const [, name, , href] of links) byStep.set(name, href);
  assert.deepStrictEqual([...byStep.keys()].sort(), [...steps].sort());
  assert.strictEqual(
    new Set(byStep.values()).size,
    byStep.size,
    `two steps share an anchor: ${JSON.stringify([...byStep])}`,
  );
  for (const [name, href] of byStep) {
    const h = headings.get(href);
    assert.ok(h, `link #${href} for "${name}" has no heading on GitHub`);
    assert.ok(
      section(lines, h).includes(UNDO[name]),
      `#${href} for "${name}" does not lead to its own undo (${UNDO[name]})`,
    );
  }
}

describe('aggregate_step_rollbacks: colliding step names get their own anchors', () => {
  it('multi-env Markdown: each link lands on its own undo', async () => {
    const operation = await parseFixture('rollbackAnchorCollision');
    assertMarkdownLinksLandOnOwnUndo(
      generateManual(operation),
      Object.keys(UNDO),
    );
  });

  for (const env of ['staging', 'production']) {
    it(`single-env Markdown (--env ${env}): each link lands on its own undo`, async () => {
      const operation = await parseFixture('rollbackAnchorCollision');
      const md = generateSingleEnvManual(operation, env);
      assertMarkdownLinksLandOnOwnUndo(md, Object.keys(UNDO));
      // Every folded entry sits under its heading: none falls back to a
      // numbered "Rollback Step N" heading of its own.
      assert.ok(!/Rollback Step \d+: ↩/.test(md), md);
    });
  }

  it('multi-env Markdown: no folded entry renders without its heading', async () => {
    const operation = await parseFixture('rollbackAnchorCollision');
    const md = generateManual(operation);
    assert.ok(!md.includes('**↩ Rollback for'), md);
  });

  it('ADF: every link has its own anchor macro', async () => {
    const operation = await parseFixture('rollbackAnchorCollision');
    const adf = JSON.parse(
      generateADFString(operation, undefined, undefined, false),
    );
    const hrefs: string[] = [];
    const anchors: string[] = [];
    const walk = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach(walk);
        return;
      }
      for (const mark of node.marks ?? []) {
        if (mark.type === 'link' && mark.attrs?.href?.startsWith('#')) {
          hrefs.push(mark.attrs.href.slice(1));
        }
      }
      if (node.attrs?.extensionKey === 'anchor') {
        anchors.push(node.attrs.parameters.macroParams[''].value);
      }
      Object.values(node).forEach(walk);
    };
    walk(adf);
    // ADF renders an inline link for a SUB-step's rollback only (a top-level
    // step's rollback has no inline row there); the Plan has one anchor per step.
    assert.strictEqual(hrefs.length, 1, hrefs.join(' '));
    assert.strictEqual(anchors.length, Object.keys(UNDO).length);
    assert.strictEqual(
      new Set(anchors).size,
      anchors.length,
      anchors.join(' '),
    );
    for (const href of hrefs) assert.ok(anchors.includes(href), href);
  });

  it('Confluence markup: every link has its own {anchor}, before its undo', async () => {
    const operation = await parseFixture('rollbackAnchorCollision');
    const content = generateConfluenceContent(operation, false);
    const links = [
      ...content.matchAll(/\[Rollback for "(.+?)"[^|]* \|#([^\]]+)\]/g),
    ];
    const byStep = new Map(links.map(([, name, href]) => [name, href]));
    // The wiki renders a sub-step's inline rollback only when that sub-step has
    // sub-steps of its own, so "Scale_up canary" has no link here (its anchor is checked below).
    assert.deepStrictEqual(
      [...byStep.keys()].sort(),
      ['Deploy app', 'Deploy-App', 'Scale up canary'].sort(),
    );
    const anchors = [...content.matchAll(/\{anchor:([^}]+)\}/g)].map(
      (m) => m[1],
    );
    assert.strictEqual(
      anchors.length,
      Object.keys(UNDO).length,
      anchors.join(' '),
    );
    assert.strictEqual(
      new Set(anchors).size,
      anchors.length,
      anchors.join(' '),
    );
    assert.strictEqual(new Set(byStep.values()).size, byStep.size);
    for (const [name, href] of byStep) {
      const at = content.indexOf(`{anchor:${href}}`);
      assert.ok(at >= 0, `no {anchor:${href}} for "${name}"`);
      const next = content.indexOf('{anchor:', at + 1);
      const body = content.slice(at, next < 0 ? undefined : next);
      assert.ok(
        body.includes(UNDO[name]),
        `{anchor:${href}} is not "${name}"'s undo`,
      );
    }
  });
});
