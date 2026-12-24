import fs from 'node:fs';
import path from 'node:path';
import {
  type RollbackAnchors,
  type RollbackLink,
  resolveStepKey,
  rollbackAnchors,
  rollbackLinkFor,
} from '../lib/anchor';
import { renderExpectParts } from '../lib/assertions';
import { conditionManualTexts } from '../lib/condition';
import { confirmLine } from '../lib/confirm';
import { evidenceLinkUrl } from '../lib/evidence-input';
import {
  type GenerationMetadata,
  generateYamlFrontmatter,
} from '../lib/git-metadata';
import {
  buildEffectiveRollback,
  type EffectiveRollbackStep,
} from '../lib/global-rollback';
import { indexToLetters } from '../lib/letter-sequence';
import {
  escapeTableCodePipes,
  escapeTableText,
  tableCodeSpan,
} from '../lib/markdown-table';
import { groupByPhase } from '../lib/phase-grouping';
import {
  filterRollbackStepsForEnvironment,
  hasRollbackContent,
  rollbackAppliesToEnv,
  rollbackEntryIn,
  scopeStepRollbacksToEnv,
  withRollbackPerEnv,
} from '../lib/rollback';
import { rollbackNotes } from '../lib/rollback-notes';
import { withInheritedSessions } from '../lib/session-inheritance';
import {
  mergeStepVariant,
  resolveDisplayText,
  shouldRenderStepForEnvironment,
  substituteExpectVars,
  substituteVariables,
} from '../lib/step-resolution';
import { isStepInScope, outOfScopeNote } from '../lib/step-scope';
import { flattenStepTree, timelineSteps } from '../lib/step-walk';
import { formatTimelineForDisplay } from '../lib/timeline-format';
import { withInheritedWhen } from '../lib/when-inheritance';
import type {
  Environment,
  Operation,
  RollbackStep,
  Step,
} from '../models/operation';
import type { RunEvidenceItem, RunManifest } from '../models/run-manifest';

/**
 * Compact one-line jump-link that replaces the inline rollback block after a
 * step when `aggregate_step_rollbacks` is on. Points at the step's folded entry
 * in the bottom Rollback Plan (anchor emitted there), keeping the main step flow
 * readable instead of repeating the full rollback table inline.
 */
function rollbackJumpLink({ anchor, heading }: RollbackLink): string {
  return `↩ **Rollback:** [${heading} ↓](#${anchor})\n\n`;
}

export function evidenceLang(type: string): string {
  return type === 'command_output' ? 'bash' : 'text';
}

/**
 * Preserve authored single-newline line breaks in Markdown prose without
 * mangling block structure. Fenced code blocks (``` / ~~~) are left verbatim;
 * outside fences, a single newline between two non-blank lines becomes a
 * Markdown hard break ("  \n"). Blank lines (paragraph separators) and the
 * lines around code fences are left untouched, so lists/headings/code fences
 * keep rendering correctly.
 *
 * Without this, the single-env heading layout pushes raw multiline text and
 * Markdown collapses adjacent non-blank lines into one paragraph (e.g.
 * "aa\nbb\ncc" rendered as "aa bb cc").
 */
export function preserveLineBreaks(text: string): string {
  const isFence = (line: string | undefined): boolean =>
    line !== undefined && /^\s*(```|~~~)/.test(line);
  const lines = text.split('\n');
  let inFence = false;
  return lines
    .map((line, i) => {
      if (isFence(line)) {
        inFence = !inFence;
        return line;
      }
      if (inFence) return line;
      const next = lines[i + 1];
      const wantsBreak =
        line.trim() !== '' &&
        next !== undefined &&
        next.trim() !== '' &&
        !isFence(next) &&
        !/ {2,}$/.test(line);
      return wantsBreak ? `${line}  ` : line;
    })
    .join('\n');
}

/**
 * Merge run manifest evidence into the operation's steps and detect orphaned
 * evidence (run manifest entries that don't match any step).
 * Evidence file paths in the run manifest must already be absolute (resolved
 * by the parser) so generators can read them regardless of operationDir.
 */
function augmentOperationWithRunManifest(
  operation: Operation,
  runManifest: RunManifest,
): { operation: Operation; orphanedKeys: string[] } {
  const runSteps = runManifest.steps ?? {};
  const matchedKeys = new Set<string>();

  // Recursive: a run records evidence for sub-steps too, keyed the same way.
  const augment = (step: Step): Step => {
    const subSteps = step.sub_steps?.map(augment);
    const withSubs = subSteps ? { ...step, sub_steps: subSteps } : step;
    const key = resolveStepKey(step);
    const runStep = runSteps[key];
    if (!runStep) return withSubs;
    matchedKeys.add(key);
    return {
      ...withSubs,
      evidence: {
        ...step.evidence,
        results: {
          ...(step.evidence?.results ?? {}),
          // Slot run evidence into the run's environment so formatEvidenceInfo picks it up
          [runManifest.environment]: runStep.evidence,
        },
      },
    };
  };
  // steps-scope: augment() recurses into sub_steps
  const augmentedSteps = operation.steps.map(augment);

  const orphanedKeys = Object.keys(runSteps).filter((k) => !matchedKeys.has(k));
  return { operation: { ...operation, steps: augmentedSteps }, orphanedKeys };
}

function buildRunInfoBlock(runManifest: RunManifest): string {
  const parts: string[] = [`**Run**: ${runManifest.id}`];
  if (runManifest.operator) parts.push(`**Operator**: ${runManifest.operator}`);
  parts.push(`**Env**: ${runManifest.environment}`);
  parts.push(`**Status**: ${runManifest.status}`);
  const ts = runManifest.completed_at ?? runManifest.started_at;
  if (ts) {
    parts.push(`**Date**: ${ts.split('T')[0]}`);
  }
  return `> ${parts.join(' | ')}\n\n`;
}

function buildOrphanedEvidenceSection(
  orphanedKeys: string[],
  runManifest: RunManifest,
): string {
  if (orphanedKeys.length === 0) return '';
  const runSteps = runManifest.steps ?? {};
  let md = '\n---\n\n## Orphaned Evidence\n\n';
  md +=
    '_The following evidence from the run manifest did not match any step in the current operation._\n\n';
  for (const key of orphanedKeys) {
    const step = runSteps[key];
    md += `### ${key}\n\n`;
    for (const item of step.evidence) {
      md += renderEvidenceItemMarkdown(item);
    }
  }
  return md;
}

/**
 * Render a single evidence item as plain markdown (used in heading-based
 * single-env format and orphaned evidence sections).
 */
function renderEvidenceItemMarkdown(
  item: RunEvidenceItem,
  baseDir?: string,
): string {
  let md = '';
  const label = item.description
    ? `**${item.type}**: ${item.description}`
    : `**${item.type}**`;
  md += `${label}\n\n`;

  if (item.file) {
    if (item.type === 'screenshot' || item.type === 'photo') {
      md += `![Evidence](${item.file})\n\n`;
    } else if (item.type === 'command_output' || item.type === 'log') {
      const lang = evidenceLang(item.type);
      try {
        const resolved = baseDir ? path.resolve(baseDir, item.file) : item.file;
        const content = fs.readFileSync(resolved, 'utf-8');
        md += `\`\`\`${lang}\n${content.trimEnd()}\n\`\`\`\n\n`;
      } catch {
        md += `[View ${item.type}](${item.file})\n\n`;
      }
    } else {
      md += `[View ${item.type}](${item.file})\n\n`;
    }
  } else if (evidenceLinkUrl(item)) {
    md += `<${evidenceLinkUrl(item)}>\n\n`;
  } else if (item.content) {
    md += `\`\`\`${evidenceLang(item.type)}\n${item.content.trimEnd()}\n\`\`\`\n\n`;
  }
  return md;
}

function formatEvidenceInfo(
  evidence?: {
    required?: boolean;
    types?: string[];
    results?: Record<
      string,
      Array<{
        type: string;
        file?: string;
        content?: string;
        description?: string;
      }>
    >;
  },
  environmentName?: string,
  operationDir?: string,
): string {
  if (!evidence) return '';

  const types = evidence.types || [];
  const typesText = types.length > 0 ? `: ${types.join(', ')}` : '';
  const status = evidence.required ? 'Required' : 'Optional';

  let result = '';

  // Only show evidence metadata in step column (when environmentName is undefined)
  if (!environmentName) {
    result = `<br>📎 <em>Evidence ${status}${typesText}</em>`;

    // Add an operator capture prompt for command_output evidence: a code block
    // where the operator pastes the command output.
    if (types.includes('command_output')) {
      result += '<br>```bash<br># Paste command output here<br>```';
    }
  }

  // Render evidence results for specific environment
  if (evidence.results && environmentName) {
    const envResults = evidence.results[environmentName];
    if (envResults && envResults.length > 0) {
      result += '<br><br>**Captured Evidence:**';

      for (const evidenceResult of envResults) {
        result += '<br>';

        // Add description if present
        if (evidenceResult.description) {
          result += `<br>**${evidenceResult.type}**: ${evidenceResult.description}`;
        } else {
          result += `<br>**${evidenceResult.type}**:`;
        }

        // Render based on storage type
        if (evidenceResult.file) {
          // For text-based evidence (command_output, log), read and embed file content
          if (
            (evidenceResult.type === 'command_output' ||
              evidenceResult.type === 'log') &&
            operationDir
          ) {
            try {
              const filePath = path.resolve(operationDir, evidenceResult.file);
              const fileContent = fs.readFileSync(filePath, 'utf-8');
              const language = evidenceLang(evidenceResult.type);
              const escapedContent = escapeTableCodePipes(fileContent).replace(
                /\n/g,
                '<br>',
              );
              result += `<br>\`\`\`${language}<br>${escapedContent}<br>\`\`\``;
            } catch (_error) {
              // Fallback to link if file can't be read
              result += `<br>[View ${evidenceResult.type}](${evidenceResult.file}) <em>(error reading file)</em>`;
            }
          }
          // For screenshots/photos, render as image
          else if (
            evidenceResult.type === 'screenshot' ||
            evidenceResult.type === 'photo'
          ) {
            result += `<br>![Evidence](${evidenceResult.file})`;
          }
          // For other file types, render as link
          else {
            result += `<br>[View ${evidenceResult.type}](${evidenceResult.file})`;
          }
        } else if (evidenceLinkUrl(evidenceResult)) {
          result += `<br><${evidenceLinkUrl(evidenceResult)}>`;
        } else if (evidenceResult.content) {
          // Inline content - render in code block
          const language = evidenceLang(evidenceResult.type);
          // Escape pipe characters and convert newlines
          const escapedContent = escapeTableCodePipes(
            evidenceResult.content,
          ).replace(/\n/g, '<br>');
          result += `<br>\`\`\`${language}<br>${escapedContent}<br>\`\`\``;
        }
      }
    }
  }

  return result;
}

