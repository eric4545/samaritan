import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Command, Option } from 'commander';
import { evidenceSnippets } from '../../lib/evidence-export';
import { loadReplay } from '../../lib/load-replay';
import {
  generateReport,
  REPORT_FORMATS,
  type ReportFormat,
  type ReportOptions,
} from '../../lib/report-generator';
import { mergeSessions } from '../../lib/report-merge';

interface ReportCliOptions {
  output?: string;
  format?: ReportFormat;
}

function reportOptions(options: ReportCliOptions): ReportOptions {
  return {
    format: options.format ?? 'markdown',
    // Evidence files are linked relative to where the report is written.
    ...(options.output ? { linkFrom: dirname(resolve(options.output)) } : {}),
  };
}

/**
 * `-f, --format`. No Commander default on purpose: `report merge` reads the
 * options through `optsWithGlobals()`, and a parent default would overwrite
 * the value given to `merge` (see below).
 */
const formatOption = (): Option =>
  new Option(
    '-f, --format <format>',
    'Output format; html is one self-contained file with screenshot/photo evidence embedded (default: markdown)',
  ).choices(REPORT_FORMATS);

function writeOrPrint(
  text: string,
  options: ReportCliOptions,
  what: string,
): void {
  if (options.output) {
    writeFileSync(options.output, text, 'utf-8');
    console.log(`📄 ${what} written to ${options.output}`);
  } else {
    console.log(text);
  }
}

export const reportCommand = new Command('report')
  .description(
    'Generate an evidence report (Markdown or HTML) from a JSONL session log',
  )
  .argument('<jsonl>', 'Path to the JSONL session log file')
  .option('-o, --output <file>', 'Output file path (default: stdout)')
  .addOption(formatOption())
  .action((jsonlPath: string, options: ReportCliOptions) => {
    writeOrPrint(
      generateReport(jsonlPath, reportOptions(options)),
      options,
      'Evidence report',
    );
  });

// `report merge <sessions...>` — consolidate several operators' partial runs of
// the SAME operation (each focused via `run --pic <name>`) into one report,
// attributing every step to the operator who actually ran it.
reportCommand
  .command('merge')
  .description(
    'Merge multiple run sessions of the same operation into one consolidated report',
  )
  .argument('<sessions...>', 'Two or more session IDs to merge')
  .option('-o, --output <file>', 'Output file path (default: stdout)')
  .addOption(formatOption())
  .action(
    (sessions: string[], _options: ReportCliOptions, command: Command) => {
      // The parent `report` declares the same flags, and Commander lets a
      // parent take its own options after the subcommand name: `report merge
      // a b -o out.md` set the PARENT's `output`, so merge printed to stdout
      // and wrote nothing. Read both levels.
      const options = command.optsWithGlobals<ReportCliOptions>();
      let text: string;
      try {
        text = mergeSessions(sessions, reportOptions(options));
      } catch (err: any) {
        console.error(`❌ ${err.message}`);
        process.exit(1);
      }
      writeOrPrint(text, options, 'Merged report');
    },
  );

// `report evidence <run>`: a recorded run's outputs as `evidence.results`, to
// paste into the runbook as a permanent `run --mock` sample.
reportCommand
  .command('evidence')
  .description(
    "Print a recorded run's step outputs as evidence.results YAML, to paste into the operation for run --mock",
  )
  .argument(
    '<session-or-run>',
    'Session id, run directory or events.jsonl of the run',
  )
  .argument(
    '[operation]',
    'Operation file path (default: the file the run recorded)',
  )
  .option('-o, --output <file>', 'Output file path (default: stdout)')
  .action(
    async (
      run: string,
      operation: string | undefined,
      _options: ReportCliOptions,
      command: Command,
    ) => {
      // Both levels, as for `merge`: the parent takes `-o` for itself.
      const options = command.optsWithGlobals<ReportCliOptions>();
      try {
        const replay = await loadReplay(run, { operationFile: operation });
        for (const warning of replay.warnings) console.error(`⚠️  ${warning}`);
        const { yaml, steps } = evidenceSnippets(replay);
        if (steps === 0)
          throw new Error(
            'This run recorded no output for a step of this operation (only [v] and run.capture_output record it).',
          );
        writeOrPrint(yaml, options, `Evidence of ${steps} step(s)`);
        console.error(
          '⚠️  This is real output. Remove secrets, hosts and account ids before you commit it.',
        );
      } catch (err: any) {
        console.error(`❌ ${err.message}`);
        process.exitCode = 1;
      }
    },
  );
