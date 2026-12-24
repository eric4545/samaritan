import assert from 'node:assert';
import { describe, it } from 'node:test';
import {
  delta,
  observe,
  POSITIONS,
  type Position,
  place,
  stepsOf,
  writeProbe,
} from './position-harness';
import { PARITY_FIELDS, type ParityProbe } from './step-position-probes';

/**
 * GUARDRAIL: `step-position-parity.test.ts` for rollbacks.
 *
 * A rollback entry accepts every step field (`rollback-parity.test.ts` checks
 * the schema), but nothing checked that the field DOES anything there: a
 * nested `uses:` passed `validate` and reached the operator as an empty row.
 * This test puts every probe of every step field in every rollback list, as
 * an entry, a sub-step and a sub-sub-step, and asserts:
 *
 *   1. what an entry shows, its sub-steps show too, in every consumer;
 *   2. a consumer that shows the field on a step shows it on a rollback
 *      entry, or `GAPS` says it does not. The list is exact: a new gap fails,
 *      and so does one that was closed and left in the list.
 */

type Yaml = Record<string, unknown>;

const forward = (fields: Yaml = {}): Yaml => ({
  name: 'Forward',
  type: 'manual',
  command: 'echo forward',
  ...fields,
});

/** Every place a rollback list can be written. */
const LISTS: Record<string, (list: Yaml[]) => Yaml> = {
  'rollback.steps': (list) => ({
    steps: [forward()],
    rollback: { automatic: false, steps: list },
  }),
  "a step's rollback": (list) => ({ steps: [forward({ rollback: list })] }),
  "a sub-step's rollback": (list) => ({
    steps: [
      {
        name: 'Parent',
        type: 'manual',
        sub_steps: [forward({ rollback: list })],
      },
    ],
  }),
  'variants.<env>.rollback': (list) => ({
    steps: [forward({ variants: { staging: { rollback: list } } })],
  }),
};

/** The words the probe's author wrote (in the YAML or a `uses:` file). */
function authoredWords(probe: ParityProbe): Set<string> {
  const text = JSON.stringify([
    stepsOf(probe, true),
    stepsOf(probe, false),
    Object.values(probe.files ?? {}),
  ]);
  // `${NAME}` stays in a foreach name, which a lone entry's cell omits.
  const placeholders = [...text.matchAll(/\$\{(\w+)\}/g)].map((m) => m[1]);
  return new Set(
    // The names place() and stepsOf() give are layout: a lone entry's cell
    // has no name in it.
    (text.replace(/\\n/g, ' ').match(/[\w-]{2,}/g) ?? []).filter(
      (w) =>
        !['Subject', 'Filler', 'Section', 'Outer', ...placeholders].includes(w),
    ),
  );
}

type Shown = Record<string, string[]>;

/**
 * Per consumer, which authored words the probe added or removed. A rollback
 * is a table cell, a row or a heading depending on its list and depth, so
 * lines cannot be compared; the author's own words can.
 */
async function shownAt(
  probe: ParityProbe,
  position: Position,
  wrap: (list: Yaml[]) => Yaml,
): Promise<Shown> {
  const words = authoredWords(probe);
  const observed = async (withField: boolean) => {
    const { steps, ...operation } = wrap(
      place(stepsOf(probe, withField), position),
    );
    const { file, dir } = writeProbe(
      { ...probe, operation: { ...probe.operation, ...operation } },
      steps as Yaml[],
    );
    return observe(file, dir);
  };
  const changes = delta(await observed(true), await observed(false));
  const shown: Shown = {};
  for (const [consumer, change] of Object.entries(changes)) {
    // The dry-run plan lists steps only. The run walks a rollback with the
    // step loop itself (`walkSteps`), covered by the run tests.
    if (consumer.startsWith('run ')) continue;
    // Net count per word: a cell that packs the whole list changes as one
    // line, and what stayed in it is on both sides.
    const net = new Map<string, number>();
    for (const [side, by] of [
      ['added', 1],
      ['removed', -1],
    ] as const) {
      for (const w of change[side].flatMap(
        (line) => line.match(/[\w-]{2,}/g) ?? [],
      )) {
        if (words.has(w)) net.set(w, (net.get(w) ?? 0) + by);
      }
    }
    const said = [...net]
      .filter(([, n]) => n !== 0)
      .map(([w, n]) => `${n > 0 ? 'added' : 'removed'} ${w}`);
    shown[consumer] = said.length > 0 ? said.sort() : ['changed'];
  }
  return shown;
}