function generateGanttChart(operation: Operation): string {
  // Filter steps that have timeline information (including sub-steps)
  const stepsWithTimeline = timelineSteps(operation.steps);

  if (stepsWithTimeline.length === 0) {
    return '';
  }

  let gantt = '```mermaid\n';
  gantt += 'gantt\n';
  gantt += `    title ${operation.name} Timeline\n`;
  gantt += '    dateFormat YYYY-MM-DD HH:mm\n';
  gantt += '    axisFormat %m-%d %H:%M\n\n';

  // Group steps by phase (block-aware: `uses:` blocks stay contiguous)
  const phases = groupByPhase(stepsWithTimeline, (step) => step);

  // Generate sections for each phase
  // Note: Emojis removed from section names as Mermaid doesn't render them correctly
  const phaseNames = {
    preflight: 'Pre-Flight Phase',
    flight: 'Flight Phase',
    postflight: 'Post-Flight Phase',
  };

  // Track previous step name across all phases for auto-dependency
  let previousStepName: string | null = null;

  Object.entries(phases).forEach(([phaseName, phaseSteps]) => {
    if (phaseSteps.length === 0) return;

    gantt += `    section ${phaseNames[phaseName as keyof typeof phaseNames]}\n`;

    phaseSteps.forEach((step, _index) => {
      const taskName = step.name.replace(/:/g, ''); // Remove colons as they break Mermaid syntax
      const pic = step.pic ? ` (${step.pic})` : '';

      // Convert timeline to Mermaid syntax
      let timelineSyntax = '';
      if (step.timeline) {
        if (typeof step.timeline === 'string') {
          // Legacy string format - use as-is
          timelineSyntax = step.timeline;
        } else {
          // Structured format - convert to Mermaid syntax
          const parts: string[] = [];

          // Add status if specified
          if (step.timeline.status) {
            parts.push(step.timeline.status);
          }

          // Determine start point
          if (step.timeline.start) {
            // Absolute start time
            parts.push(step.timeline.start);
          } else if (step.timeline.after) {
            // Explicit dependency
            parts.push(`after ${step.timeline.after.replace(/:/g, '')}`);
          } else if (previousStepName) {
            // Auto-dependency on previous step
            parts.push(`after ${previousStepName}`);
          }

          // Add duration
          if (step.timeline.duration) {
            parts.push(step.timeline.duration);
          }

          timelineSyntax = parts.join(', ');
        }
      }

      // Format: Task name :status, start, duration or end
      gantt += `    ${taskName}${pic} :${timelineSyntax}\n`;

      // Track previous step name for auto-dependency
      previousStepName = taskName;
    });
    gantt += '\n';
  });

  gantt += '```\n\n';
  return gantt;
}

/**
 * Filter steps (and sub_steps recursively) that don't apply to any of the given environments.
 * Steps without a 'when' field are kept (they apply to all environments).
 */
function filterStepsForEnvironments(
  steps: Step[],
  environmentNames: string[],
): Step[] {
  return steps
    .filter((step) => {
      if (!step.when || step.when.length === 0) return true;
      return step.when.some((env) => environmentNames.includes(env));
    })
    .map((step) => {
      if (!step.sub_steps || step.sub_steps.length === 0) return step;
      return {
        ...step,
        sub_steps: filterStepsForEnvironments(step.sub_steps, environmentNames),
      };
    });
}

function renderTableInstruction(
  instruction: string | undefined,
  envVars: Record<string, any> | undefined,
  stepVars: Record<string, any> | undefined,
  resolveVariables: boolean,
  substituteVarsEnabled: boolean,
): string {
  if (!instruction) return '';
  const display =
    resolveVariables && substituteVarsEnabled
      ? substituteVariables(instruction, envVars || {}, stepVars)
      : instruction;
  return `**Instructions:**<br>${escapeTableText(display.trim()).replace(/\n/g, '<br>')}`;
}

/**
 * Label for one entry in a MULTI-entry step-level rollback (foreach-expanded or
 * hand-authored siblings). Uses the rollback step's own `name` (already carries
 * the foreach suffix, e.g. `Undo tier (web)`), resolving any remaining `${VAR}`
 * against common + step variables; falls back to `Rollback N` when unnamed.
 * Not emitted for single-entry rollbacks, so their output is unchanged.
 */
function rollbackEntryLabel(
  rb: RollbackStep,
  index: number,
  commonVariables: Record<string, any>,
  stepVariables: Record<string, any> | undefined,
  resolveVariables: boolean,
): string {
  if (!rb.name) return `Rollback ${index + 1}`;
  return resolveVariables
    ? substituteVariables(rb.name, commonVariables, {
        ...stepVariables,
        ...rb.variables,
      })
    : rb.name;
}

/**
 * Render a single rollback step's content as a Markdown table cell (the `<br>`
 * inline style used by the multi-env tables). Shared by step-level and
 * operation-level (global) rollback rendering.
 */
function renderRollbackCellMarkdown(
  authored: RollbackStep,
  env: Environment,
  resolveVariables: boolean,
  operationDir?: string,
  stepVariables?: Record<string, any>,
  includeSubsteps = false,
): string {
  // `when:` at every level: an entry for other environments has nothing in
  // this environment's cell (a nested one is skipped by the recursion below,
  // keeping its siblings' numbers).
  const rb = rollbackEntryIn(authored, env.name);
  if (!rb) return '-';
  // The entry's own `variables:` over its owner's (a rollback entry is a step).
  const scopeVars = { ...stepVariables, ...rb.variables };
  let cellContent = '';

  const substituteVars = rb.options?.substitute_vars ?? true;
  const showCommandSeparately = rb.options?.show_command_separately ?? false;

  cellContent += renderTableInstruction(
    rb.instruction,
    env.variables,
    scopeVars,
    resolveVariables,
    substituteVars,
  );

  // Process rollback command (code content)
  if (rb.command) {
    let displayCommand = rb.command;
    if (resolveVariables && substituteVars) {
      displayCommand = substituteVariables(
        displayCommand,
        env.variables || {},
        scopeVars,
      );
    }
    // Code span with pipes escaped for the table (backticks get a longer fence)
    const commandSpan = tableCodeSpan(
      displayCommand.trim().replace(/\n/g, '<br>'),
    );

    if (showCommandSeparately && rb.instruction) {
      cellContent += `<br><br>**Command:**<br>${commandSpan}`;
    } else if (!rb.instruction) {
      cellContent += commandSpan;
    } else {
      cellContent += `<br><br>${commandSpan}`;
    }
  }

  // Process rollback script (external shell script file)
  if (rb.script) {
    const sep = cellContent ? '<br><br>' : '';
    cellContent += `${sep}**Script:** \`${rb.script}\``;
    if (operationDir) {
      try {
        const scriptPath = path.resolve(operationDir, rb.script);
        const scriptContent = escapeTableCodePipes(
          fs.readFileSync(scriptPath, 'utf-8').trimEnd(),
        ).replace(/\n/g, '<br>');
        cellContent += `<br>\`\`\`bash<br>${scriptContent}<br>\`\`\``;
      } catch {
        cellContent += ` <em>(file not found)</em>`;
      }
    }
  }

  // Add rollback expect
  if (rb.expect != null) {
    const resolvedExpect =
      resolveVariables && substituteVars
        ? substituteExpectVars(rb.expect, env.variables || {}, scopeVars)
        : rb.expect;
    const parts = renderExpectParts(resolvedExpect, 'markdown-table');
    if (parts.length > 0) {
      const sep = cellContent ? '<br>' : '';
      cellContent += `${sep}_Expected:_`;
      for (const p of parts) cellContent += `<br>- [ ] _${p}_`;
    }
  }

  const rbConditions = conditionManualTexts(rb, (t) =>
    resolveVariables && substituteVars
      ? substituteVariables(t, env.variables || {}, scopeVars)
      : t,
  );
  for (const [icon, line] of [
    ['🔀', rbConditions.condition],
    ['❓', rbConditions.ask],
  ]) {
    if (line)
      cellContent += `${cellContent ? '<br>' : ''}${icon} <em>${line}</em>`;
  }
  const rbConfirm = confirmLine(rb.confirm, (t) =>
    resolveVariables && substituteVars
      ? substituteVariables(t, env.variables || {}, scopeVars)
      : t,
  );
  if (rbConfirm) {
    cellContent += `${cellContent ? '<br>' : ''}- [ ] ☑️ ${rbConfirm}`;
  }

  // Rollback sign-off checkboxes
  if (rb.pic || rb.reviewer) {
    const sep = cellContent ? '<br><br>' : '';
    cellContent += `${sep}**Sign-off:**`;
    if (rb.pic) cellContent += `<br>- [ ] PIC (${rb.pic})`;
    if (rb.reviewer) cellContent += `<br>- [ ] Reviewer (${rb.reviewer})`;
  }

  if (rb.timeout != null) {
    const sep = cellContent ? '<br>' : '';
    cellContent += `${sep}⏱ <em>Timeout: ${rb.timeout}s</em>`;
  }
  if (rb.session) {
    const sep = cellContent ? '<br>' : '';
    cellContent += `${sep}🖥 <em>Session: ${rb.session}</em>`;
  }

  // Environment-specific evidence results
  if (rb.evidence) {
    cellContent += formatEvidenceInfo(rb.evidence);
    cellContent += formatEvidenceInfo(rb.evidence, env.name, operationDir);
  }

  // Nested rollback sub-steps render inline within the same cell (used by the
  // step-level rollback table, which is keyed by environment rather than by
  // step — the operation-level plan emits sub_steps as their own rows instead).
  if (includeSubsteps && rb.sub_steps && rb.sub_steps.length > 0) {
    rb.sub_steps.forEach((sub, i) => {
      const subContent = renderRollbackCellMarkdown(
        sub,
        env,
        resolveVariables,
        operationDir,
        scopeVars,
        true,
      );
      if (subContent && subContent !== '-') {
        const sep = cellContent ? '<br><br>' : '';
        const subName = sub.name
          ? `: ${resolveVariables && substituteVars ? substituteVariables(sub.name, env.variables || {}, { ...scopeVars, ...sub.variables }) : sub.name}`
          : '';
        cellContent += `${sep}**↳ ${i + 1}${subName}**<br>${subContent}`;
      }
    });
  }

  // What the entry says besides its work, above it.
  const { description, notes } = rollbackNotes(rb, (t) =>
    resolveVariables
      ? substituteVariables(t, env.variables || {}, scopeVars)
      : t,
  );
  const head = [
    ...(description
      ? [escapeTableText(description).replace(/\n/g, '<br>')]
      : []),
    ...notes.map((n) => `${n.icon} <em>${escapeTableText(n.text)}</em>`),
  ].join('<br>');
  // The evidence block opens with its own line break.
  const body = cellContent.replace(/^(<br>)+/, '');

  return [head, body].filter(Boolean).join('<br>') || '-';
}

