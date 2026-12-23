import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { stringify } from 'yaml';
import type { LoadedReplay } from './load-replay';
import { redactLocalPaths } from './path-redact';

/**
 * A recorded run's outputs as `evidence.results` YAML: one document per step,
 * headed by the step it belongs to. Printed, never written into the runbook:
 * the output needs a person's review first, and a step may come from `uses:`
 * or `foreach`, where there is no single place to write to.
 *
 * Local paths are stripped, as in `report.md`. An output captured while its
 * command still ran is left out: it is not a sample of the finished command.
 */
export function evidenceSnippets(replay: LoadedReplay): {
  yaml: string;
  steps: number;
} {
  const bases = {
    home: homedir(),
    runDir: dirname(replay.jsonlPath),
    opDir: dirname(replay.operationFile),
  };
  const usable = replay.result.outputs.filter((o) => !o.recording.partial);
  const docs = usable.map(({ flat, recording }) => {
    // A name may span lines (the short form's first line does not).
    const name = flat.step.name.replace(/\s+/g, ' ');
    const body = stringify(
      {
        evidence: {
          results: {
            [replay.environment]: [
              {
                type: 'command_output',
                description: `Recorded in a run on ${recording.at.slice(0, 10)}`,
                content: redactLocalPaths(recording.output, bases),
              },
            ],
          },
        },
      },
      { lineWidth: 0 },
    );
    return `# Step ${flat.label}: ${name}\n${body}`;
  });
  return { yaml: docs.join('---\n'), steps: usable.length };
}
