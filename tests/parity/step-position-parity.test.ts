import assert from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';
import { dump } from 'js-yaml';
import { operationDocsMarkdown } from '../../src/cli/commands/generate';
import { depGraphOf, prepareFlatOperation } from '../../src/cli/commands/run';
import { OperationValidator } from '../../src/cli/commands/validate';
import { buildDryRunPlan } from '../../src/lib/dry-run-plan';
import type { GenerationMetadata } from '../../src/lib/git-metadata';
import { withInheritedSessions } from '../../src/lib/session-inheritance';
import { resolveOperationVariablesForManual } from '../../src/lib/step-resolution';
import { generateADFString } from '../../src/manuals/adf-generator';
import {
  generateManualWithMetadata,
  generateSingleEnvManual,
} from '../../src/manuals/generator';
import type { Operation } from '../../src/models/operation';
import { parseOperation } from '../../src/operations/parser';
import {
  PARITY_FIELDS,
  type ParityProbe,
  STEP_SCHEMA_FIELDS,
} from './step-position-probes';

/**
 * GUARDRAIL: a step field means the same thing wherever the step sits.
 *
 * The same bug kept coming back: a field that works on a top-level step is
 * silently dropped (or checked differently) on a sub-step. `needs` was
 * ignored on sub-steps with only a warning, `session` was not inherited,
 * a nested rollback `when:` was ignored, `validate` skipped duplicate ids,
 * undefined variables and evidence checks below the top level. Each time
 * one consumer iterated `operation.steps` and nothing noticed.
 *
 * This test puts every probe of every step field (registry:
 * `step-position-probes.ts`) at three positions — a top-level step, a
 * sub-step and a sub-sub-step — and asks every consumer what the field
 * CHANGED there (the output with the field minus the output without it):
 *
 *   validate --strict (lint included) · manual (multi-env Markdown) ·
 *   manual --env (Markdown) · ADF --env · the run's plan (`run --dry-run`)
 *   and the run's `needs` walk.
 *
 * The change must be the same at every position (step numbers, heading
 * levels and YAML paths normalized away). A new schema field without an
 * entry in the registry fails, so nobody can add a field without saying how
 * it behaves on a sub-step. A probe that changes nothing fails too: it
 * would prove nothing.
 */

const META: GenerationMetadata = {
  source_file: 'op.yaml',
  operation_id: 'parity',
  operation_version: '1.0.0',
  generated_at: '2026-01-01T00:00:00Z',
  git_sha: '0'.repeat(40),
  git_branch: 'main',
  git_short_sha: '0000000',
  git_author: 'alice',
  git_date: '2026-01-01T00:00:00Z',
  git_message: 'parity',
  git_dirty: false,
  generator_version: '0.0.0',
};
const START = new Date('2026-01-01T00:00:00Z');
const ENV = 'staging';

type Position = 'top-level step' | 'sub-step' | 'sub-sub-step';
const POSITIONS: Position[] = ['top-level step', 'sub-step', 'sub-sub-step'];

/**
 * Wrap the steps of a probe at a position. A `Filler` sibling closes every
 * level, so a parent never ends up with nothing to do because of the probe
 * (a parent whose children all leave the environment is left out too).
 */
function place(
  steps: Record<string, unknown>[],
  position: Position,
): Record<string, unknown>[] {
  const level = [
    ...steps,
    { name: 'Filler', type: 'manual', instruction: 'Nothing to change.' },
  ];
  if (position === 'top-level step') return level;
  const section = { name: 'Section', type: 'manual', sub_steps: level };
  if (position === 'sub-step') return [section];
  return [{ name: 'Outer', type: 'manual', sub_steps: [section] }];
}

const root = mkdtempSync(join(tmpdir(), 'samaritan-parity-'));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