/**
 * Tracks whether a multi-environment step table is currently "open" (its header
 * has been emitted and rows can be appended). Used to lazily open tables right
 * before a row is written instead of eagerly reopening after every rollback or
 * section heading — which previously left dangling empty `| Step | ... |`
 * headers in the output (notably after sub-step rollback tables).
 */
interface TableState {
  open: boolean;
}

/** Build the `| Step | env... |` table header + separator for the given envs. */
function renderStepTableHeader(environments: Environment[]): string {
  let header = '| Step |';
  for (const env of environments) {
    header += ` ${env.name} |`;
  }
  header += '\n|------|';
  for (const _ of environments) {
    header += '---------|';
  }
  header += '\n';
  return header;
}

/** Emit the step table header only if a table isn't already open (lazy open). */
function ensureStepTableOpen(
  state: TableState,
  environments: Environment[],
): string {
  if (state.open) return '';
  state.open = true;
  return renderStepTableHeader(environments);
}

/** Close an open step table with a trailing blank line; no-op if already closed. */
function closeStepTable(state: TableState): string {
  if (!state.open) return '';
  state.open = false;
  return '\n';
}

/**
 * Table row for a step `when:` leaves out of every column: its authored number
 * and name, why it is not here, and an empty cell per environment. No
 * checkbox, command, instructions or checks, and no sub-steps.
 */
function outOfScopeTableRow(
  step: Step,
  label: string,
  environments: Environment[],
  resolveVariables: boolean,
  commonVariables: Record<string, any> | undefined,
  tableState: TableState,
): string {
  const name = resolveDisplayText(
    step.name,
    resolveVariables,
    commonVariables,
    step.variables,
  );
  const note = outOfScopeNote(
    step,
    environments.map((e) => e.name),
  );
  let row = ensureStepTableOpen(tableState, environments);
  row += `| ⏭ ${label}: ${name}<br><em>${note}</em> |`;
  for (const _ of environments) row += ' — |';
  return `${row}\n`;
}

function inScopeOf(step: Step, environments: Environment[]): boolean {
  return isStepInScope(
    step,
    environments.map((e) => e.name),
  );
}

function generateStepRow(
  step: Step,
  stepNumber: number,
  environments: Environment[],
  resolveVariables: boolean = false,
  prefix: string = '',
  currentPhase?: string,
  operationDir?: string,
  commonVariables?: Record<string, any>,
  tableState: TableState = { open: true },
  linkRollbacks?: RollbackAnchors,
): string {
  if (!inScopeOf(step, environments))
    return outOfScopeTableRow(
      step,
      `${prefix}Step ${stepNumber}`,
      environments,
      resolveVariables,
      commonVariables,
      tableState,
    );
  let rows = '';

  const typeIcon =
    step.type === 'automatic'
      ? '⚙️'
      : step.type === 'manual'
        ? '👤'
        : step.type === 'conditional'
          ? '🔀'
          : '✋';

  const phaseIcon =
    step.phase === 'preflight'
      ? '🛫'
      : step.phase === 'flight'
        ? '✈️'
        : step.phase === 'postflight'
          ? '🛬'
          : '';

  // First column: Step name, phase, icon, and description
  // Add checkbox for tracking completion
  // The name cell is shared across all env columns, so only common variables +
  // step variables are resolved here — env-specific placeholders intentionally
  // stay literal in this cell (they resolve per-environment in the row cells).
  const displayName = resolveDisplayText(
    step.name,
    resolveVariables,
    commonVariables,
    step.variables,
  );
  let stepCell = `[ ] ${prefix}Step ${stepNumber}: ${displayName} ${phaseIcon}${typeIcon}`;
  // Only show phase if it differs from the current section phase
  if (step.phase && step.phase !== currentPhase) {
    stepCell += `<br><em>Phase: ${step.phase}</em>`;
  }
  if (
    step.description &&
    typeof step.description === 'string' &&
    step.description.trim().length > 0
  ) {
    stepCell += `<br>${resolveDisplayText(step.description, resolveVariables, commonVariables, step.variables)}`;
  }

  // Add dependency information
  if (step.needs && step.needs.length > 0) {
    stepCell += `<br>📋 <em>Depends on: ${step.needs.join(', ')}</em>`;
  }

  // Add ticket references
  if (step.ticket) {
    const tickets = Array.isArray(step.ticket) ? step.ticket : [step.ticket];
    stepCell += `<br>🎫 <em>Tickets: ${tickets.join(', ')}</em>`;
  }

  // Add PIC (Person In Charge)
  if (step.pic) {
    stepCell += `<br>👤 <em>PIC: ${step.pic}</em>`;
  }

  // Add Reviewer (monitoring/buddy)
  if (step.reviewer) {
    stepCell += `<br>👥 <em>Reviewer: ${step.reviewer}</em>`;
  }

  // Out-of-band gate the operator confirms (shared cell: common + step vars)
  const confirmText = confirmLine(step.confirm, (t) =>
    resolveDisplayText(t, resolveVariables, commonVariables, step.variables),
  );
  if (confirmText) stepCell += `<br>☑️ <em>${confirmText}</em>`;

  // Add timeline
  if (step.timeline) {
    stepCell += `<br>⏱️ <em>Timeline: ${formatTimelineForDisplay(step.timeline)}</em>`;
  }

  // Add timeout
  if (step.timeout != null) {
    stepCell += `<br>⏱ <em>Timeout: ${step.timeout}s</em>`;
  }

  // Add execution session
  if (step.session) {
    stepCell += `<br>🖥 <em>Session: ${step.session}</em>`;
  }

  // Add conditional expression if present
  if (step.if) {
    stepCell += `<br>🔀 <em>Condition: ${step.if}</em>`;
  }
  const { ask: stepAsk } = conditionManualTexts(step);
  if (stepAsk) stepCell += `<br>❓ <em>${stepAsk}</em>`;

  // Add evidence requirements if present (metadata only, no env-specific results here)
  stepCell += formatEvidenceInfo(step.evidence);

  rows += ensureStepTableOpen(tableState, environments);
  rows += `| ${stepCell} |`;

  // Subsequent columns: Commands for each environment
  environments.forEach((env) => {
    // Check if step should be rendered for this environment
    if (!shouldRenderStepForEnvironment(step, env.name)) {
      rows += ' — |';
      return;
    }

    // Merge variant for this environment (if exists)
    const effectiveStep = mergeStepVariant(step, env.name);

    let cellContent = '';

    // Get step-level options (defaults) from effective step
    const substituteVars = effectiveStep.options?.substitute_vars ?? true;
    const showCommandSeparately =
      effectiveStep.options?.show_command_separately ?? false;

    cellContent += renderTableInstruction(
      effectiveStep.instruction,
      env.variables,
      effectiveStep.variables,
      resolveVariables,
      substituteVars,
    );

    // Process command (code content)
    if (effectiveStep.command) {
      let displayCommand = effectiveStep.command;

      if (resolveVariables && substituteVars) {
        displayCommand = substituteVariables(
          displayCommand,
          env.variables || {},
          effectiveStep.variables,
        );
      }

      // Wrap in backticks and escape special characters
      // Code span with pipes escaped for the table (backticks get a longer fence)
      const commandSpan = tableCodeSpan(
        displayCommand.trim().replace(/\n/g, '<br>'),
      );

      if (showCommandSeparately && effectiveStep.instruction) {
        // Show command separately with label
        cellContent += `<br><br>**Command:**<br>${commandSpan}`;
      } else if (!effectiveStep.instruction) {
        // No instruction, just show command
        cellContent += commandSpan;
      } else {
        // Both present, inline mode
        cellContent += `<br><br>${commandSpan}`;
      }
    }

    // Process script (external shell script file)
    if (effectiveStep.script) {
      const sep = cellContent ? '<br><br>' : '';
      cellContent += `${sep}**Script:** \`${effectiveStep.script}\``;
      if (operationDir) {
        try {
          const scriptPath = path.resolve(operationDir, effectiveStep.script);
          const scriptContent = escapeTableCodePipes(
            fs.readFileSync(scriptPath, 'utf-8').trimEnd(),
          ).replace(/\n/g, '<br>');
          cellContent += `<br>\`\`\`bash<br>${scriptContent}<br>\`\`\``;
        } catch {
          cellContent += ` <em>(file not found)</em>`;
        }
      }
    }

    // Add expect
    if (effectiveStep.expect != null) {
      const resolvedExpect =
        resolveVariables && substituteVars
          ? substituteExpectVars(
              effectiveStep.expect,
              env.variables || {},
              effectiveStep.variables,
            )
          : effectiveStep.expect;
      const parts = renderExpectParts(resolvedExpect, 'markdown-table');
      if (parts.length > 0) {
        const sep = cellContent ? '<br>' : '';
        cellContent += `${sep}_Expected:_`;
        for (const p of parts) cellContent += `<br>- [ ] _${p}_`;
      }
    }

    // Fallback for steps with neither
    if (!cellContent) {
      if (effectiveStep.sub_steps && effectiveStep.sub_steps.length > 0) {
        cellContent = '_(see substeps below)_';
      } else {
        cellContent = `_(${effectiveStep.type} step)_`;
      }
    }

    // Add sign-off checkboxes if PIC or Reviewer is set (per environment)
    // Use effectiveStep to respect variant overrides for PIC and reviewer
    if (effectiveStep.pic || effectiveStep.reviewer) {
      cellContent += '<br><br>**Sign-off:**';
      if (effectiveStep.pic) {
        cellContent += '<br>- [ ] PIC';
      }
      if (effectiveStep.reviewer) {
        cellContent += '<br>- [ ] Reviewer';
      }
    }

    // Add environment-specific evidence results
    // Use effectiveStep to respect variant overrides for evidence
    cellContent += formatEvidenceInfo(
      effectiveStep.evidence,
      env.name,
      operationDir,
    );

    rows += ` ${cellContent} |`;
  });

  rows += '\n';

  // Add sub-steps if present with section_heading support
  if (step.sub_steps && step.sub_steps.length > 0) {
    step.sub_steps.forEach((subStep, subIndex) => {
      // Use letters for sub-steps: 1a, 1b, 1c, etc. (supports unlimited with aa, ab, etc.)
      const subStepLetter = indexToLetters(subIndex);
      const subStepPrefix = `${prefix}${stepNumber}${subStepLetter}`;

      // Handle section headings for sub-steps
      if (subStep.section_heading && inScopeOf(subStep, environments)) {
        // Close current table (the next row reopens lazily)
        rows += closeStepTable(tableState);

        // Add section heading
        rows += `#### ${subStep.name}\n\n`;
        if (subStep.description) {
          rows += `${subStep.description}\n\n`;
        }

        // Add PIC and timeline if present in section heading
        if (subStep.pic || subStep.timeline) {
          const metadata = [];
          if (subStep.pic) metadata.push(`👤 PIC: ${subStep.pic}`);
          if (subStep.timeline)
            metadata.push(
              `⏱️ Timeline: ${formatTimelineForDisplay(subStep.timeline)}`,
            );
          rows += `_${metadata.join(' • ')}_\n\n`;
        }
      }

      rows += generateSubStepRow(
        subStep,
        subStepPrefix,
        environments,
        resolveVariables,
        1,
        operationDir,
        commonVariables,
        tableState,
        linkRollbacks,
      );
    });

    // Render rollbacks for all sub-steps AFTER all sub-steps are rendered
    step.sub_steps.forEach((subStep, subIndex) => {
      if (!inScopeOf(subStep, environments)) return;
      const subRollbacks = (subStep.rollback ?? []).filter(hasRollbackContent);
      if (subRollbacks.length === 0) return;

      const subStepLetter = indexToLetters(subIndex);
      const subStepPrefix = `${prefix}${stepNumber}${subStepLetter}`;

      // Close current table (the next step row reopens lazily)
      rows += closeStepTable(tableState);

      // Aggregate mode: collapse the inline sub-step rollback to a jump-link
      // pointing at its folded entry in the bottom Rollback Plan.
      if (linkRollbacks) {
        rows += rollbackJumpLink(rollbackLinkFor(linkRollbacks, subStep));
        return;
      }

      // Add rollback heading (h4 level for sub-step rollbacks)
      const subStepRollbackName = resolveVariables
        ? substituteVariables(
            subStep.name,
            commonVariables ?? {},
            subStep.variables,
          )
        : subStep.name;
      rows += `#### 🔄 Rollback for Step ${subStepPrefix}: ${subStepRollbackName}\n\n`;

      subRollbacks.forEach((rb, rbIndex) => {
        if (subRollbacks.length > 1) {
          rows += `**${rollbackEntryLabel(rb, rbIndex, commonVariables ?? {}, subStep.variables, resolveVariables)}**\n\n`;
        }
        // Render rollback table (shared cell renderer; sub_steps inline)
        rows += '| Environment | Rollback Action |\n';
        rows += '|-------------|----------------|\n';

        environments.forEach((env) => {
          const cellContent = renderRollbackCellMarkdown(
            rb,
            env,
            resolveVariables,
            operationDir,
            subStep.variables,
            true,
          );
          rows += `| ${env.name} | ${cellContent} |\n`;
        });

        // Blank line after the rollback table; the next step row reopens the
        // step table lazily, so no dangling empty header is emitted here.
        rows += '\n';
      });
    });
  }

  return rows;
}

