import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { Command } from 'commander';
import { renderCliReference } from '../../scripts/gen-docs/cli';
import { renderSchemaReference } from '../../scripts/gen-docs/schema';
import { buildProgram } from '../../src/cli/program';

// The generated reference is a build artifact (docs/reference/ is gitignored), so
// there is no committed copy to diff against. What must be guaranteed instead is
// that the generator is COMPLETE: a command or flag that exists in the CLI but is
// skipped by the renderer would silently reintroduce exactly the drift this whole
// mechanism exists to remove.

function allCommands(cmd: Command, acc: Command[] = []): Command[] {
  for (const child of cmd.commands) {
    if (child.name() === 'help') continue;
    acc.push(child);
    allCommands(child, acc);
  }
  return acc;
}

describe('CLI reference generator', () => {
  const program = buildProgram();
  const output = renderCliReference(program);

  it('documents every registered command', () => {
    // Commands are rendered under their full invocable path (`generate manual`),
    // not their bare name, so assert on the path.
    const fullPath = (cmd: Command): string => {
      const parts: string[] = [];
      let current: Command | null = cmd;
      while (current?.parent) {
        parts.unshift(current.name());
        current = current.parent;
      }
      return parts.join(' ');
    };
    const missing = allCommands(program)
      .map(fullPath)
      .filter((path) => !output.includes(`\`${path}\``));
    assert.deepStrictEqual(
      missing,
      [],
      `commands missing from generated docs: ${missing}`,
    );
  });

  it('documents every flag of every command', () => {
    const missing: string[] = [];
    for (const cmd of [program, ...allCommands(program)]) {
      for (const option of cmd.options) {
        if (!output.includes(option.flags)) {
          missing.push(`${cmd.name()} ${option.flags}`);
        }
      }
    }
    assert.deepStrictEqual(
      missing,
      [],
      `flags missing from generated docs: ${missing}`,
    );
  });

  it('documents every positional argument', () => {
    const missing: string[] = [];
    for (const cmd of allCommands(program)) {
      for (const arg of cmd.registeredArguments) {
        if (!output.includes(`\`${arg.name()}\``)) {
          missing.push(`${cmd.name()} <${arg.name()}>`);
        }
      }
    }
    assert.deepStrictEqual(
      missing,
      [],
      `arguments missing from generated docs: ${missing}`,
    );
  });

  it('records that it is generated, so nobody hand-edits it', () => {
    assert.match(output, /GENERATED FILE — DO NOT EDIT/);
  });

  it('does not invent commands that the CLI does not have', () => {
    // `generate confluence` was documented in three files for a long time and has
    // never existed; the real subcommands are manual/docs/postmortem/schedule.
    assert.ok(!output.includes('generate confluence'));
  });
});

