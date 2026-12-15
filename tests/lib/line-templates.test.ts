import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  assertOutput,
  assertOutputDetailed,
  renderExpectParts,
} from '../../src/lib/assertions';
import {
  compileLineTemplate,
  LINE_PLACEHOLDERS,
  LineTemplateError,
  lineTemplatePattern,
  operationLineTemplateErrors,
  parseLineTemplate,
  substituteTemplateLiterals,
} from '../../src/lib/line-templates';
import { substituteExpectVars } from '../../src/lib/step-resolution';
import { interpolateExpect } from '../../src/lib/tui';
import type { Operation } from '../../src/models/operation';

const RESTORE = 'restore group id: <word>-restore-<timestamp>';

describe('lines_match templates: compile', () => {
  it('passes the shape and fails a missing or short timestamp', () => {
    const re = compileLineTemplate(RESTORE);
    assert.ok(re.test('restore group id: web-cache-restore-202601011130'));
    assert.ok(!re.test('restore group id: web-cache-restore'));
    assert.ok(!re.test('restore group id: web-cache-restore-20260101113'));
  });

  it('is anchored: text before or after the line fails', () => {
    const re = compileLineTemplate('status: <word>');
    assert.ok(re.test('status: ready'));
    assert.ok(!re.test('$ echo "status: ready"'));
    assert.ok(!re.test('status: ready (degraded)'));
  });

  it('a whitespace run matches spaces or tabs (column output)', () => {
    const re = compileLineTemplate('<word> ready  <number>');
    assert.ok(re.test('web-server\tready\t3'));
    assert.ok(re.test('web-server   ready 3'));
    assert.ok(!re.test('web-serverready 3'));
  });

  it('escapes literal text: dots and brackets are not regex', () => {
    const re = compileLineTemplate('host 10.0.0.1 (old) [a+b]');
    assert.ok(re.test('host 10.0.0.1 (old) [a+b]'));
    assert.ok(!re.test('host 10a0b0c1 (old) [a+b]'));
    assert.ok(!re.test('host 10.0.0.1 old aab'));
  });

  it('requires at least one id in <aws-sg-id-list>', () => {
    const re = compileLineTemplate(
      'snapshot security groups: <aws-sg-id-list>',
    );
    assert.ok(re.test('snapshot security groups: sg-0123abcd, sg-89abcdef'));
    assert.ok(re.test('snapshot security groups: sg-0123abcd,sg-89abcdef'));
    assert.ok(!re.test('snapshot security groups:'));
    assert.ok(!re.test('snapshot security groups: none'));
  });

  it('every catalog placeholder matches its own documented example', () => {
    for (const [name, p] of Object.entries(LINE_PLACEHOLDERS)) {
      assert.ok(
        compileLineTemplate(`<${name}>`).test(p.example),
        `<${name}> should match ${p.example}`,
      );
    }
  });

  it('catalog edges: regions, ARNs without an account, octets, paths', () => {
    const t = (template: string, line: string) =>
      compileLineTemplate(template).test(line);
    assert.ok(t('<aws-region>', 'us-gov-west-1'));
    assert.ok(t('<aws-arn>', 'arn:aws:s3:::example-bucket'));
    assert.ok(!t('<ipv4>', '192.0.2.256'));
    assert.ok(!t('<path>', 'no-slash-here'));
    assert.ok(!t('<port>', '0'));
    assert.ok(!t('<port>', '65536'));
  });

  it('an unknown placeholder is an error naming it and the catalog', () => {
    assert.throws(
      () => parseLineTemplate('id: <timestmp>'),
      (error: unknown) =>
        error instanceof LineTemplateError &&
        error.token === '<timestmp>' &&
        /unknown placeholder <timestmp> \(known: <word>, /.test(error.message),
    );
  });

  it('a stray < is an error; \\< is a literal <', () => {
    assert.throws(() => parseLineTemplate('a < b'), LineTemplateError);
    assert.throws(() => parseLineTemplate('<Word>'), LineTemplateError);
    const re = compileLineTemplate('a \\< b <number>');
    assert.ok(re.test('a < b 3'));
    assert.strictEqual(
      lineTemplatePattern('a \\< b'),
      '^(?:a\\s+<\\s+b)$',
      'escaped < compiles to a literal',
    );
  });

  it('has no wildcard placeholder', () => {
    for (const name of ['any', 'text', 'rest', 'anything']) {
      assert.ok(!(name in LINE_PLACEHOLDERS), name);
    }
  });
});

describe('lines_match templates: ${VAR} substitution stays literal', () => {
  it('a value holding < does not become a placeholder', () => {
    const out = substituteTemplateLiterals('tag: ${TAG} at <date>', (text) =>
      text.replace('${TAG}', '<b>'),
    );
    assert.strictEqual(out, 'tag: \\<b> at <date>');
    assert.ok(compileLineTemplate(out).test('tag: <b> at 2026-01-01'));
  });

  it('manual substitution (substituteExpectVars) maps every template', () => {
    const out = substituteExpectVars(
      { lines_match: ['app: ${APP}-<number>', 'zone: ${ZONE}'] },
      { APP: 'web-server', ZONE: '<eu>' },
    ) as { lines_match: string[] };
    assert.deepStrictEqual(out.lines_match, [
      'app: web-server-<number>',
      'zone: \\<eu>',
    ]);
  });

  it('verify-time interpolation (session state) maps every template', () => {
    const state = {
      interpolate: (s: string) => s.replace('${RUN_ID}', '42'),
    } as unknown as Parameters<typeof interpolateExpect>[1];
    const out = interpolateExpect(
      { lines_match: ['run ${RUN_ID}: <word>'] },
      state,
    ) as { lines_match: string[] };
    assert.deepStrictEqual(out.lines_match, ['run 42: <word>']);
  });
});

describe('lines_match: verification', () => {
  const output = [
    '$ restore --wait',
    '  restore group id: web-cache-restore-202601011130  ',
    'snapshot security groups: sg-0123abcd, sg-89abcdef\r',
  ].join('\n');

  it('each template must match one whole (trimmed) line, order free', () => {
    const detailed = assertOutputDetailed(output, {
      lines_match: ['snapshot security groups: <aws-sg-id-list>', RESTORE],
    });
    assert.ok(detailed.pass);
    assert.deepStrictEqual(
      detailed.checks.map((c) => [c.type, c.expected, c.pass]),
      [
        ['lines_match', 'snapshot security groups: <aws-sg-id-list>', true],
        ['lines_match', RESTORE, true],
      ],
    );
  });

  it('a failure keeps the template as expected and the pattern as detail', () => {
    const result = assertOutput('restore group id: web-cache-restore', {
      lines_match: [RESTORE],
    });
    assert.strictEqual(result.pass, false);
    assert.strictEqual(result.expected, RESTORE);
    assert.strictEqual(
      result.pattern,
      '^(?:restore\\s+group\\s+id:\\s+(?:[A-Za-z0-9][A-Za-z0-9_-]*)-restore-(?:[0-9]{12,14}))$',
    );
  });

  it('the echoed command cannot satisfy it (vacuity check)', () => {
    // The echo holds the template text but not the shape of a returned value.
    const echoOnly =
      '$ echo "restore group id: web-cache-restore-$(date +%Y%m%d%H%M)"';
    assert.strictEqual(
      assertOutput(echoOnly, { lines_match: [RESTORE] }).pass,
      false,
    );
    // `contains` on the same capture passes for the wrong reason.
    assert.strictEqual(
      assertOutput(echoOnly, { contains: 'restore group id' }).pass,
      true,
    );
  });

  it('an invalid template fails with the problem instead of throwing', () => {
    const result = assertOutput('x', { lines_match: ['<nope>'] });
    assert.strictEqual(result.pass, false);
    assert.match(result.expected, /unknown placeholder <nope>/);
  });
});

describe('lines_match: manual text', () => {
  const expect = { lines_match: ['a | b: <word>'] };
  it('prints the template verbatim, quoted per format', () => {
    assert.deepStrictEqual(renderExpectParts(expect), [
      'a line matches: a | b: <word>',
    ]);
    assert.deepStrictEqual(renderExpectParts(expect, 'markdown'), [
      'a line matches: `a | b: <word>`',
    ]);
    assert.deepStrictEqual(renderExpectParts(expect, 'markdown-table'), [
      'a line matches: `a \\| b: <word>`',
    ]);
    assert.deepStrictEqual(
      renderExpectParts({ lines_match: ['id: <word>-restore'] }, 'confluence'),
      ['a line matches: {{id: <word>\\-restore}}'],
    );
  });

  it('in a table cell, a backslash before | cannot end the cell', () => {
    // GFM: `\\` is an escape pair, so `a\\|b` would split the cell at `|`.
    assert.deepStrictEqual(
      renderExpectParts({ lines_match: ['a\\|b'] }, 'markdown-table'),
      ['a line matches: `a\\\\\\|b`'],
    );
  });

  it('never runs the template through the matches humanizer', () => {
    const [part] = renderExpectParts({ lines_match: [RESTORE] });
    assert.ok(part.includes('<timestamp>'));
  });
});

describe('lines_match: parse-time check over the whole operation', () => {
  it('finds bad templates in steps, sub-steps, variants and rollbacks', () => {
    const op = {
      steps: [
        {
          name: 'A',
          expect: { lines_match: ['ok <word>'] },
          sub_steps: [{ name: 'B', expect: [{ lines_match: ['<nope>'] }] }],
          variants: { production: { expect: { lines_match: ['x < y'] } } },
          rollback: [{ name: 'R', expect: { lines_match: ['<timestmp>'] } }],
        },
      ],
      rollback: { steps: [{ name: 'G', expect: { lines_match: ['<ip>'] } }] },
    } as unknown as Pick<Operation, 'steps' | 'rollback'>;
    const errors = operationLineTemplateErrors(op).map((e) => e.message);
    assert.strictEqual(errors.length, 4);
    assert.match(errors[0], /^step "A \[variants.production\]": .*`<`/);
    assert.match(errors[1], /^step "B": lines_match\[0\] "<nope>": unknown/);
    assert.match(errors[2], /^step "R": .*<timestmp>/);
    assert.match(errors[3], /^step "G": .*<ip>/);
  });
});
