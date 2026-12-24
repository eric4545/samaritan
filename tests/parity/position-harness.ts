import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after } from 'node:test';
import { dump } from 'js-yaml';
import {
  generateConfluenceContent,
  operationDocsMarkdown,
} from '../../src/cli/commands/generate';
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
import type { ParityProbe } from './step-position-probes';

/**
 * What every consumer makes of one probe at one position, for the parity
 * tests (`step-position-parity`, `rollback-position-parity`).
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

export type Position = 'top-level step' | 'sub-step' | 'sub-sub-step';
export const POSITIONS: Position[] = [
  'top-level step',
  'sub-step',
  'sub-sub-step',
];

/**
 * Wrap the steps of a probe at a position. A `Filler` sibling closes every
 * level, so a parent never ends up with nothing to do because of the probe
 * (a parent whose children all leave the environment is left out too).
 */
export function place(
  steps: Record<string, unknown>[],
  position: Position,
  /** Fields set on `Section`, the subject's parent (inherited probes). */
  sectionFields: Record<string, unknown> = {},
): Record<string, unknown>[] {
  const level = [
    ...steps,
    { name: 'Filler', type: 'manual', instruction: 'Nothing to change.' },
  ];
  if (position === 'top-level step') return level;
  const section = {
    name: 'Section',
    type: 'manual',
    ...sectionFields,
    sub_steps: level,
  };
  if (position === 'sub-step') return [section];
  return [{ name: 'Outer', type: 'manual', sub_steps: [section] }];
}

const root = mkdtempSync(join(tmpdir(), 'samaritan-parity-'));
after(() => rmSync(root, { recursive: true, force: true }));
let seq = 0;

/** Write the probe's operation (and files) to a fresh directory. */
export function writeProbe(
  probe: ParityProbe,
  steps: Record<string, unknown>[],
) {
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
      .replace(/^h[1-6]\. /, 'h#. ')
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

export type Observation = Record<string, string[]>;

/**
 * Split the lines a normalizer turned into several, and drop layout: blank
 * lines, rules between top-level steps and the header a Markdown or Confluence
 * table is (re)opened with.
 */
const explode = (lines: string[]): string[] =>
  lines
    .flatMap((l) => l.split('\n'))
    .filter(
      (l) =>
        l.trim() !== '' &&
        l !== '---' &&
        !/^\|{1,2} Step \|/.test(l) &&
        !/^\|[-|]+\|$/.test(l),
    );

/** What every consumer makes of one operation file. */
export async function observe(file: string, dir: string): Promise<Observation> {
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
    obs.Confluence = generateConfluenceContent(op, false).split('\n');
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
export function delta(withField: Observation, without: Observation) {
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
export function stepsOf(probe: ParityProbe, withField: boolean) {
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
    ...(probe.before ?? []),
    ...(subject ? [subject] : []),
    ...(probe.after ?? []),
  ];
}