function generateSubStepRow(
  step: Step,
  stepId: string,
  environments: Environment[],
  resolveVariables: boolean = false,
  depth: number = 1,
  operationDir?: string,
  commonVariables?: Record<string, any>,
  tableState: TableState = { open: true },
  linkRollbacks?: RollbackAnchors,
): string {
  // Add indentation for deeper nesting levels using nbsp or spaces
  const indent = '&nbsp;&nbsp;'.repeat(depth - 1);
  if (!inScopeOf(step, environments))
    return outOfScopeTableRow(
      step,
      `${indent}Step ${stepId}`,
      environments,
      resolveVariables,
      commonVariables,
      tableState,
    );
  let rows = '';

  const typeIcon =
    step.type === 'automatic'
      ? '⚙️'
      : step.type === 'manual'
        ? '👤'
        : step.type === 'conditional'
          ? '🔀'
          : '✋';

  // Format as: Step 1a: Build Backend API ⚙️
  // Add checkbox for tracking completion
  // The name cell is shared across all env columns, so only common variables +
  // step variables are resolved here — env-specific placeholders intentionally
  // stay literal in this cell (they resolve per-environment in the row cells).
  const displaySubStepName = resolveDisplayText(
    step.name,
    resolveVariables,
    commonVariables,
    step.variables,
  );
  let stepCell = `[ ] ${indent}Step ${stepId}: ${displaySubStepName} ${typeIcon}`;
  if (
    step.description &&
    typeof step.description === 'string' &&
    step.description.trim().length > 0
  ) {
    stepCell += `<br>${resolveDisplayText(step.description, resolveVariables, commonVariables, step.variables)}`;
  }

  // Add dependency information
  if (step.needs && step.needs.length > 0) {
    stepCell += `<br>📋 <em>Depends on: ${step.needs.join(', ')}</em>`;
  }

  // Add ticket references
  if (step.ticket) {
    const tickets = Array.isArray(step.ticket) ? step.ticket : [step.ticket];
    stepCell += `<br>🎫 <em>Tickets: ${tickets.join(', ')}</em>`;
  }

  // Add PIC (Person In Charge)
  if (step.pic) {
    stepCell += `<br>👤 <em>PIC: ${step.pic}</em>`;
  }

  // Add Reviewer (monitoring/buddy)
  if (step.reviewer) {
    stepCell += `<br>👥 <em>Reviewer: ${step.reviewer}</em>`;
  }

  // Out-of-band gate the operator confirms (shared cell: common + step vars)
  const confirmText = confirmLine(step.confirm, (t) =>
    resolveDisplayText(t, resolveVariables, commonVariables, step.variables),
  );
  if (confirmText) stepCell += `<br>☑️ <em>${confirmText}</em>`;

  // Add timeline
  if (step.timeline) {
    stepCell += `<br>⏱️ <em>Timeline: ${formatTimelineForDisplay(step.timeline)}</em>`;
  }

  // Add timeout
  if (step.timeout != null) {
    stepCell += `<br>⏱ <em>Timeout: ${step.timeout}s</em>`;
  }

  // Add execution session
  if (step.session) {
    stepCell += `<br>🖥 <em>Session: ${step.session}</em>`;
  }

  // Add conditional expression if present (for sub-steps)
  if (step.if) {
    stepCell += `<br>🔀 <em>Condition: ${step.if}</em>`;
  }
  const { ask: subStepAsk } = conditionManualTexts(step);
  if (subStepAsk) stepCell += `<br>❓ <em>${subStepAsk}</em>`;

  // Add evidence requirements if present (metadata only)
  stepCell += formatEvidenceInfo(step.evidence);

  rows += ensureStepTableOpen(tableState, environments);
  rows += `| ${stepCell} |`;

  // Subsequent columns: Commands for each environment
  environments.forEach((env) => {
    // Check if step should be rendered for this environment
    if (!shouldRenderStepForEnvironment(step, env.name)) {
      rows += ' — |';
      return;
    }

    // Merge variant for this environment (if exists)
    const effectiveStep = mergeStepVariant(step, env.name);

    let cellContent = '';

    // Get sub-step options (defaults) from effective step
    const substituteVars = effectiveStep.options?.substitute_vars ?? true;
    const showCommandSeparately =
      effectiveStep.options?.show_command_separately ?? false;

    cellContent += renderTableInstruction(
      effectiveStep.instruction,
      env.variables,
      effectiveStep.variables,
      resolveVariables,
      substituteVars,
    );

    // Process command (code content)
    if (effectiveStep.command) {
      let displayCommand = effectiveStep.command;

      if (resolveVariables && substituteVars) {
        displayCommand = substituteVariables(
          displayCommand,
          env.variables || {},
          effectiveStep.variables,
        );
      }

      // Wrap in backticks and escape special characters
      // Code span with pipes escaped for the table (backticks get a longer fence)
      const commandSpan = tableCodeSpan(
        displayCommand.trim().replace(/\n/g, '<br>'),
      );

      if (showCommandSeparately && effectiveStep.instruction) {
        // Show command separately with label
        cellContent += `<br><br>**Command:**<br>${commandSpan}`;
      } else if (!effectiveStep.instruction) {
        // No instruction, just show command
        cellContent += commandSpan;
      } else {
        // Both present, inline mode
        cellContent += `<br><br>${commandSpan}`;
      }
    }

    // Process script (external shell script file)
    if (effectiveStep.script) {
      const sep = cellContent ? '<br><br>' : '';
      cellContent += `${sep}**Script:** \`${effectiveStep.script}\``;
      if (operationDir) {
        try {
          const scriptPath = path.resolve(operationDir, effectiveStep.script);
          const scriptContent = escapeTableCodePipes(
            fs.readFileSync(scriptPath, 'utf-8').trimEnd(),
          ).replace(/\n/g, '<br>');
          cellContent += `<br>\`\`\`bash<br>${scriptContent}<br>\`\`\``;
        } catch {
          cellContent += ` <em>(file not found)</em>`;
        }
      }
    }

    // Add expect
    if (effectiveStep.expect != null) {
      const resolvedExpect =
        resolveVariables && substituteVars
          ? substituteExpectVars(
              effectiveStep.expect,
              env.variables || {},
              effectiveStep.variables,
            )
          : effectiveStep.expect;
      const parts = renderExpectParts(resolvedExpect, 'markdown-table');
      if (parts.length > 0) {
        const sep = cellContent ? '<br>' : '';
        cellContent += `${sep}_Expected:_`;
        for (const p of parts) cellContent += `<br>- [ ] _${p}_`;
      }
    }

    // Fallback for sub-steps with neither
    if (!cellContent) {
      if (effectiveStep.sub_steps && effectiveStep.sub_steps.length > 0) {
        cellContent = '_(see substeps below)_';
      } else {
        cellContent = `_(${effectiveStep.type} step)_`;
      }
    }

    // Add environment-specific evidence results
    // Use effectiveStep to respect variant overrides for evidence
    cellContent += formatEvidenceInfo(
      effectiveStep.evidence,
      env.name,
      operationDir,
    );

    // Add sign-off checkboxes if PIC or Reviewer is set (per environment)
    // Use effectiveStep to respect variant overrides for PIC and reviewer
    if (effectiveStep.pic || effectiveStep.reviewer) {
      cellContent += '<br><br>**Sign-off:**';
      if (effectiveStep.pic) {
        cellContent += '<br>- [ ] PIC';
      }
      if (effectiveStep.reviewer) {
        cellContent += '<br>- [ ] Reviewer';
      }
    }

    rows += ` ${cellContent} |`;
  });

  rows += '\n';

  // Handle nested sub-steps recursively (e.g., 1a1, 1a2, 1a1a, etc.)
  if (step.sub_steps && step.sub_steps.length > 0) {
    step.sub_steps.forEach((nestedSubStep, nestedIndex) => {
      // For nested sub-steps, determine numbering based on depth
      // depth 1: 1a -> depth 2: 1a1, 1a2 -> depth 3: 1a1a, 1a1b
      let nestedStepId: string;
      if (depth % 2 === 1) {
        // Odd depth: use numbers (1a1, 1a2, 1a3)
        nestedStepId = `${stepId}${nestedIndex + 1}`;
      } else {
        // Even depth: use letters (1a1a, 1a1b, 1a1c) - supports unlimited with aa, ab, etc.
        const letter = indexToLetters(nestedIndex);
        nestedStepId = `${stepId}${letter}`;
      }

      // Handle section headings for nested sub-steps
      if (
        nestedSubStep.section_heading &&
        inScopeOf(nestedSubStep, environments)
      ) {
        // Close current table (the next row reopens lazily)
        rows += closeStepTable(tableState);

        // Add section heading with appropriate level (h5 for double-nested)
        const headingLevel = '#'.repeat(Math.min(4 + depth, 6)); // Max h6
        rows += `${headingLevel} ${nestedSubStep.name}\n\n`;
        if (nestedSubStep.description) {
          rows += `${nestedSubStep.description}\n\n`;
        }

        // Add PIC and timeline if present
        if (nestedSubStep.pic || nestedSubStep.timeline) {
          const metadata = [];
          if (nestedSubStep.pic) metadata.push(`👤 PIC: ${nestedSubStep.pic}`);
          if (nestedSubStep.timeline)
            metadata.push(
              `⏱️ Timeline: ${formatTimelineForDisplay(nestedSubStep.timeline)}`,
            );
          rows += `_${metadata.join(' • ')}_\n\n`;
        }
      }

      rows += generateSubStepRow(
        nestedSubStep,
        nestedStepId,
        environments,
        resolveVariables,
        depth + 1,
        operationDir,
        commonVariables,
        tableState,
        linkRollbacks,
      );
    });

    // Render rollbacks for all nested sub-steps AFTER all nested sub-steps are rendered
    step.sub_steps.forEach((nestedSubStep, nestedIndex) => {
      if (!inScopeOf(nestedSubStep, environments)) return;
      const nestedRollbacks = (nestedSubStep.rollback ?? []).filter(
        hasRollbackContent,
      );
      if (nestedRollbacks.length === 0) return;

      let nestedStepId: string;
      if (depth % 2 === 1) {
        nestedStepId = `${stepId}${nestedIndex + 1}`;
      } else {
        const letter = indexToLetters(nestedIndex);
        nestedStepId = `${stepId}${letter}`;
      }

      // Close current table (the next step row reopens lazily)
      rows += closeStepTable(tableState);

      // Aggregate mode: collapse the inline nested rollback to a jump-link.
      if (linkRollbacks) {
        rows += rollbackJumpLink(rollbackLinkFor(linkRollbacks, nestedSubStep));
        return;
      }

      // Determine heading level based on depth
      const headingLevel = '#'.repeat(Math.min(3 + depth, 6));
      const nestedRollbackName = resolveVariables
        ? substituteVariables(
            nestedSubStep.name,
            commonVariables ?? {},
            nestedSubStep.variables,
          )
        : nestedSubStep.name;
      rows += `${headingLevel} 🔄 Rollback for Step ${nestedStepId}: ${nestedRollbackName}\n\n`;

      nestedRollbacks.forEach((rb, rbIndex) => {
        if (nestedRollbacks.length > 1) {
          rows += `**${rollbackEntryLabel(rb, rbIndex, commonVariables ?? {}, nestedSubStep.variables, resolveVariables)}**\n\n`;
        }
        // Render rollback table (shared cell renderer; sub_steps inline)
        rows += '| Environment | Rollback Action |\n';
        rows += '|-------------|----------------|\n';

        environments.forEach((env) => {
          const cellContent = renderRollbackCellMarkdown(
            rb,
            env,
            resolveVariables,
            operationDir,
            nestedSubStep.variables,
            true,
          );
          rows += `| ${env.name} | ${cellContent} |\n`;
        });

        // Blank line after the rollback table; the next step row reopens the
        // step table lazily, so no dangling empty header is emitted here.
        rows += '\n';
      });
    });
  }

  return rows;
}

