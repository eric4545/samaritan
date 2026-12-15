import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { lintFile } from '../../src/cli/commands/lint';
import {
  defaultLintConfig,
  type LintConfig,
  LintConfigError,
  loadLintConfig,
  readLintConfig,
} from '../../src/lib/lint/config';
import { lintOperation } from '../../src/lib/lint/engine';
import { LINT_REGISTRY } from '../../src/lib/lint/rules';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';
import { getFixturePath } from '../fixtures/fixtures';

const RULE = 'style/terminology';
const GLOSSARY = { revert: 'rollback' };

function lint(
  steps: unknown[],
  config: Partial<LintConfig> = { glossary: GLOSSARY },
  extra: Record<string, unknown> = {},
) {
  const operation = {
    name: 'terms',
    version: '1.0.0',
    description: 'x',
    environments: [
      { name: 'staging', description: 's' },
      { name: 'production', description: 'p' },
    ],
    ...extra,
    steps,
  } as unknown as Operation;
  return lintOperation(operation, {
    operationFile: join(tmpdir(), 'terms.yaml'),
    config: { ...defaultLintConfig(), ...config },
  }).filter((f) => f.ruleId === RULE);
}

const step = (more: Record<string, unknown>) => ({
  name: 'Switch traffic',
  type: 'manual',
  ...more,
});

function tempFile(name: string, text: string, dir?: string): string {
  const file = join(
    dir ?? mkdtempSync(join(tmpdir(), 'samaritan-terms-')),
    name,
  );
  writeFileSync(file, text);
  return file;
}

describe('style/terminology', () => {
  it('flags the term in a step name, instruction and description', () => {
    const findings = lint([
      step({
        name: 'Revert traffic',
        instruction: 'If 5xx exceeds 1%, revert the change.',
        description: 'A revert takes one minute.',
      }),
    ]);
    assert.deepStrictEqual(
      findings.map((f) => f.message),
      [
        'step "Revert traffic": "Revert" → "rollback" (team glossary)',
        'step "Revert traffic" (instruction): "revert" → "rollback" (team glossary)',
        'step "Revert traffic" (description): "revert" → "rollback" (team glossary)',
      ],
    );
    assert.strictEqual(findings[0].severity, 'warning');
    assert.strictEqual(findings[0].tier, 3);
  });

  it('passes the agreed term', () => {
    assert.deepStrictEqual(
      lint([
        step({
          name: 'Run the rollback',
          instruction: 'Run the rollback.',
          description: 'The rollback takes one minute.',
        }),
      ]),
      [],
    );
  });

  it('skips fenced paste blocks and inline code', () => {
    const instruction = [
      'Run `revert.sh` as written:',
      '```',
      'git revert HEAD',
      '```',
      '~~~text',
      'revert',
      '~~~',
    ].join('\n');
    assert.deepStrictEqual(
      lint([step({ instruction, description: 'Calls `git revert` for you.' })]),
      [],
    );
  });

  it('is word-bounded: "reverted" is not "revert"', () => {
    assert.deepStrictEqual(
      lint([step({ instruction: 'The change was reverted; nonrevertable.' })]),
      [],
    );
  });

  it('matches multi-word keys across whitespace, any case', () => {
    const findings = lint([step({ instruction: 'Roll\tBack the release.' })], {
      glossary: { 'roll back': 'rollback' },
    });
    assert.strictEqual(findings.length, 1);
    assert.match(findings[0].message, /"Roll\tBack" → "rollback"/);
  });

  it('does not read command or expect', () => {
    assert.deepStrictEqual(
      lint([
        step({
          command: 'git revert --no-edit HEAD',
          expect: { contains: 'revert' },
        }),
      ]),
      [],
    );
  });

  it('names the line inside a multi-line field', () => {
    const findings = lint([
      step({ instruction: 'Watch the dashboard.\nThen revert it.' }),
    ]);
    assert.deepStrictEqual(
      findings.map((f) => f.message),
      [
        'step "Switch traffic" (instruction, line 2): "revert" → "rollback" (team glossary)',
      ],
    );
  });

  it('reports each glossary key once per line, in line order', () => {
    const findings = lint(
      [step({ instruction: 'Undo it, then revert it, then revert again.' })],
      { glossary: { revert: 'rollback', undo: 'rollback' } },
    );
    assert.deepStrictEqual(
      findings.map((f) => f.message.match(/"(\w+)" →/)?.[1]),
      ['Undo', 'revert'],
    );
  });

  it('checks sub-steps, variants.<env>, step and operation rollback', () => {
    const findings = lint(
      [
        step({
          variants: {
            production: {
              name: 'Revert in production',
              instruction: 'Revert the pool.',
            },
          },
          sub_steps: [
            { name: 'Child', type: 'manual', instruction: 'Revert it.' },
          ],
          rollback: [{ name: 'Undo', description: 'Revert the pool.' }],
        }),
      ],
      { glossary: GLOSSARY },
      {
        rollback: {
          steps: [{ name: 'Global', instruction: 'Revert everything.' }],
        },
      },
    );
    const messages = findings.map((f) => f.message).sort();
    assert.deepStrictEqual(messages, [
      'step "Child" (instruction): "Revert" → "rollback" (team glossary)',
      'step "Global" (instruction): "Revert" → "rollback" (team glossary)',
      'step "Switch traffic [variants.production]" (instruction): "Revert" → "rollback" (team glossary)',
      'step "Switch traffic [variants.production]": "Revert" → "rollback" (team glossary)',
      'step "Undo" (description): "Revert" → "rollback" (team glossary)',
    ]);
  });

  it('does not re-read the base name on a variant without its own name', () => {
    const findings = lint([
      step({
        name: 'Revert traffic',
        variants: { production: { instruction: 'Run the rollback.' } },
      }),
    ]);
    assert.strictEqual(findings.length, 1, JSON.stringify(findings));
  });

  it('finds nothing without a glossary', () => {
    assert.deepStrictEqual(
      lint([step({ name: 'Revert', instruction: 'revert' })], {}),
      [],
    );
  });

  it('is off when the config turns it off', () => {
    assert.deepStrictEqual(
      lint([step({ instruction: 'revert' })], {
        glossary: GLOSSARY,
        rules: { [RULE]: 'off' },
      }),
      [],
    );
  });
});