const MD_TABLES = [
  'manual (multi-env, --gantt)',
  'manual (multi-env, --resolve-vars)',
];
const MD_SINGLE = ['manual --env', 'manual --env --resolve-vars'];
const MANUALS = [...MD_TABLES, ...MD_SINGLE, 'ADF --env', 'Confluence'];
const DOCS = 'generate docs';
const VARIANT_LIST = 'variants.<env>.rollback';

/**
 * KNOWN GAPS: accepted on a rollback entry, yet these consumers do not show
 * it there (`ALL`: none does). Each one is a field that is silently ignored.
 * Close one by fixing the consumer and deleting its line; do not add one to
 * make a new field pass.
 */
const ALL = 'ALL';
const GAPS: Record<string, string[] | typeof ALL> = {
  'type: type: approval': ALL,
  'id: an id is unique among the steps': ALL,
  'description: shown': ALL,
  'timeout: a timeout': [DOCS],
  'estimated_duration: shown': ALL,
  'evidence: required with types': [
    ...MD_TABLES,
    'ADF --env',
    DOCS,
    'validate',
  ],
  'evidence: required without types is reported': [
    ...MD_TABLES,
    'ADF --env',
    DOCS,
  ],
  'confirm: shown': [DOCS],
  'needs: an earlier step is walked first': ALL,
  'needs: a name that matches no step is an error': MANUALS,
  'needs: a later step is an error': MANUALS,
  'approval: an approval in an emergency operation is reported': ALL,
  'phase: a phase': ALL,
  'section_heading: rendered as a heading': ALL,
  'timeline: a duration': ALL,
  'ticket: shown': ALL,
  'continue_on_error: shown by generate docs': ALL,
};
/** More of them, in `variants.<env>.rollback` only. */
const VARIANT_GAPS: Record<string, string[] | typeof ALL> = {
  'id: a later step names it in needs': ALL,
  'needs: a name that matches no step is an error': ALL,
  'needs: a later step is an error': ALL,
  'expect: shown': ['validate'],
  'verify: the deprecated shorthand becomes expect': ['validate'],
};

/** What this consumer never shows in this list, whatever the field. */
function outOfReach(field: string, list: string, consumer: string): boolean {
  if (consumer !== DOCS || list === 'rollback.steps') return false;
  // `generate docs` has no variants (of steps either), and prints a step's
  // rollback entry as its command alone, without the name.
  return list === VARIANT_LIST || field === 'name';
}

describe('a step field means the same in a rollback', () => {
  const probes = Object.entries(PARITY_FIELDS)
    // No rollback of a rollback (ROLLBACK_EXCLUDED_FIELDS).
    .filter(([field]) => field !== 'rollback')
    .flatMap(([field, entry]) =>
      entry.probes.map((probe) => ({
        field,
        probe,
        key: `${field}: ${probe.title}`,
      })),
    );

  it('every known gap names a probe', () => {
    const keys = probes.map((p) => p.key);
    assert.deepStrictEqual(
      [...Object.keys(GAPS), ...Object.keys(VARIANT_GAPS)].filter(
        (k) => !keys.includes(k),
      ),
      [],
    );
  });

  for (const { field, probe, key } of probes) {
    it(key, async () => {
      const onStep = Object.keys(
        await shownAt(probe, 'top-level step', (steps) => ({ steps })),
      );
      for (const [list, wrap] of Object.entries(LISTS)) {
        const entry = await shownAt(probe, 'top-level step', wrap);

        for (const position of POSITIONS.slice(1)) {
          const nested = await shownAt(probe, position, wrap);
          const lost = Object.entries(entry).flatMap(([consumer, said]) =>
            said
              .filter((s) => !nested[consumer]?.includes(s))
              .map((s) => `${consumer}: ${s}`),
          );
          assert.deepStrictEqual(
            lost,
            [],
            `\`${key}\` in ${list}: shown on an entry, lost on its ${position}`,
          );
        }

        const reachable = onStep.filter((c) => !outOfReach(field, list, c));
        const known =
          (list === VARIANT_LIST ? VARIANT_GAPS[key] : undefined) ??
          GAPS[key] ??
          [];
        assert.deepStrictEqual(
          reachable.filter((c) => !entry[c]).sort(),
          reachable.filter((c) => known === ALL || known.includes(c)).sort(),
          `\`${key}\` in ${list}: the consumers that ignore it there (actual) are not the known gaps (expected). ` +
            'A new one: the field is silently dropped from a rollback, fix the consumer. A closed one: delete it from GAPS.',
        );
      }
    });
  }
});