describe('operation YAML reference generator', () => {
  const output = renderSchemaReference();

  it('renders a table for every documented section', () => {
    for (const heading of [
      '## Operation',
      '## Environment',
      '## Step',
      '## Expect config',
    ]) {
      assert.ok(output.includes(heading), `missing section: ${heading}`);
    }
  });

  it('resolves $refs into links rather than leaking pointers', () => {
    assert.ok(
      !output.includes('#/definitions/'),
      'raw $ref pointer leaked into docs',
    );
    assert.ok(
      !output.includes('#/properties/'),
      'raw $ref pointer leaked into docs',
    );
  });

  it('renders oneOf object branches as objects, not "any"', () => {
    // `environments` and `steps` are arrays of oneOf branches that declare no
    // explicit `type`; without object inference they collapse to a useless
    // "any[]". (`foreach.values` is legitimately untyped, so this is targeted.)
    const row = (field: string) =>
      output.split('\n').find((line) => line.startsWith(`| \`${field}\``)) ??
      '';
    assert.match(row('environments'), /object\[\]/);
    assert.match(row('steps'), /\(object &#124; string\)\[\]/);
    // `type` is optional since the short forms: the reference says so.
    const stepType = output
      .split('## Step\n')[1]
      ?.split('\n')
      .find((line) => line.startsWith('| `type`'));
    assert.match(
      stepType ?? '',
      /\| no \| `"manual"` \| How the step is driven/,
    );
  });

  it('describes every field (no empty Description cell)', () => {
    // 40 rows had none: environment fields, every expect check, step `id`,
    // `command`, `needs`… A new field must say what it does.
    const empty = output
      .split('\n')
      .filter((line) => line.startsWith('| `'))
      .filter((line) => line.split('|')[5]?.trim() === '');
    assert.deepStrictEqual(empty, []);
  });

  it('encodes pipes without mangling backslashes', () => {
    // CodeQL flagged the previous `\|` escaping as incomplete: escaping the pipe
    // with a backslash is only sound if backslashes are escaped too. Escaping
    // them WOULD have been a regression — the one schema value carrying a
    // backslash is a regex inside a code span, where `\\d` renders as a literal
    // double backslash rather than `\d`. Pipes are entity-encoded instead.
    const patternRow = output
      .split('\n')
      .find((line) => line.startsWith('| `version`'));
    assert.ok(patternRow, 'expected the version row to exist');
    assert.match(
      patternRow,
      /\^\\d\+\\\.\\d\+\\\.\\d\+\$/,
      `regex pattern was mangled: ${patternRow}`,
    );
    assert.ok(
      !patternRow.includes('\\\\d'),
      'backslash was double-escaped, which renders literally inside a code span',
    );
  });

  it('never leaves a bare pipe that would break a table row', () => {
    for (const line of output.split('\n')) {
      if (!line.startsWith('|')) continue;
      // Strip the legitimate cell delimiters, then assert nothing else remains.
      const inner = line.replace(/^\||\|$/g, '');
      const cells = inner.split('|');
      assert.strictEqual(
        cells.length,
        5,
        `row has a stray unencoded pipe: ${line}`,
      );
    }
  });

  it('never emits a Vue {{ }} interpolation', () => {
    // VitePress compiles Markdown prose as a Vue template: `{{` outside a
    // fenced block is evaluated, so `${{ }}` in a description rendered as a
    // bare `$` (and `${{ … }}` failed the site build). Fenced blocks are
    // left alone; prose must not contain it.
    let fenced = false;
    for (const line of output.split('\n')) {
      if (line.trimStart().startsWith('```')) fenced = !fenced;
      if (fenced) continue;
      assert.ok(
        !line.includes('{{'),
        `Vue would evaluate this as an interpolation: ${line}`,
      );
    }
  });

  it('never emits a pipe inside a code span', () => {
    // HTML entities are NOT decoded inside backticks, so an entity-encoded pipe
    // there would render as the literal text `&#124;`. Nothing does this today;
    // this test makes it a loud failure rather than a silent rendering bug.
    for (const span of output.matchAll(/`[^`\n]*`/g)) {
      assert.ok(
        !span[0].includes('&#124;') && !span[0].includes('|'),
        `pipe inside a code span will not render correctly: ${span[0]}`,
      );
    }
  });

  it('documents verify as deprecated, everywhere it is accepted', () => {
    // The type column contains escaped pipes (`string \| object`), so match the
    // whole row rather than counting columns.
    const rows = output
      .split('\n')
      .filter((line) => line.startsWith('| `verify`'));
    assert.ok(
      rows.length >= 2,
      'verify should appear on both step and rollback step',
    );
    for (const row of rows) {
      assert.match(
        row,
        /deprecated/i,
        `verify row not marked deprecated: ${row}`,
      );
    }
  });
});

describe('lint rules reference generator', () => {
  it('escapes text VitePress would read as HTML, keeps code spans literal', async () => {
    const { formatRuleList, tableCell } = await import(
      '../../src/cli/commands/lint'
    );
    assert.strictEqual(
      tableCell('runs in <env>; `exec <cmd>` and a|b', true),
      'runs in &lt;env&gt;; `exec <cmd>` and a&#124;b',
    );
    // A | inside a code span cannot be written (an entity shows literally).
    assert.throws(() => tableCell('`set -o errexit|nounset`'), /code span/);
    // Terminal output (--list-rules) keeps < > as typed.
    assert.strictEqual(tableCell('in <env>'), 'in <env>');
    // No raw tag outside a code span anywhere on the generated page.
    for (const line of formatRuleList(undefined, true).split('\n')) {
      const outsideCode = line.replace(/`[^`]*`/g, '');
      assert.ok(!/<[A-Za-z]/.test(outsideCode), `raw HTML in: ${line}`);
    }
  });
});

describe('generated pages build as VitePress (Vue) templates', () => {
  // A raw `<word` outside a code span or fence is compiled as an HTML tag;
  // `--max-warnings <n>`'s description once failed the docs build that way.
  const rawTags = (markdown: string): string[] => {
    let fenced = false;
    return markdown.split('\n').filter((line) => {
      if (line.startsWith('```')) fenced = !fenced;
      if (fenced || line.startsWith('<!--')) return false;
      return /<[A-Za-z]/.test(line.replace(/`[^`]*`/g, ''));
    });
  };
  it('the CLI reference has no raw tag outside code', () => {
    assert.deepStrictEqual(rawTags(renderCliReference(buildProgram())), []);
  });
  it('the YAML reference has no raw tag outside code', () => {
    assert.deepStrictEqual(rawTags(renderSchemaReference()), []);
  });
});
