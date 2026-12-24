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
        'Add probes to tests/parity/step-position-probes.ts: ' +
        'a field that works on a top-level step and is ignored on a sub-step is the bug this guards.',
    );
    assert.deepStrictEqual(stale, [], 'Registry entries for removed fields');
  });

  for (const [field, entry] of Object.entries(PARITY_FIELDS)) {
    describe(field, () => {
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
              const expected = { ...top };
              for (const consumer of probe.layout?.consumers ?? []) {
                assert.ok(
                  here[consumer] !== undefined || top[consumer] === undefined,
                  `\`${field}\` (${probe.title}) is shown by ${consumer} on a top-level step but not on a ${position}`,
                );
                delete here[consumer];
                delete expected[consumer];
              }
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
              place(stepsOf(probe, true), 'sub-step', probe.inheritable),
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