/**
 * Enhanced manual generation with metadata and environment filtering.
 * Pass runManifest to overlay run-specific evidence onto the generated manual.
 */
export function generateManualWithMetadata(
  operation: Operation,
  metadata?: GenerationMetadata,
  targetEnvironment?: string,
  resolveVariables?: boolean,
  includeGantt?: boolean,
  operationDir?: string,
  runManifest?: RunManifest,
): string {
  let markdown = '';

  // Add YAML frontmatter if metadata is provided
  if (metadata) {
    markdown += generateYamlFrontmatter(metadata);
  }

  // Run info block (before Gantt so it appears near the top)
  if (runManifest) {
    markdown += buildRunInfoBlock(runManifest);
  }

  // Add Gantt chart if requested and steps have timeline data
  if (includeGantt) {
    const ganttChart = generateGanttChart(operation);
    if (ganttChart === '') {
      console.warn(
        '⚠️  --gantt flag provided but no timeline data found in steps. Gantt chart will not be generated.',
      );
    } else {
      markdown += ganttChart;
    }
  }

  // Augment operation steps with run manifest evidence
  let workingOperation = operation;
  let orphanedKeys: string[] = [];
  if (runManifest) {
    const augmented = augmentOperationWithRunManifest(
      workingOperation,
      runManifest,
    );
    workingOperation = augmented.operation;
    orphanedKeys = augmented.orphanedKeys;
  }
  // A sub-step with no `session:` shows its nearest ancestor's.
  workingOperation = withInheritedSessions(workingOperation);

  // Filter environments if specified
  let environments = workingOperation.environments;
  if (targetEnvironment) {
    environments = workingOperation.environments.filter(
      (env) => env.name === targetEnvironment,
    );
    if (environments.length === 0) {
      throw new Error(
        `Environment '${targetEnvironment}' not found in operation. Available: ${workingOperation.environments.map((e) => e.name).join(', ')}`,
      );
    }
  }

  // Create filtered operation for generation (environments and the
  // operation-level rollback plan; steps stay, see below).
  // When targeting a single environment, also filter explicit rollback.steps
  // so when-gated entries do not appear in manuals for non-matching environments.
  const filteredRollback =
    workingOperation.rollback && targetEnvironment
      ? {
          ...workingOperation.rollback,
          steps: filterRollbackStepsForEnvironment(
            workingOperation.rollback.steps,
            targetEnvironment,
          ),
        }
      : workingOperation.rollback;
  const filteredOperation = {
    ...workingOperation,
    environments,
    // Steps stay unfiltered: a step `when:` leaves out keeps its authored
    // number as a one-line row (generateStepRow), so the manual's numbers
    // match `generate manual --env` and the run.
    rollback: filteredRollback,
  };

  markdown += generateManualContent(
    filteredOperation,
    resolveVariables,
    operationDir,
  );

  if (runManifest && orphanedKeys.length > 0) {
    markdown += buildOrphanedEvidenceSection(orphanedKeys, runManifest);
  }

  return markdown;
}

/**
 * Legacy function for backward compatibility
 * Note: Maintains old behavior of resolving variables for backward compatibility
 */
export function generateManual(operation: Operation): string {
  return generateManualContent(operation, true);
}

/**
 * Generate overview section table
 */
function generateOverviewSection(overview: Record<string, any>): string {
  let markdown = '## Overview\n\n';
  markdown += '| Item | Specification |\n';
  markdown += '| ---- | ------------- |\n';

  Object.entries(overview).forEach(([key, value]) => {
    // Format value based on type
    let formattedValue: string;

    if (Array.isArray(value)) {
      // Array values: join with line breaks
      formattedValue = value.join('<br>');
    } else if (typeof value === 'object' && value !== null) {
      // Object values: convert to JSON
      formattedValue = JSON.stringify(value);
    } else {
      // Primitive values: convert to string
      formattedValue = String(value);
    }

    // Escape pipes in value to prevent table breakage
    formattedValue = escapeTableText(formattedValue);

    markdown += `| ${key} | ${formattedValue} |\n`;
  });

  markdown += '\n';
  return markdown;
}

/**
 * Core manual content generation (without frontmatter)
 */
