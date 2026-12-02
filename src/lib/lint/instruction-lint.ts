import type {
  OperationRule,
  OperationRuleContext,
  RuleHit,
  StepInfo,
} from './rule-types';

/**
 * A phrase that hands the operator a decision with no condition and no
 * concrete action. `withAction`: only when the same line also names an
 * action (`retry as needed`), since the phrase alone is often plain prose.
 */
export interface VaguePhrase {
  pattern: RegExp;
  withAction?: boolean;
}

/** Built-in phrases (data). Teams add literal phrases with `lint.vague_phrases`. */
export const VAGUE_DECISION_PHRASES: readonly VaguePhrase[] = [
  { pattern: /\bconsider\s+(?:pausing|stopping|aborting)\b/i },
  // "surface them" with no destination; "surface them to/in/via X" names one.
  { pattern: /\bsurface\s+them\b(?!\s+(?:to|in|on|via|with)\s+\S)/i },
  { pattern: /\bas\s+needed\b/i, withAction: true },
  { pattern: /\bas\s+appropriate\b/i, withAction: true },
  { pattern: /\bif\s+necessary\b/i, withAction: true },
];

/** Verbs that make "as needed" / "if necessary" an instruction to act. */
const ACTION_VERB =
  /\b(?:re-?run|retry|restart|repeat|run|pause|stop|abort|roll\s*back|rollback|redeploy|reboot|escalate|scale|adjust|increase|decrease|update|apply|fix|investigate|wait|check|notify|page)\b/i;

const escapeRegex = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A team phrase: case-insensitive, whitespace-tolerant, word-bounded. */
function teamPhrase(phrase: string): VaguePhrase {
  const body = phrase.trim().split(/\s+/).map(escapeRegex).join('\\s+');
  return { pattern: new RegExp(`(?<![\\w])${body}(?![\\w])`, 'i') };
}

/**
 * A prose field's lines (1-based line numbers): lines inside a
 * ``` or ~~~ fence are literal paste content, and `inline code` is too.
 */
export function proseLines(text: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  let fence: string | undefined;
  text.split('\n').forEach((raw, k) => {
    const open = /^\s*(`{3,}|~{3,})/.exec(raw);
    if (open) {
      const marker = open[1][0];
      if (fence === undefined) fence = marker;
      else if (fence === marker) fence = undefined;
      return;
    }
    if (fence !== undefined) return;
    out.push({ line: k + 1, text: raw.replace(/`[^`]*`/g, ' ') });
  });
  return out;
}

function vagueHits(info: StepInfo, phrases: readonly VaguePhrase[]): RuleHit[] {
  const text = info.step.instruction;
  if (typeof text !== 'string' || text.trim() === '') return [];
  const multiline = text.includes('\n');
  const hits: RuleHit[] = [];
  for (const { line, text: prose } of proseLines(text)) {
    const where = multiline
      ? `step "${info.stepName}" (line ${line})`
      : `step "${info.stepName}"`;
    const matches = phrases
      .filter((p) => !p.withAction || ACTION_VERB.test(prose))
      .map((p) => p.pattern.exec(prose))
      .filter((m): m is RegExpExecArray => m !== null)
      .sort((a, b) => a.index - b.index);
    for (const match of matches) {
      hits.push({
        message: `${where}: "${match[0]}" leaves the decision to the operator; state the condition and the action (e.g. "STOP if <threshold>")`,
        step: info.step,
        field: 'instruction',
        commandLine: line,
      });
    }
  }
  return hits;
}

/** The prose fields `style/terminology` reads, in the order it reports them. */
const TERMINOLOGY_FIELDS = ['name', 'instruction', 'description'] as const;

/**
 * A step's own text for `field`. A variant's `step.name` is the display name
 * the engine gives it (`X [variants.env]`); its own `name`, if it sets one,
 * is on the base step's `variants.<env>` entry.
 */
function proseField(info: StepInfo, field: string): unknown {
  if (field === 'name' && info.onlyEnv !== undefined) {
    const variants = (
      info.base?.step as { variants?: Record<string, { name?: unknown }> }
    )?.variants;
    return variants?.[info.onlyEnv]?.name;
  }
  return (info.step as unknown as Record<string, unknown>)[field];
}

function terminologyHits(
  info: StepInfo,
  terms: readonly { pattern: RegExp; replacement: string }[],
): RuleHit[] {
  const hits: RuleHit[] = [];
  for (const field of TERMINOLOGY_FIELDS) {
    const text = proseField(info, field);
    if (typeof text !== 'string' || text.trim() === '') continue;
    const multiline = text.includes('\n');
    for (const { line, text: prose } of proseLines(text)) {
      const label = [
        ...(field === 'name' ? [] : [field]),
        ...(multiline ? [`line ${line}`] : []),
      ].join(', ');
      const where = `step "${info.stepName}"${label ? ` (${label})` : ''}`;
      const matches = terms
        .map((t) => ({ match: t.pattern.exec(prose), ...t }))
        .filter((m) => m.match !== null)
        .sort((a, b) => (a.match?.index ?? 0) - (b.match?.index ?? 0));
      for (const { match, replacement } of matches) {
        hits.push({
          message: `${where}: "${match?.[0]}" → "${replacement}" (team glossary)`,
          step: info.step,
          field,
          commandLine: multiline ? line : undefined,
        });
      }
    }
  }
  return hits;
}

export const INSTRUCTION_RULES: OperationRule[] = [
  {
    kind: 'operation',
    id: 'instruction/vague-decision',
    tier: 3,
    defaultSeverity: 'warning',
    presetSeverity: 'error',
    strictSeverity: 'error',
    inValidate: 'warning',
    description:
      'An `instruction` that leaves a run-time decision to the operator with no condition or action ("consider pausing", "surface them", "retry as needed"). Fenced blocks and inline code are skipped; add phrases with `lint.vague_phrases`.',
    check: (ctx: OperationRuleContext) => {
      const phrases = [
        ...VAGUE_DECISION_PHRASES,
        ...ctx.config.vague_phrases.map(teamPhrase),
      ];
      return ctx.all.flatMap((info) => vagueHits(info, phrases));
    },
  },
  {
    kind: 'operation',
    id: 'style/terminology',
    tier: 3,
    defaultSeverity: 'warning',
    inValidate: 'warning',
    description:
      'A term the team glossary (`lint.glossary`: wrong term → replacement) replaces, in a step `name`, `instruction` or `description`. Literal, case-insensitive, whole words; fenced blocks and inline code are skipped; `command` and `expect` are not read.',
    check: (ctx: OperationRuleContext) => {
      const terms = Object.entries(ctx.config.glossary).map(
        ([term, replacement]) => ({
          pattern: teamPhrase(term).pattern,
          replacement,
        }),
      );
      if (terms.length === 0) return [];
      return ctx.all.flatMap((info) => terminologyHits(info, terms));
    },
  },
];
