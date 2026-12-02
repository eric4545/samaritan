import assert from 'node:assert';
import path from 'node:path';
import { describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Operation } from '../../src/models/operation';
import { getFixturePath, parseFixture } from '../fixtures/fixtures';

// `if:` (machine) and `ask_if:` (a person) gate a step at run time. The
// manuals show both on steps, sub-steps and rollback entries, in every
// format, and add nothing else: the only lines that differ from the same
// operation without conditions are the condition lines.

const dir = path.dirname(getFixturePath('stepConditions'));

/** The same operation with every `if:` / `ask_if:` removed. */
function withoutConditions(op: Operation): Operation {
  const strip = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(strip);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value)
          .filter(([k]) => k !== 'if' && k !== 'ask_if')
          .map(([k, v]) => [k, strip(v)]),
      );
    }
    return value;
  };
  return strip(op) as Operation;
}

const markdown = (op: Operation) =>
  generateManualWithMetadata(op, undefined, undefined, false, false, dir);
const singleEnv = (op: Operation) =>
  generateSingleEnvManual(op, 'production', true, dir);
const adf = (op: Operation) =>
  generateADFString(op, undefined, undefined, false, dir);
const confluence = (op: Operation) =>
  generateConfluenceContent(op, false, false, undefined, dir);

describe('step conditions in the manuals', () => {
  it('multi-env Markdown: step, sub-step and rollback entries', async () => {
    const manual = markdown(await parseFixture('stepConditions'));
    assert.match(
      manual,
      /Step 2: Warm the premium tier[^|]*<br>🔀 <em>Condition: \$\{TIER\} == 'premium'<\/em>/,
    );
    assert.match(
      manual,
      /Step 3: Announce[^|]*<br>❓ <em>Ask first: The incident channel asked for an update — skip the step if not<\/em>/,
    );
    assert.match(
      manual,
      /Step 3a: Post the update[^|]*🔀 <em>Condition: steps\.restore\.status == 'completed'<\/em>/,
    );
    assert.match(
      manual,
      /`echo switch-back web-cache`<br>❓ <em>Ask first: The original web-cache is healthy again/,
    );
    assert.match(
      manual,
      /`echo delete web-cache-restored`<br>🔀 <em>Condition: success\(\)<\/em>/,
    );
  });

  it('single-env Markdown (--env): resolves ${VAR} in ask_if', async () => {
    const manual = singleEnv(await parseFixture('stepConditions'));
    assert.match(
      manual,
      /> ❓ Ask first: The original web-cache is healthy again on the premium dashboard — skip the step if not/,
    );
    assert.match(manual, /> Condition: success\(\)/);
    assert.match(manual, /> ❓ Ask first: The incident channel asked/);
  });

  it('ADF: step, sub-step and rollback entries', async () => {
    const doc = adf(await parseFixture('stepConditions'));
    assert.match(doc, /❓ Ask first: The incident channel asked for an update/);
    assert.match(doc, /🔀 Condition: steps\.restore\.status == 'completed'/);
    assert.match(doc, /❓ Ask first: The original web-cache is healthy again/);
    assert.match(doc, /🔀 Condition: success\(\)/);
  });

  it('Confluence: step, sub-step and rollback entries', async () => {
    const page = confluence(await parseFixture('stepConditions'));
    assert.match(page, /\(\?\) Ask first: The incident channel asked/);
    assert.match(page, /\(\?\) Condition: steps\.restore\.status/);
    assert.match(page, /\(\?\) Ask first: The original web-cache is healthy/);
    assert.match(page, /\(\?\) Condition: success\(\)/);
  });

  // ADF is compared by its text nodes, one per line.
  const adfTexts = (op: Operation) =>
    [...adf(op).matchAll(/"text":\s*"((?:[^"\\]|\\.)*)"/g)]
      .map((m) => `${m[1]}\n`)
      .join('');

  // Each format's mark, exactly as it is inserted. Removing every mark from
  // the manual must give back the manual of the same operation without
  // conditions, byte for byte: nothing else changed.
  const MARKS: [string, (op: Operation) => string, RegExp][] = [
    [
      'multi-env Markdown',
      markdown,
      /<br>(?:🔀|❓) <em>(?:Condition|Ask first): [^<]*<\/em>/g,
    ],
    [
      'single-env Markdown',
      singleEnv,
      /> (?:❓ )?(?:Condition|Ask first): [^\n]*\n\n/g,
    ],
    ['ADF', adfTexts, /(?:🔀|❓) (?:Condition|Ask first): [^\n]*\n/g],
    [
      'Confluence',
      confluence,
      /\n\(\?\) (?:Condition|Ask first): (?:[^\n|]|\|\|)*?(?= \||\n)/g,
    ],
  ];

  for (const [format, render, mark] of MARKS) {
    it(`${format}: the condition marks are the only difference`, async () => {
      const op = await parseFixture('stepConditions');
      const withConds = render(op);
      assert.ok(mark.test(withConds), 'conditions render something');
      mark.lastIndex = 0;
      // Confluence stamps `Generated on: <now>`: two renders can land a
      // millisecond apart (seen on CI), so the time is not compared.
      const untimed = (text: string) =>
        text.replace(
          /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g,
          '<time>',
        );
      assert.strictEqual(
        untimed(withConds.replace(mark, '')),
        untimed(render(withoutConditions(op))),
      );
    });
  }
});