describe('style/terminology from a file', () => {
  const FILE = getFixturePath('lintTerminology');
  const config = () =>
    tempFile(
      'samaritan.config.yaml',
      'lint:\n  glossary:\n    revert: rollback\n',
    );

  it('locates name, description and instruction line; the rest is silent', async () => {
    const result = await lintFile(FILE, config());
    const hits = result.findings.filter((f) => f.ruleId === RULE);
    assert.deepStrictEqual(
      hits.map((f) => [f.location?.line, f.location?.column]),
      [
        [13, 5], // name: the key
        [15, 5], // description: the key
        [18, 7], // instruction line 2: the text line itself
      ],
      JSON.stringify(hits),
    );
    assert.ok(hits.every((f) => f.severity === 'warning'));
  });
});

describe('lint.glossary config', () => {
  it('adds up across extends; a later key overrides the same term', () => {
    const preset = tempFile(
      'preset.yaml',
      'lint:\n  glossary:\n    revert: rollback\n    undo: rollback\n',
    );
    const file = tempFile(
      'samaritan.config.yaml',
      `lint:\n  extends: [${preset}]\n  glossary:\n    Revert: rollback (revert is git only)\n    restore: rollback\n`,
    );
    assert.deepStrictEqual(readLintConfig(file, LINT_REGISTRY).glossary, {
      undo: 'rollback',
      Revert: 'rollback (revert is git only)',
      restore: 'rollback',
    });
  });

  for (const [label, body] of [
    ['a non-string value', '    revert: 1\n'],
    ['a null value', '    revert:\n'],
    ['an empty value', "    revert: ''\n"],
    ['a blank key', "    ' ': rollback\n"],
  ]) {
    it(`rejects ${label}`, () => {
      const file = tempFile(
        'samaritan.config.yaml',
        `lint:\n  glossary:\n${body}`,
      );
      assert.throws(
        () => readLintConfig(file, LINT_REGISTRY),
        (e: unknown) =>
          e instanceof LintConfigError && /lint\.glossary/.test(e.message),
      );
    });
  }

  it('rejects a list instead of a mapping', () => {
    const file = tempFile(
      'samaritan.config.yaml',
      'lint:\n  glossary: [revert]\n',
    );
    assert.throws(() => readLintConfig(file, LINT_REGISTRY), LintConfigError);
  });
});

/** Every example operation (the corpus examples-lint-clean uses). */
function exampleOperations(dir = 'examples'): string[] {
  const skip = [
    'examples/templates',
    'examples/common',
    'examples/environments',
    'examples/postmortems',
    'examples/lint/presets',
  ];
  return readdirSync(dir)
    .sort()
    .flatMap((name) => {
      const path = `${dir}/${name}`;
      if (statSync(path).isDirectory()) {
        return skip.includes(path) ? [] : exampleOperations(path);
      }
      return name.endsWith('.yaml') && name !== 'samaritan.config.yaml'
        ? [path]
        : [];
    });
}

describe('style/terminology over examples/', () => {
  it('with no glossary, lint output is identical to the rule turned off', async () => {
    for (const file of exampleOperations()) {
      const operation = await parseOperation(file);
      const base = { ...loadLintConfig(file, LINT_REGISTRY), glossary: {} };
      const on = lintOperation(operation, {
        operationFile: file,
        config: base,
      });
      const off = lintOperation(operation, {
        operationFile: file,
        config: { ...base, rules: { ...base.rules, [RULE]: 'off' } },
      });
      assert.deepStrictEqual(JSON.stringify(on), JSON.stringify(off), file);
    }
  });
});

describe('validate: style/terminology is a warning only', () => {
  it('prints the finding and keeps exit 0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'samaritan-terms-validate-'));
    tempFile(
      'samaritan.config.yaml',
      'lint:\n  glossary:\n    revert: rollback\n',
      dir,
    );
    const file = tempFile(
      'op.yaml',
      [
        'name: terms',
        'version: 1.0.0',
        'description: x',
        'environments:',
        '  - name: staging',
        '    description: s',
        'steps:',
        '  - name: Revert traffic',
        '    type: manual',
        '    instruction: Watch the dashboard.',
        '',
      ].join('\n'),
      dir,
    );
    const r = spawnSync(
      resolve('node_modules/.bin/tsx'),
      [resolve('src/cli/index.ts'), 'validate', file],
      { encoding: 'utf8', timeout: 30_000 },
    );
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /lint \[style\/terminology\]/);
    assert.match(r.stdout, /"Revert" → "rollback"/);
    assert.match(r.stdout, /Operation validation passed/);
  });
});