/** Write the probe's operation (and files) to a fresh directory. */
function writeProbe(probe: ParityProbe, steps: Record<string, unknown>[]) {
  const dir = join(root, String(seq++));
  mkdirSync(dir, { recursive: true });
  for (const [path, content] of Object.entries(probe.files ?? {})) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const op = {
    name: 'Parity probe',
    version: '1.0.0',
    description: 'One step field at one position',
    author: 'alice',
    category: 'maintenance',
    environments: [
      {
        name: 'staging',
        description: 'Staging',
        variables: { APP: 'web-server' },
      },
      {
        name: 'production',
        description: 'Production',
        variables: { APP: 'api-gateway' },
      },
    ],
    ...probe.operation,
    steps,
  };
  const file = join(dir, 'op.yaml');
  writeFileSync(file, dump(op, { lineWidth: -1 }));
  return { dir, file };
}

/** Text that only says WHERE a step is, never what the field did. */
function normalize(line: string): string {
  return (
    line
      // Step numbers: `Step 2.1.3`, `Step 1b1`, `steps 1, 2.1`, `2/7`.
      .replace(
        /\b(Step|step|steps) [0-9][0-9a-z.]*(, [0-9][0-9a-z.]*)*/g,
        '$1 #',
      )
      .replace(/^(\s*\|\s*(?:\[ \]\s*)?)[0-9][0-9a-z.]*\b/, '$1#')
      .replace(/\b\d+\/\d+\b/g, '#/#')
      // Heading levels and the nesting a list or table row is drawn with.
      .replace(/^#{2,6} /, '## ')
      .replace(/(&nbsp;)+/g, '')
      // The phase icon is drawn on top-level rows only: a sub-step runs in
      // its top-level step's phase (`phase` has its own entry).
      .replace(/(✈️|🛫|🛬)/gu, '')
      // ADF draws sign-off as a list on a top-level step, inline in a row.
      .replace(/^Sign-off: ☐ .*$/, (m) => m.replace(/ ☐ /g, '\n- [ ] '))
      .replace(/^(\s*)([-*>] )/, '$2')
      // YAML paths and lint positions.
      .replace(/steps\[\d+\] "[^"]*" → /g, '')
      .replace(/(sub_steps\[\d+\]\.)+/g, '')
      .replace(/\[\d+\]/g, '[#]')
      .replace(/\(\d+:\d+\)/g, '(L:C)')
      // Anchors built from a number; `generate docs` headings (`2.1. Name`).
      .replace(/#step-[0-9a-z-]+/g, '#step-N')
      .replace(/^## [0-9][0-9.]*\. /, '## #. ')
      // A total over the whole file, which the wrapper steps change.
      .replace(/^(- \*\*Steps\*\*:) \d+$/, '$1 N')
      // When it was generated.
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
      .trimEnd()
  );
}

/** Every text node of an ADF document, in order. */
function adfText(json: string): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const child of node) walk(child);
      return;
    }
    if (node && typeof node === 'object') {
      const n = node as Record<string, unknown>;
      if (typeof n.text === 'string') out.push(...n.text.split('\n'));
      for (const v of Object.values(n)) if (typeof v === 'object') walk(v);
    }
  };
  walk(JSON.parse(json));
  return out;
}

type Observation = Record<string, string[]>;

/**
 * Split the lines a normalizer turned into several, and drop layout: blank
 * lines, rules between top-level steps and the header a Markdown table is
 * (re)opened with.
 */
const explode = (lines: string[]): string[] =>
  lines
    .flatMap((l) => l.split('\n'))
    .filter(
      (l) =>
        l.trim() !== '' &&
        l !== '---' &&
        !/^\| Step \|/.test(l) &&
        !/^\|[-|]+\|$/.test(l),
    );

