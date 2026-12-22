/**
 * Source scan: code that walks an operation's `steps` sees only the TOP
 * level. Every such site must say why that is right, with a marker comment:
 *
 *   // steps-scope: <why the top level is the right scope here>
 *
 * on the same line or in the 3 lines above it. Typical reasons: "numbers
 * top-level steps; each renders its own sub_steps", "recurses into
 * sub_steps", "the run's operation is already flat".
 *
 * Why: a field read on `operation.steps` alone silently did nothing on a
 * sub-step, again and again (sub-step `needs`, duplicate ids, run-manifest
 * evidence, `generate docs`, half of `validate`). A new walk over
 * `operation.steps` now has to be a decision, not an accident. To walk the
 * whole tree use `flattenStepTree` (`src/lib/step-walk.ts`).
 *
 * The behaviour itself is checked by `step-position-parity.test.ts`; this
 * scan catches the code shape before a probe exists for the new field.
 */
import assert from 'node:assert';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';

const SRC = join(process.cwd(), 'src');
const MARKER = /steps-scope:[ \t]*\S/;
const LOOKBACK = 3;

/** The name before `.steps` names an operation (not a flat list, not a step). */
const OPERATION_RECEIVER = /^(op|doc|document|\w*[oO]peration)$/;

/** `operation.steps`, `op?.steps`, `(operation.steps ?? [])`: group 1 = receiver. */
const STEPS = String.raw`\b(\w+)\??\.steps\b(?:\s*\?\?\s*\[\s*\]\s*\))?`;
/**
 * The shapes that walk, count or index the top level only:
 *  - a method or index right after it (`\s*` spans a line break:
 *    `operation.steps\n  .map(`);
 *  - a `for … of` over it;
 *  - an alias (`const all = operation.steps ?? []`), walked under another
 *    name where the receiver no longer says it is an operation.
 */
const SHAPES = [
  new RegExp(
    `${STEPS}\\s*(?:\\?\\.|\\.)?\\s*(?:forEach|map|filter|some|every|flatMap|find|findIndex|findLast|reduce|entries|slice|length|\\[)`,
    'g',
  ),
  new RegExp(String.raw`\bof\s+\(?\s*(?:[\w.?]*\.)?${STEPS}`, 'g'),
  new RegExp(
    String.raw`\b(?:const|let|var)\s+\w+\s*=\s*(?:[\w.?]*\.)?${STEPS.replace(String.raw`\s*\)`, '')}(?:\s*\?\?\s*\[\s*\])?\s*;`,
    'g',
  ),
];

interface ScanHit {
  file: string;
  line: number;
  text: string;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

/** Unannotated top-level walks in one file's text. */
function scanText(file: string, text: string): ScanHit[] {
  const lines = text.split('\n');
  const lineOf = (offset: number) => text.slice(0, offset).split('\n').length;
  const hits: ScanHit[] = [];
  const consider = (receiver: string, offset: number) => {
    if (!OPERATION_RECEIVER.test(receiver)) return;
    const line = lineOf(offset);
    const from = Math.max(0, line - 1 - LOOKBACK);
    const window = lines.slice(from, line).join('\n');
    if (MARKER.test(window)) return;
    hits.push({ file, line, text: lines[line - 1].trim() });
  };
  for (const shape of SHAPES)
    for (const m of text.matchAll(shape)) consider(m[1], m.index ?? 0);
  return hits;
}

describe('top-level-only walks over operation.steps', () => {
  it('every walk over an operation’s steps is annotated with steps-scope', () => {
    const hits = sourceFiles(SRC).flatMap((file) =>
      scanText(relative(process.cwd(), file), readFileSync(file, 'utf-8')),
    );
    assert.deepStrictEqual(
      hits.map((h) => `${h.file}:${h.line}  ${h.text}`),
      [],
      'These lines walk only the top level of an operation’s steps. A ' +
        'sub-step is invisible there. Walk the tree (`flattenStepTree`, or ' +
        'recurse into `sub_steps`), or, if top-level is right, say why on ' +
        'the line above: `// steps-scope: <reason>`.',
    );
  });

  it('flags an unannotated walk, in each shape it knows', () => {
    const shapes = [
      'operation.steps.forEach((s) => s.id)',
      'op.steps.map((s) => s.id)',
      'ctx.operation.steps.some((s) => s.needs)',
      'const n = operation.steps.length',
      'const s = operation.steps[i]',
      'for (const s of operation.steps) {}',
      'for (const s of ctx.operation.steps) {}',
      'operation.steps\n  .filter((s) => s.when)',
      'filteredOperation.steps?.find((s) => s.id)',
      'document.steps.forEach((s) => s)',
      '(operation.steps ?? []).map((s) => s.id)',
      'const allSteps = workingOperation.steps ?? [];',
      'const steps = operation.steps;',
    ];
    for (const shape of shapes)
      assert.strictEqual(scanText('x.ts', shape).length, 1, shape);
  });

  it('accepts the marker on the line or just above, and ignores flat lists', () => {
    assert.deepStrictEqual(
      scanText(
        'x.ts',
        '// steps-scope: recurses into sub_steps\nop.steps.map(walk)',
      ),
      [],
    );
    assert.deepStrictEqual(
      scanText('x.ts', 'op.steps.map(walk) // steps-scope: recursive'),
      [],
    );
    // Too far above: the marker must sit next to the walk it explains.
    assert.strictEqual(
      scanText('x.ts', '// steps-scope: recursive\n\n\n\n\nop.steps.map(walk)')
        .length,
      1,
    );
    // A marker with no reason does not count.
    assert.strictEqual(
      scanText('x.ts', '// steps-scope:\nop.steps.map(walk)').length,
      1,
    );
    for (const flat of [
      'flat.steps.forEach(f)',
      'state.steps.find(f)',
      'executorState.steps.map(f)',
      'step.sub_steps.map(f)',
    ])
      assert.deepStrictEqual(scanText('x.ts', flat), [], flat);
  });
});