function generateManualContent(
  authored: Operation,
  resolveVariables: boolean = false,
  operationDir?: string,
): string {
  // A sub-step with no `session:` shows its nearest ancestor's, and has a
  // cell only in the columns every step around it has one in.
  const operation = withRollbackPerEnv(
    withInheritedWhen(withInheritedSessions(authored)),
  );
  // When aggregate_step_rollbacks is on, per-step rollbacks are centralized in
  // the bottom Rollback Plan; inline blocks collapse to jump-links and the
  // duplicate Rollback Procedures section is dropped.
  // One anchor table for the inline links AND the Rollback Plan headings, so
  // two steps whose names slug the same still get their own target.
  const rollbackLinks = rollbackAnchors(operation.steps);
  const aggregateRollbacks =
    operation.rollback?.aggregate_step_rollbacks === true
      ? rollbackLinks
      : undefined;
  let markdown = `# Manual for: ${operation.name} (v${operation.version})\n\n`;
  if (operation.description) {
    markdown += `_${operation.description}_\n\n`;
  }

  // Overview section (if present)
  if (operation.overview && Object.keys(operation.overview).length > 0) {
    markdown += generateOverviewSection(operation.overview);
  }

  // Operation Dependencies
  if (operation.needs && operation.needs.length > 0) {
    markdown += '## Dependencies\n\n';
    markdown +=
      'This operation depends on the following operations being completed first:\n\n';
    operation.needs.forEach((dep) => {
      markdown += `- **${dep}**\n`;
    });
    markdown += '\n';
  }

  // Marketplace Operation Usage
  if (operation.template) {
    markdown += '## Based On\n\n';
    markdown += `This operation extends: **${operation.template}**\n`;
    if (operation.with && Object.keys(operation.with).length > 0) {
      markdown += '\nWith parameters:\n';
      Object.entries(operation.with).forEach(([key, value]) => {
        markdown += `- ${key}: ${JSON.stringify(value)}\n`;
      });
    }
    markdown += '\n';
  }

  // Environments Overview Table
  if (operation.environments && operation.environments.length > 0) {
    markdown += '## Environments Overview\n\n';
    markdown +=
      '| Environment | Description | Variables | Targets | Approval Required |\n';
    markdown +=
      '| ----------- | ----------- | --------- | ------- | ----------------- |\n';
    operation.environments.forEach((env) => {
      // Format variables with line breaks for better readability
      const vars = env.variables
        ? Object.keys(env.variables)
            .map((key) => `${key}: ${JSON.stringify(env.variables[key])}`)
            .join('<br>')
        : '';

      // Format targets with line breaks
      const targets = env.targets ? env.targets.join('<br>') : '';

      const approval = env.approval_required === true ? 'Yes' : 'No';
      markdown += `| ${env.name} | ${env.description || ''} | ${vars} | ${targets} | ${approval} |\n`;
    });
    markdown += '\n';
  }

  // Group steps by phase and generate sections
  // steps-scope: numbers top-level steps; each row renders its own sub_steps
  if (operation.steps && operation.steps.length > 0) {
    // Group steps by phase (block-aware: `uses:` blocks stay contiguous, so a
    // reused block's preflight checks render next to the block, not hoisted to
    // the global Pre-Flight section)
    // Authored numbers (`Step N` = the N-th authored step), the same number
    // `generate manual --env`, Confluence, ADF and the run use. A step `when:`
    // leaves out of every column keeps its number as a one-line row.
    // steps-scope: top-level numbers; each row renders its own sub_steps
    const stepNumbers = new Map(
      operation.steps.map((step, i) => [step, i + 1]),
    );
    const phases = groupByPhase(operation.steps, (step) => step);

    Object.entries(phases).forEach(([phaseName, phaseSteps]) => {
      if (phaseSteps.length === 0) return;

      // Phase section headers with flight metaphor
      const phaseHeaders = {
        preflight: '## 🛫 Pre-Flight Phase',
        flight: '## ✈️ Flight Phase (Main Operations)',
        postflight: '## 🛬 Post-Flight Phase',
      };

      markdown += `${phaseHeaders[phaseName as keyof typeof phaseHeaders]}\n\n`;

      // Tables open lazily: the header is emitted right before the first row
      // that needs it (see ensureStepTableOpen) instead of eagerly, so section
      // headings and rollbacks never leave a dangling empty `| Step | ... |`.
      const tableState: TableState = { open: false };

      // Build table rows for this phase with continuous numbering
      // Handle section headings by closing tables (next row reopens lazily)
      phaseSteps.forEach((step, _index) => {
        const stepNumber = stepNumbers.get(step) ?? 0;
        const inScope = inScopeOf(step, operation.environments);
        if (step.section_heading && inScope) {
          // Close current table if one is open
          markdown += closeStepTable(tableState);

          // Add section heading
          const sectionHeadingName = resolveDisplayText(
            step.name,
            resolveVariables,
            operation.common_variables,
            step.variables,
          );
          markdown += `### ${sectionHeadingName}\n\n`;
          if (step.description) {
            markdown += `${resolveDisplayText(step.description, resolveVariables, operation.common_variables, step.variables)}\n\n`;
          }

          // Add PIC and timeline if present in section heading
          if (step.pic || step.timeline) {
            const metadata = [];
            if (step.pic) metadata.push(`👤 PIC: ${step.pic}`);
            if (step.timeline)
              metadata.push(
                `⏱️ Timeline: ${formatTimelineForDisplay(step.timeline)}`,
              );
            markdown += `_${metadata.join(' • ')}_\n\n`;
          }
        }

        markdown += generateStepRow(
          step,
          stepNumber,
          operation.environments,
          resolveVariables,
          '',
          phaseName,
          operationDir,
          operation.common_variables ?? {},
          tableState,
          aggregateRollbacks,
        );

        // Inline rollback rendering - render immediately after step if present.
        // A step may have MULTIPLE rollback entries (e.g. foreach-expanded, or
        // hand-authored siblings); render every one, not just [0].
        const inlineRollbacks = inScope
          ? (step.rollback ?? []).filter(hasRollbackContent)
          : [];
        if (inlineRollbacks.length > 0 && aggregateRollbacks) {
          // Aggregate mode: collapse the inline block to a jump-link pointing
          // at this step's folded entry in the bottom Rollback Plan.
          markdown += closeStepTable(tableState);
          markdown += rollbackJumpLink(
            rollbackLinkFor(aggregateRollbacks, step),
          );
        } else if (inlineRollbacks.length > 0) {
          // Close current table (next step row reopens lazily)
          markdown += closeStepTable(tableState);

          // Add rollback heading
          const rollbackHeadingName = resolveVariables
            ? substituteVariables(
                step.name,
                operation.common_variables ?? {},
                step.variables,
              )
            : step.name;
          markdown += `### 🔄 Rollback for Step ${stepNumber}: ${rollbackHeadingName}\n\n`;

          inlineRollbacks.forEach((rb, rbIndex) => {
            // Only multi-entry rollbacks get a per-entry label; single-entry
            // output is unchanged (one table, no label).
            if (inlineRollbacks.length > 1) {
              markdown += `**${rollbackEntryLabel(rb, rbIndex, operation.common_variables ?? {}, step.variables, resolveVariables)}**\n\n`;
            }

            // Render rollback table (shared cell renderer; sub_steps inline)
            markdown += '| Environment | Rollback Action |\n';
            markdown += '|-------------|----------------|\n';

            operation.environments.forEach((env) => {
              const cellContent = renderRollbackCellMarkdown(
                rb,
                env,
                resolveVariables,
                operationDir,
                step.variables,
                true,
              );
              markdown += `| ${env.name} | ${cellContent} |\n`;
            });

            // Blank line after the rollback table; the next step row reopens the
            // step table lazily, so no dangling empty header is emitted here.
            markdown += '\n';
          });
        }
      });

      markdown += closeStepTable(tableState);
    });
  }

  // Add rollback section if any steps have rollback defined. Skipped in
  // aggregate mode: the per-step content is centralized in the Rollback Plan
  // below (jump-link targets), so this duplicate section is dropped.
  // Rollback sections cover only the steps this manual's environments run.
  const scopedSteps = filterStepsForEnvironments(
    operation.steps,
    operation.environments.map((e) => e.name),
  );
  // An entry with nothing to do is not a procedure: no heading for it.
  // Sub-steps too: the section must hold the whole recovery.
  const stepsWithRollback = flattenStepTree(scopedSteps).steps.filter((step) =>
    (step.rollback ?? []).some(hasRollbackContent),
  );
  if (!aggregateRollbacks && stepsWithRollback.length > 0) {
    markdown += '## 🔄 Rollback Procedures\n\n';
    markdown +=
      'If deployment fails, execute the following rollback steps:\n\n';

    stepsWithRollback.forEach((step, _index) => {
      const sectionRollbacks = (step.rollback ?? []).filter(hasRollbackContent);
      if (sectionRollbacks.length === 0) return;

      const rollbackSectionName = resolveVariables
        ? substituteVariables(
            step.name,
            operation.common_variables ?? {},
            step.variables,
          )
        : step.name;
      markdown += `### Rollback for: ${rollbackSectionName}\n\n`;

      sectionRollbacks.forEach((rb, rbIndex) => {
        if (sectionRollbacks.length > 1) {
          markdown += `**${rollbackEntryLabel(rb, rbIndex, operation.common_variables ?? {}, step.variables, resolveVariables)}**\n\n`;
        }
        markdown += '| Environment | Rollback Action |\n';
        markdown += '|-------------|----------------|\n';

        operation.environments.forEach((env) => {
          const cellContent = renderRollbackCellMarkdown(
            rb,
            env,
            resolveVariables,
            operationDir,
            step.variables,
            true,
          );
          markdown += `| ${env.name} | ${cellContent} |\n`;
        });

        markdown += '\n';
      });
    });
  }

  // Operation-level (global) rollback plan. When aggregate_step_rollbacks is on,
  // the per-step rollbacks are grouped in (reverse step order) after the explicit
  // plan steps, so the section shows the whole recovery at once.
  const globalRollbackSteps = buildEffectiveRollback(
    operation.rollback,
    scopedSteps,
    rollbackLinks,
  );
  if (operation.rollback && globalRollbackSteps.length > 0) {
    markdown += '## 🔄 Rollback Plan\n\n';
    markdown +=
      'If the operation fails, execute the following rollback steps:\n\n';
    markdown += `**Automatic:** ${operation.rollback.automatic ? 'Yes' : 'No'}\n\n`;
    if (
      operation.rollback.conditions &&
      operation.rollback.conditions.length > 0
    ) {
      markdown += `**Conditions:** ${operation.rollback.conditions.join(', ')}\n\n`;
    }

    // Explicit operation-level plan steps stay a table. Folded per-step
    // rollbacks (aggregate_step_rollbacks) are split out below as heading-slug
    // jump targets — a hand-authored <a id> would be rewritten by sanitizers
    // (GitHub prefixes it `user-content-`) and never resolve the inline link.
    const explicitSteps = globalRollbackSteps.filter((rb) => !rb.sourceAnchor);
    const foldedSteps = globalRollbackSteps.filter((rb) => rb.sourceAnchor);

    if (explicitSteps.length > 0) {
      markdown += '| Step |';
      operation.environments.forEach((env) => {
        markdown += ` ${env.name} |`;
      });
      markdown += '\n|------|';
      operation.environments.forEach(() => {
        markdown += '---------|';
      });
      markdown += '\n';

      // Emit a table row for a rollback step (and recurse into its sub_steps as
      // Rollback Step N.M rows) so nested rollback structure isn't dropped.
      const emitRollbackRow = (
        rb: EffectiveRollbackStep,
        label: string,
      ): void => {
        const namedLabel = rb.name
          ? `${label}: ${resolveDisplayText(rb.name, resolveVariables, operation.common_variables, rb.variables)}`
          : label;
        markdown += `| ${namedLabel} |`;
        operation.environments.forEach((env) => {
          const cellContent = renderRollbackCellMarkdown(
            rb,
            env,
            resolveVariables,
            operationDir,
            {},
          );
          markdown += ` ${cellContent} |`;
        });
        markdown += '\n';
        rb.sub_steps?.forEach((sub, subIndex) => {
          emitRollbackRow(sub, `${label}.${subIndex + 1}`);
        });
      };

      explicitSteps.forEach((rb, index) => {
        emitRollbackRow(rb, `Rollback Step ${index + 1}`);
      });
      markdown += '\n';
    }

    // Folded per-step rollbacks: each source step gets a renderer-safe HEADING
    // (its slug == sourceAnchor == the inline jump-link target) followed by an
    // env table. Siblings of one step share the heading (dedup by anchor).
    const emittedFoldedHeadings = new Set<string>();
    foldedSteps.forEach((rb) => {
      const anchor = rb.sourceAnchor as string;
      if (!emittedFoldedHeadings.has(anchor)) {
        emittedFoldedHeadings.add(anchor);
        markdown += `### ${rb.sourceHeading ?? rb.name}\n\n`;
      } else if (rb.name) {
        // Another rollback entry for the same step: label its own action so it
        // is distinguishable beneath the shared heading.
        markdown += `**${rb.name}**\n\n`;
      }
      markdown += '| Environment | Rollback Action |\n';
      markdown += '|-------------|----------------|\n';
      operation.environments.forEach((env) => {
        const cellContent = renderRollbackCellMarkdown(
          rb,
          env,
          resolveVariables,
          operationDir,
          {},
          true,
        );
        markdown += `| ${env.name} | ${cellContent} |\n`;
      });
      markdown += '\n';
    });
  }

  return markdown;
}