/** What every consumer makes of one operation file. */
async function observe(file: string, dir: string): Promise<Observation> {
  const log = console.log;
  const warn = console.warn;
  console.log = () => {};
  console.warn = () => {};
  try {
    const result = await new OperationValidator().validateFile(file, {
      strict: true,
    });
    const obs: Observation = {
      validate: [
        ...result.errors.map((e) => `error: ${e}`),
        ...result.warnings.map((w) => `warning: ${w}`),
      ],
    };
    let op: Operation;
    try {
      op = await parseOperation(file);
    } catch (e) {
      // A parse error is what validate already reported above.
      obs.parse = [`parse error: ${(e as Error).message}`];
      return normalizeAll(obs);
    }
    obs['manual (multi-env, --gantt)'] = generateManualWithMetadata(
      op,
      META,
      undefined,
      false,
      true,
      dir,
    ).split('\n');
    obs['manual (multi-env, --resolve-vars)'] = generateManualWithMetadata(
      resolveOperationVariablesForManual(op),
      META,
      undefined,
      true,
      false,
      dir,
    ).split('\n');
    obs['manual --env'] = generateSingleEnvManual(op, ENV, false, dir).split(
      '\n',
    );
    obs['manual --env --resolve-vars'] = generateSingleEnvManual(
      resolveOperationVariablesForManual(op, ENV),
      ENV,
      true,
      dir,
    ).split('\n');
    obs['generate docs'] = operationDocsMarkdown(op).split('\n');
    obs['ADF --env'] = adfText(generateADFString(op, META, ENV, false, dir));
    const { flatSteps } = prepareFlatOperation(
      withInheritedSessions(op),
      ENV,
      op.variables?.[ENV] ?? {},
    );
    obs['run plan'] = buildDryRunPlan(
      flatSteps,
      op.variables?.[ENV] ?? {},
      START,
    ).lines;
    const graph = depGraphOf(flatSteps);
    obs['run needs'] = flatSteps.flatMap((f, k) =>
      graph.needsListed[k].length > 0
        ? [
            `${f.step.name} needs ${graph.needsListed[k].map((t) => flatSteps[t].step.name).join(', ')}`,
          ]
        : [],
    );
    return normalizeAll(obs);
  } finally {
    console.log = log;
    console.warn = warn;
  }
}

function normalizeAll(obs: Observation): Observation {
  return Object.fromEntries(
    Object.entries(obs).map(([k, lines]) => [k, explode(lines.map(normalize))]),
  );
}

