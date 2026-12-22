import assert from 'node:assert';
import { describe, it } from 'node:test';
import { generateConfluenceContent } from '../../src/cli/commands/generate';
import { timelineSteps } from '../../src/lib/step-walk';
import { generateManualWithMetadata } from '../../src/manuals/generator';
import { parseFixture } from '../fixtures/fixtures';

/** `section X` → the task lines under it, from a Mermaid Gantt block. */
function sections(text: string): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  let current = '';
  for (const line of text.split('\n')) {
    const section = line.match(/^\s*section (.+)$/);
    if (section) current = section[1].trim();
    else if (/^\s*(```|\{code)/.test(line))
      current = ''; // end of the chart
    else if (current && /:\s*2026-/.test(line))
      out[current] = [...(out[current] ?? []), line.split(':')[0].trim()];
  }
  return out;
}

// Only top-level steps have a phase (`validate` warns on a sub-step's). The
// Gantt drew each sub-step in its OWN phase: one without `phase` under a
// preflight step landed in Flight, one with `phase: postflight` in
// Post-Flight, away from the step it belongs to.
describe('Gantt: a sub-step is drawn in its top-level step’s phase', () => {
  const expected = {
    'Pre-Flight Phase': [
      'Check web-server',
      'Child without phase',
      'Child with postflight',
    ],
    'Flight Phase': ['Deploy web-server'],
  };

  it('timelineSteps gives each sub-step its top-level step’s phase', async () => {
    const op = await parseFixture('ganttSubstepPhase');
    assert.deepStrictEqual(
      timelineSteps(op.steps).map((s) => [s.name, s.phase]),
      [
        ['Check web-server', 'preflight'],
        ['Child without phase', 'preflight'],
        ['Child with postflight', 'preflight'],
        ['Deploy web-server', 'flight'],
      ],
    );
  });

  it('Markdown --gantt', async () => {
    const op = await parseFixture('ganttSubstepPhase');
    const md = generateManualWithMetadata(
      op,
      undefined,
      undefined,
      false,
      true,
    );
    assert.deepStrictEqual(sections(md), expected);
  });

  it('Confluence --gantt', async () => {
    const op = await parseFixture('ganttSubstepPhase');
    const text = generateConfluenceContent(op, false, true);
    assert.deepStrictEqual(sections(text), expected);
  });
});