/**
 * Generate a single-environment heading-based Markdown manual (issue #15).
 * Unlike the table format (multi-env columns), this produces one clean Markdown
 * file per environment — optimised for reading *during* an operation.
 */
export function generateSingleEnvManual(
  operation: Operation,
  targetEnv: string,
  resolveVariables = false,
  operationDir?: string,
  runManifest?: RunManifest,
): string {
  // Augment steps with run manifest evidence before rendering
  let workingOperation = operation;
  let orphanedKeys: string[] = [];
  if (runManifest) {
    const augmented = augmentOperationWithRunManifest(
      workingOperation,
      runManifest,
    );
    workingOperation = augmented.operation;
    orphanedKeys = augmented.orphanedKeys;
  }
  // A sub-step with no `session:` shows its nearest ancestor's.
  workingOperation = withInheritedSessions(workingOperation);

  const env = workingOperation.environments.find((e) => e.name === targetEnv);
  const envVars = env?.variables ?? {};

  // Aggregate mode: inline step rollbacks collapse to jump-links pointing at
  // their folded entries in the bottom Rollback Plan.
  // Steps whose rollbacks fold into this environment's Rollback Plan: their
  // `when:` and their entries' `when:` include it. The inline links and the
  // Plan headings share ONE anchor table built from them.
  const stepsForRollback = scopeStepRollbacksToEnv(
    filterStepsForEnvironments(workingOperation.steps ?? [], [targetEnv]),
    targetEnv,
  );
  const rollbackLinks = rollbackAnchors(stepsForRollback);
  const aggregateRollbacks =
    workingOperation.rollback?.aggregate_step_rollbacks === true
      ? rollbackLinks
      : undefined;

  function resolveCmd(
    cmd: string,
    stepVariables?: Record<string, any>,
  ): string {
    if (!resolveVariables) return cmd;
    return substituteVariables(cmd, envVars, stepVariables);
  }

  function renderStep(step: Step, prefix: string, headingLevel: number): void {
    // Apply env-specific variant overrides before rendering
    const effectiveStep = mergeStepVariant(step, targetEnv);

    // Resolve ${VAR} placeholders (e.g. in foreach-expanded step names) against
    // env variables + this step's own variables when --resolve-vars is set.
    // Name/description resolve regardless of substitute_vars (parity with the
    // multi-env table's name cell).
    const resolveText = (s: string): string =>
      resolveCmd(s, effectiveStep.variables);

    // Content fields (instruction/command/expect) additionally honor the step's
    // options.substitute_vars flag, matching the multi-env/ADF/Confluence paths.
    const substituteVars = effectiveStep.options?.substitute_vars ?? true;
    const resolveContent = (s: string): string =>
      substituteVars ? resolveCmd(s, effectiveStep.variables) : s;

    const hashes = '#'.repeat(headingLevel);
    lines.push(`${hashes} ${prefix}: ${resolveText(effectiveStep.name)}`);
    lines.push('');

    if (effectiveStep.description) {
      const desc = resolveText(effectiveStep.description.trim());
      // Multi-line descriptions are prose, so preserve authored line breaks
      // (single-line stays italicised). preserveLineBreaks is a no-op on text
      // without internal newlines.
      lines.push(desc.includes('\n') ? preserveLineBreaks(desc) : `_${desc}_`);
      lines.push('');
    }

    if (effectiveStep.pic) lines.push(`> PIC: ${effectiveStep.pic}`);
    if (effectiveStep.reviewer)
      lines.push(`> Reviewer: ${effectiveStep.reviewer}`);
    if (effectiveStep.pic || effectiveStep.reviewer) lines.push('');

    if (effectiveStep.needs && effectiveStep.needs.length > 0) {
      lines.push(`> Depends on: ${effectiveStep.needs.join(', ')}`);
      lines.push('');
    }

    if (effectiveStep.timeline) {
      lines.push(
        `> Timeline: ${formatTimelineForDisplay(effectiveStep.timeline)}`,
      );
      lines.push('');
    }

    if (effectiveStep.timeout != null) {
      lines.push(`> Timeout: ${effectiveStep.timeout}s`);
      lines.push('');
    }

    if (effectiveStep.session) {
      lines.push(`> Session: ${effectiveStep.session}`);
      lines.push('');
    }

    if (effectiveStep.if) {
      lines.push(`> Condition: ${effectiveStep.if}`);
      lines.push('');
    }
    const { ask: singleEnvAsk } = conditionManualTexts(
      effectiveStep,
      resolveText,
    );
    if (singleEnvAsk) {
      lines.push(`> ❓ ${singleEnvAsk}`);
      lines.push('');
    }

    if (effectiveStep.instruction) {
      lines.push('**Instructions**');
      lines.push('');
      lines.push(preserveLineBreaks(resolveContent(effectiveStep.instruction)));
      lines.push('');
    }

    if (effectiveStep.command) {
      const resolvedCmd = resolveContent(effectiveStep.command);
      lines.push('**Command**');
      lines.push('');
      if (/^\s*```/.test(resolvedCmd)) {
        lines.push(resolvedCmd.trimEnd());
      } else {
        lines.push('```bash');
        lines.push(resolvedCmd.trimEnd());
        lines.push('```');
      }
      lines.push('');
    }

    if (effectiveStep.script) {
      lines.push(`**Script:** \`${effectiveStep.script}\``);
      lines.push('');
      if (operationDir) {
        try {
          const scriptPath = path.resolve(operationDir, effectiveStep.script);
          const scriptContent = fs.readFileSync(scriptPath, 'utf-8').trimEnd();
          lines.push('```bash');
          lines.push(scriptContent);
          lines.push('```');
        } catch {
          lines.push(`_Script file not found: ${effectiveStep.script}_`);
        }
      }
      lines.push('');
    }

    if (effectiveStep.expect != null) {
      const resolvedExpect =
        resolveVariables && substituteVars
          ? substituteExpectVars(
              effectiveStep.expect,
              envVars,
              effectiveStep.variables,
            )
          : effectiveStep.expect;
      const parts = renderExpectParts(resolvedExpect, 'markdown');
      if (parts.length > 0) {
        lines.push('**Expected:**');
        for (const p of parts) lines.push(`- [ ] ${p}`);
        lines.push('');
      }
    }

    const confirmText = confirmLine(effectiveStep.confirm, resolveText);
    if (confirmText) {
      lines.push(`- [ ] ☑️ ${confirmText}`);
      lines.push('');
    }

    if (effectiveStep.evidence) {
      const evStatus = effectiveStep.evidence.required
        ? 'Required'
        : 'Optional';
      const evTypes = effectiveStep.evidence.types ?? [];
      const evTypesText = evTypes.length > 0 ? `: ${evTypes.join(', ')}` : '';
      lines.push(`> Evidence ${evStatus}${evTypesText}`);
      lines.push('');

      // Render captured evidence results for this environment, or a
      // command_output capture prompt when none have been recorded yet
      // (parity with the multi-env table and Confluence renderers).
      const envResults = effectiveStep.evidence.results?.[targetEnv];
      if (envResults && envResults.length > 0) {
        lines.push('**Evidence Captured**');
        lines.push('');
        for (const item of envResults as RunEvidenceItem[]) {
          lines.push(renderEvidenceItemMarkdown(item, operationDir).trimEnd());
          lines.push('');
        }
      } else if (evTypes.includes('command_output')) {
        lines.push('```bash');
        lines.push('# Paste command output here');
        lines.push('```');
        lines.push('');
      }
    }

    // Recursively render sub_steps as deeper headings (Step N.1, N.1.1, etc.).
    // A sub-step `when:` leaves out keeps its number as a one-line entry.
    step.sub_steps?.forEach((sub, originalIdx) => {
      const subPrefix = `${prefix}.${originalIdx + 1}`;
      const subLevel = Math.min(headingLevel + 1, 6);
      if (isStepInScope(sub, [targetEnv])) renderStep(sub, subPrefix, subLevel);
      else renderOutOfScope(sub, subPrefix, subLevel);
    });

    // Render step-level rollback AFTER sub_steps (mirrors multi-env inline
    // rollback position). Reuses the same recursive renderer as the
    // operation-level plan, so a step-level rollback's own sub_steps render too.
    // Renders EVERY entry (foreach-expanded or hand-authored siblings); the
    // renderer puts each rollback step's own name in its heading.
    // Only the entries whose `when:` includes this environment (nested ones
    // are skipped by renderRollbackStepSingleEnv), as the run walks them.
    const inlineRollbacks = (effectiveStep.rollback ?? []).filter(
      (rb) => hasRollbackContent(rb) && rollbackAppliesToEnv(rb, targetEnv),
    );
    if (aggregateRollbacks && inlineRollbacks.length > 0) {
      // Collapse the inline block to a jump-link into the bottom Rollback Plan.
      lines.push(
        rollbackJumpLink(rollbackLinkFor(aggregateRollbacks, step)).trimEnd(),
      );
      lines.push('');
    } else {
      inlineRollbacks.forEach((rb) => {
        renderRollbackStepSingleEnv(
          rb,
          '🔄 Rollback',
          Math.min(headingLevel + 1, 6),
          effectiveStep.variables ?? {},
        );
      });
    }
  }

  // A step `when:` leaves out for this environment: its number, name and the
  // environments it runs in. Never its command, instructions, checks or
  // evidence, and no sub-steps (they belong to the same left-out step).
  function renderOutOfScope(
    step: Step,
    prefix: string,
    headingLevel: number,
  ): void {
    const name = resolveCmd(step.name, step.variables);
    lines.push(
      `${'#'.repeat(headingLevel)} ${prefix}: ${name} (not in ${targetEnv})`,
    );
    lines.push('');
    lines.push(`> ⏭ ${outOfScopeNote(step, [targetEnv])}. Nothing to do here.`);
    lines.push('');
  }

  // Render one rollback step (and its nested sub_steps) recursively. Shared by
  // step-level rollback (Step.rollback) AND the operation-level rollback plan —
  // one renderer, so sub_steps never get dropped by a forgotten copy. Rollback
  // steps are structurally like normal steps: optional name in the heading plus
  // nested sub_steps numbered <label>.N, <label>.N.M, …
  function renderRollbackStepSingleEnv(
    authored: RollbackStep,
    label: string,
    headingLevel: number,
    stepVariables: Record<string, any> = {},
    headingOverride?: string,
  ): void {
    const rb = mergeStepVariant(authored, targetEnv);
    // The entry's own `variables:` over its owner's (a rollback entry is a step).
    const scopeVars = { ...stepVariables, ...rb.variables };
    const substituteVars = rb.options?.substitute_vars ?? true;
    const resolve = resolveVariables && substituteVars;
    const hashes = '#'.repeat(Math.min(headingLevel, 6));
    // `headingOverride` renders a folded aggregate entry under its renderer-safe
    // heading (slug == the inline jump-link's anchor); sub_steps keep numbering
    // off `label`. Otherwise the heading is the usual `<label>: <name>`.
    const heading =
      headingOverride ??
      (rb.name
        ? `${label}: ${resolve ? resolveCmd(rb.name, scopeVars) : rb.name}`
        : label);
    lines.push(`${hashes} ${heading}`);
    lines.push('');

    const { description, notes } = rollbackNotes(rb, (t) =>
      resolveCmd(t, scopeVars),
    );
    if (description) {
      lines.push(
        description.includes('\n')
          ? preserveLineBreaks(description)
          : `_${description}_`,
      );
      lines.push('');
    }
    for (const note of notes) {
      lines.push(`> ${note.icon} ${note.text}`);
      lines.push('');
    }

    if (rb.instruction) {
      lines.push('**Instructions**');
      lines.push('');
      lines.push(
        resolve ? resolveCmd(rb.instruction, scopeVars) : rb.instruction,
      );
      lines.push('');
    }

    if (rb.command) {
      lines.push('**Command**');
      lines.push('```bash');
      const cmd = rb.command.trimEnd();
      lines.push(resolve ? resolveCmd(cmd, scopeVars) : cmd);
      lines.push('```');
      lines.push('');
    }

    if (rb.script) {
      lines.push(`**Script:** \`${rb.script}\``);
      lines.push('');
      if (operationDir) {
        try {
          const scriptPath = path.resolve(operationDir, rb.script);
          const scriptContent = fs.readFileSync(scriptPath, 'utf-8').trimEnd();
          lines.push('```bash');
          lines.push(scriptContent);
          lines.push('```');
        } catch {
          lines.push(`_Script file not found: ${rb.script}_`);
        }
        lines.push('');
      }
    }

    if (rb.expect != null) {
      const resolvedExpect = resolve
        ? substituteExpectVars(rb.expect, envVars, scopeVars)
        : rb.expect;
      const parts = renderExpectParts(resolvedExpect, 'markdown');
      if (parts.length > 0) {
        lines.push('**Expected:**');
        for (const p of parts) lines.push(`- [ ] ${p}`);
        lines.push('');
      }
    }

    const rbConditions = conditionManualTexts(rb, (t) =>
      resolve ? substituteVariables(t, envVars, scopeVars) : t,
    );
    if (rbConditions.condition) {
      lines.push(`> ${rbConditions.condition}`);
      lines.push('');
    }
    if (rbConditions.ask) {
      lines.push(`> ❓ ${rbConditions.ask}`);
      lines.push('');
    }
    const rbConfirm = confirmLine(rb.confirm, (t) =>
      resolve ? substituteVariables(t, envVars, scopeVars) : t,
    );
    if (rbConfirm) {
      lines.push(`- [ ] ☑️ ${rbConfirm}`);
      lines.push('');
    }

    if (rb.pic || rb.reviewer) {
      lines.push('**Sign-off:**');
      if (rb.pic) lines.push(`- [ ] PIC (${rb.pic})`);
      if (rb.reviewer) lines.push(`- [ ] Reviewer (${rb.reviewer})`);
      lines.push('');
    }

    if (rb.timeout != null) {
      lines.push(`> Timeout: ${rb.timeout}s`);
      lines.push('');
    }
    if (rb.session) {
      lines.push(`> Session: ${rb.session}`);
      lines.push('');
    }

    // Environment-specific evidence results (parity with renderStep and the
    // multi-env/ADF/Confluence rollback renderers, which already embed
    // rb.evidence).
    if (rb.evidence) {
      const evStatus = rb.evidence.required ? 'Required' : 'Optional';
      const evTypes = rb.evidence.types ?? [];
      const evTypesText = evTypes.length > 0 ? `: ${evTypes.join(', ')}` : '';
      lines.push(`> Evidence ${evStatus}${evTypesText}`);
      lines.push('');

      const envResults = rb.evidence.results?.[targetEnv];
      if (envResults && envResults.length > 0) {
        lines.push('**Evidence Captured**');
        lines.push('');
        for (const item of envResults as RunEvidenceItem[]) {
          lines.push(renderEvidenceItemMarkdown(item, operationDir).trimEnd());
          lines.push('');
        }
      } else if (evTypes.includes('command_output')) {
        lines.push('```bash');
        lines.push('# Paste command output here');
        lines.push('```');
        lines.push('');
      }
    }

    // A sub-step for other environments is left out; the others keep their
    // authored numbers (as sub-steps of a step do).
    rb.sub_steps?.forEach((sub, subIndex) => {
      if (!rollbackAppliesToEnv(sub, targetEnv)) return;
      renderRollbackStepSingleEnv(
        sub,
        `${label}.${subIndex + 1}`,
        Math.min(headingLevel + 1, 6),
        scopeVars,
      );
    });
  }

  const lines: string[] = [];
  lines.push(`# ${workingOperation.name} — ${titleCase(targetEnv)}`);
  lines.push('');

  if (runManifest) {
    lines.push(buildRunInfoBlock(runManifest).trimEnd());
    lines.push('');
  }

  // steps-scope: numbers top-level steps; renderStep renders each one's sub_steps
  const allSteps = workingOperation.steps ?? [];
  // Authored numbers: "Step 6" is the same step in every manual and in the run.
  // A step `when:` leaves out for this environment keeps its number as a
  // one-line entry, so the gap explains itself.
  allSteps.forEach((step, originalIndex) => {
    const label = `Step ${originalIndex + 1}`;
    if (isStepInScope(step, [targetEnv])) renderStep(step, label, 2);
    else renderOutOfScope(step, label, 2);
    if (originalIndex < allSteps.length - 1) {
      lines.push('---');
      lines.push('');
    }
  });

  // Operation-level (global) rollback plan, resolved for this environment.
  // aggregate_step_rollbacks groups the per-step rollbacks (reverse order) in.
  // Filter allSteps by targetEnv so when-gated steps do not contribute their
  // rollbacks to an environment they don't apply to (mirrors visibleSteps above).
  // Also filter explicit rollback.steps by targetEnv so when-gated entries in
  // the top-level plan do not leak into manuals for non-matching environments.
  const globalRollback = workingOperation.rollback;
  const filteredGlobalRollback = globalRollback
    ? {
        ...globalRollback,
        steps: filterRollbackStepsForEnvironment(
          globalRollback.steps,
          targetEnv,
        ),
      }
    : undefined;
  const globalRollbackSteps = buildEffectiveRollback(
    filteredGlobalRollback,
    stepsForRollback,
    rollbackLinks,
  );
  if (globalRollback && globalRollbackSteps.length > 0) {
    lines.push('---');
    lines.push('');
    lines.push('## 🔄 Rollback Plan');
    lines.push('');
    lines.push('If the operation fails, execute the following rollback steps:');
    lines.push('');
    lines.push(`**Automatic:** ${globalRollback.automatic ? 'Yes' : 'No'}`);
    lines.push('');
    if (globalRollback.conditions && globalRollback.conditions.length > 0) {
      lines.push(`**Conditions:** ${globalRollback.conditions.join(', ')}`);
      lines.push('');
    }

    // Folded aggregate entries (sourceAnchor) render under a renderer-safe
    // heading whose slug is the inline jump-link target; explicit plan steps
    // keep their `Rollback Step N` heading. Siblings of one source step share
    // the heading (emitted once per anchor).
    const emittedFoldedHeadings = new Set<string>();
    globalRollbackSteps.forEach((rb, index) => {
      if (rb.sourceAnchor && !emittedFoldedHeadings.has(rb.sourceAnchor)) {
        emittedFoldedHeadings.add(rb.sourceAnchor);
        renderRollbackStepSingleEnv(
          rb,
          `Rollback Step ${index + 1}`,
          3,
          {},
          rb.sourceHeading,
        );
      } else {
        renderRollbackStepSingleEnv(rb, `Rollback Step ${index + 1}`, 3, {});
      }
    });
  }

  let result = lines.join('\n');
  if (runManifest && orphanedKeys.length > 0) {
    result += buildOrphanedEvidenceSection(orphanedKeys, runManifest);
  }
  return result;
}

function titleCase(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