/** Lines in `a` not matched one-for-one in `b`. */
function minus(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const l of b) left.set(l, (left.get(l) ?? 0) + 1);
  const out: string[] = [];
  for (const l of a) {
    const n = left.get(l) ?? 0;
    if (n > 0) left.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

/** Per consumer: what the field added and removed. */
function delta(withField: Observation, without: Observation) {
  // A file that does not parse has no manual or run: compare what validate
  // and the parser said.
  if (withField.parse || without.parse) {
    const keep = (o: Observation) => ({
      validate: o.validate,
      parse: o.parse ?? [],
    });
    withField = keep(withField);
    without = keep(without);
  }
  const consumers = new Set([
    ...Object.keys(withField),
    ...Object.keys(without),
  ]);
  const out: Record<string, { added: string[]; removed: string[] }> = {};
  for (const c of [...consumers].sort()) {
    const added = minus(withField[c] ?? [], without[c] ?? []).sort();
    const removed = minus(without[c] ?? [], withField[c] ?? []).sort();
    if (added.length || removed.length) out[c] = { added, removed };
  }
  return out;
}

/** The subject, as authored, with and without the probe's field. */
function stepsOf(probe: ParityProbe, withField: boolean) {
  const subject = probe.replace
    ? withField
      ? probe.subject
      : undefined
    : {
        name: 'Subject',
        type: 'manual',
        instruction: 'Do the thing.',
        ...(withField ? probe.subject : probe.baseline),
      };
  return [
    ...(probe.before ??
      (probe.replace
        ? [{ name: 'Before', type: 'manual', command: 'echo before' }]
        : [])),
    ...(subject ? [subject] : []),
    ...(probe.after ?? []),
  ];
}

async function deltaAt(probe: ParityProbe, position: Position) {
  const w = writeProbe(probe, place(stepsOf(probe, true), position));
  const wo = writeProbe(probe, place(stepsOf(probe, false), position));
  return delta(await observe(w.file, w.dir), await observe(wo.file, wo.dir));
}

/** The block of the run plan / manual --env that belongs to `Subject`. */
function subjectBlock(lines: string[], start: RegExp, next: RegExp): string[] {
  const at = lines.findIndex((l) => start.test(l));
  if (at < 0) return ['(Subject not listed)'];
  const end = lines.findIndex((l, k) => k > at && next.test(l));
  return lines.slice(at, end < 0 ? undefined : end);
}

async function subjectView(
  probe: ParityProbe,
  steps: Record<string, unknown>[],
  views: string[],
) {
  const { file, dir } = writeProbe(probe, steps);
  const obs = await observe(file, dir);
  const all: Record<string, string[]> = {
    'run plan': subjectBlock(
      obs['run plan'] ?? [],
      /^ {2}Step # {2}Subject/,
      /^ {2}Step #/,
    ),
    'manual --env': subjectBlock(
      obs['manual --env'] ?? [],
      /^## Step #.*Subject/,
      /^## /,
    ),
  };
  return Object.fromEntries(views.map((v) => [v, all[v]]));
}

describe('a step field behaves the same at every nesting level', () => {
  it('every step field of the schema has an entry in the registry', () => {
    const missing = STEP_SCHEMA_FIELDS.filter((f) => !(f in PARITY_FIELDS));
    const stale = Object.keys(PARITY_FIELDS).filter(
      (f) => !STEP_SCHEMA_FIELDS.includes(f),
    );
    assert.deepStrictEqual(
      missing,
      [],
      `Step field(s) without a sub-step parity entry: ${missing.join(', ')}. ` +
        'Add probes to tests/parity/step-position-probes.ts (or an exemption with the reason): ' +
        'a field that works on a top-level step and is ignored on a sub-step is the bug this guards.',
    );
    assert.deepStrictEqual(stale, [], 'Registry entries for removed fields');
  });

  for (const [field, entry] of Object.entries(PARITY_FIELDS)) {
    describe(field, () => {
      if ('exempt' in entry) {
        it(`exempt: ${entry.exempt}`, () => {});
        return;
      }
      for (const probe of entry.probes) {
        it(
          `${probe.title}: same effect as a top-level step, a sub-step and a sub-sub-step`,
          { todo: probe.todo },
          async () => {
            const top = await deltaAt(probe, 'top-level step');
            assert.ok(
              Object.keys(top).length > 0,
              `probe "${probe.title}" changes nothing on a top-level step, so it proves nothing`,
            );
            for (const position of POSITIONS.slice(1)) {
              const here = await deltaAt(probe, position);
              if ('topLevelOnly' in entry) {
                // Not used below the top level: validate must SAY so,
                // naming the field. Silently ignoring it is the bug.
                const said = (here.validate?.added ?? []).filter((l) =>
                  l.includes(`'${field}'`),
                );
                assert.ok(
                  said.length > 0,
                  `\`${field}\` on a ${position} is not used, and validate does not say so:\n${JSON.stringify(here, null, 2)}`,
                );
                continue;
              }
              // A consumer that draws the field differently below the top
              // level (a documented layout) must still show it there.
              for (const consumer of Object.keys(probe.layout ?? {})) {
                assert.ok(
                  here[consumer] !== undefined || top[consumer] === undefined,
                  `\`${field}\` (${probe.title}) is shown by ${consumer} on a top-level step but not on a ${position}`,
                );
                delete here[consumer];
              }
              const expected = { ...top };
              for (const consumer of Object.keys(probe.layout ?? {}))
                delete expected[consumer];
              assert.deepStrictEqual(
                here,
                expected,
                `\`${field}\` (${probe.title}) acts differently on a ${position} than on a top-level step.\n` +
                  'Expected (top-level) vs actual: a consumer drops or treats the field differently below the top level.',
              );
            }
          },
        );
      }
      for (const probe of 'inherited' in entry ? (entry.inherited ?? []) : []) {
        it(
          `${probe.title}: set on the parent, its sub-step gets it`,
          {
            todo: probe.todo,
          },
          async () => {
            const views = probe.views ?? ['run plan', 'manual --env'];
            const own = { ...probe.subject, ...probe.inheritable };
            const onChild = await subjectView(
              probe,
              place(stepsOf({ ...probe, subject: own }, true), 'sub-step'),
              views,
            );
            const onParent = await subjectView(
              probe,
              [
                {
                  name: 'Section',
                  type: 'manual',
                  ...probe.inheritable,
                  sub_steps: stepsOf(probe, true),
                },
              ],
              views,
            );
            assert.deepStrictEqual(
              onParent,
              onChild,
              `\`${field}\` set on a parent step does not reach its sub-step the way it does when set on the sub-step itself`,
            );
          },
        );
      }
    });
  }
});
