import type { Operation } from '../models/operation';
import { stepDisplayName, walkOperationSteps } from './step-walk';

/**
 * `expect.lines_match`: line templates written in plain text with named
 * placeholders, e.g. `restore group id: <word>-restore-<timestamp>`.
 *
 * One authored string is used twice: the manual prints it verbatim, and the
 * run compiles it to ONE anchored regular expression (`^(?:…)$`) that a whole
 * output line must match. The template is the source; the pattern is derived,
 * so the two can never disagree.
 *
 * Rules:
 * - Text outside a placeholder is literal: regex metacharacters are escaped
 *   (`10.0.0.1`, `sg-abc (old)` need no escaping).
 * - `<name>` is a placeholder from the fixed catalog below. Any other `<`
 *   (an unknown name, a misspelling, a stray `<`) is an error, reported when
 *   the operation is parsed, so no command can run, generate or validate it.
 *   A literal `<` is written `\<`, a literal backslash before `<` `\\`.
 * - A line is compared with leading and trailing whitespace removed (output
 *   indentation and `\r` do not matter); so is the template. Inside it, a run
 *   of whitespace in the template matches any run of spaces or tabs (column
 *   output, `--output text`).
 * - There is deliberately no wildcard placeholder (`<any>`, `<text>`): a
 *   wildcard would let the echoed command line or an error message satisfy
 *   the check again.
 */

export interface LinePlaceholder {
  /** What it matches, for docs and error messages. */
  description: string;
  /** A value it matches, for docs. */
  example: string;
  /** Regex fragment (no capture groups, no anchors). */
  fragment: string;
}

const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4 = `${OCTET}(?:\\.${OCTET}){3}`;
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
const awsId = (prefix: string): string => `${prefix}-[0-9a-f]{8,17}`;

/**
 * The placeholder catalog (v1). Fixed and versioned in code: a team cannot add
 * names, so every name in a template can be checked at parse time.
 */
export const LINE_PLACEHOLDERS: Readonly<Record<string, LinePlaceholder>> = {
  word: {
    description: 'one token: letters, digits, `_` and `-`',
    example: 'web-cache',
    fragment: '[A-Za-z0-9][A-Za-z0-9_-]*',
  },
  identifier: {
    description: 'a token that may also hold `.`, `:` and `/`',
    example: 'web-server.v2:blue',
    fragment: '[A-Za-z0-9][A-Za-z0-9._:/-]*',
  },
  number: {
    description: 'an integer or decimal number, optionally negative',
    example: '-12.5',
    fragment: '-?[0-9]+(?:\\.[0-9]+)?',
  },
  timestamp: {
    description: 'a compact date-time: 12 to 14 digits',
    example: '202601011130',
    fragment: '[0-9]{12,14}',
  },
  date: {
    description: 'a date `YYYY-MM-DD`',
    example: '2026-01-01',
    fragment: '[0-9]{4}-[0-9]{2}-[0-9]{2}',
  },
  time: {
    description: 'a time `HH:MM:SS`',
    example: '11:30:00',
    fragment: '[0-9]{2}:[0-9]{2}:[0-9]{2}',
  },
  'epoch-seconds': {
    description: 'a Unix time in seconds: 10 digits',
    example: '1767225600',
    fragment: '[0-9]{10}',
  },
  'epoch-millis': {
    description: 'a Unix time in milliseconds: 13 digits',
    example: '1767225600000',
    fragment: '[0-9]{13}',
  },
  uuid: {
    description: 'a lowercase canonical UUID',
    example: '123e4567-e89b-12d3-a456-426614174000',
    fragment: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}',
  },
  ipv4: {
    description: 'an IPv4 address, each octet 0-255',
    example: '192.0.2.10',
    fragment: IPV4,
  },
  cidr: {
    description: 'an IPv4 address with a prefix length 0-32',
    example: '198.51.100.0/24',
    fragment: `${IPV4}/(?:3[0-2]|[12]?[0-9])`,
  },
  port: {
    description: 'a port number 1-65535',
    example: '8443',
    fragment:
      '(?:6553[0-5]|655[0-2][0-9]|65[0-4][0-9]{2}|6[0-4][0-9]{3}|[1-5][0-9]{4}|[1-9][0-9]{0,3})',
  },
  path: {
    description: 'a path: no whitespace, contains at least one `/`',
    example: 'deploy/template.yaml',
    fragment: '[^\\s/]*/[^\\s]*',
  },
  hostname: {
    description: 'a DNS name: labels separated by `.`',
    example: 'web.example.com',
    fragment: `${LABEL}(?:\\.${LABEL})*`,
  },
  'aws-account-id': {
    description: 'an AWS account id: 12 digits',
    example: '123456789012',
    fragment: '[0-9]{12}',
  },
  'aws-region': {
    description: 'an AWS region',
    example: 'us-east-1',
    fragment: '[a-z]{2}(?:-[a-z]+)+-[0-9]',
  },
  'aws-arn': {
    description:
      'an ARN; the account field may be empty (S3) or 12 digits, the resource has no whitespace',
    example: 'arn:aws:iam::123456789012:role/web-server',
    fragment: 'arn:aws[a-z-]*:[a-z0-9-]+:[a-z0-9-]*:(?:[0-9]{12})?:[^\\s]+',
  },
  'aws-sg-id': {
    description: 'a security group id',
    example: 'sg-0123abcd',
    fragment: awsId('sg'),
  },
  'aws-sg-id-list': {
    description: 'one or more security group ids separated by `,` or `, `',
    example: 'sg-0123abcd, sg-89abcdef',
    fragment: `${awsId('sg')}(?:, ?${awsId('sg')})*`,
  },
  'aws-instance-id': {
    description: 'an EC2 instance id',
    example: 'i-0123456789abcdef0',
    fragment: awsId('i'),
  },
  'aws-ami-id': {
    description: 'an AMI id',
    example: 'ami-0123abcd',
    fragment: awsId('ami'),
  },
  'aws-vpc-id': {
    description: 'a VPC id',
    example: 'vpc-0123abcd',
    fragment: awsId('vpc'),
  },
  'aws-subnet-id': {
    description: 'a subnet id',
    example: 'subnet-0123abcd',
    fragment: awsId('subnet'),
  },
  'aws-volume-id': {
    description: 'an EBS volume id',
    example: 'vol-0123abcd',
    fragment: awsId('vol'),
  },
  'aws-hosted-zone-id': {
    description: 'a Route 53 hosted zone id',
    example: 'Z0123456789ABCDEFGHIJ',
    fragment: 'Z[0-9A-Z]{9,31}',
  },
};

export type TemplateSegment =
  | { kind: 'literal'; text: string }
  | { kind: 'placeholder'; name: string };

export class LineTemplateError extends Error {
  constructor(
    message: string,
    /** The offending token, e.g. `<timestmp>`, or `<` for a stray one. */
    public readonly token: string,
  ) {
    super(message);
    this.name = 'LineTemplateError';
  }
}

const PLACEHOLDER_RE = /^<([a-z0-9]+(?:-[a-z0-9]+)*)>/;

function knownList(): string {
  return Object.keys(LINE_PLACEHOLDERS)
    .map((n) => `<${n}>`)
    .join(', ');
}

/**
 * Split a template into literal text and placeholders. Throws
 * `LineTemplateError` on an unknown placeholder or a stray `<`.
 */
export function parseLineTemplate(template: string): TemplateSegment[] {
  const segments: TemplateSegment[] = [];
  let literal = '';
  const flush = (): void => {
    if (literal) segments.push({ kind: 'literal', text: literal });
    literal = '';
  };
  let i = 0;
  while (i < template.length) {
    const ch = template[i];
    if (ch === '\\' && (template[i + 1] === '<' || template[i + 1] === '\\')) {
      literal += template[i + 1];
      i += 2;
      continue;
    }
    if (ch === '<') {
      const m = PLACEHOLDER_RE.exec(template.slice(i));
      if (m && LINE_PLACEHOLDERS[m[1]]) {
        flush();
        segments.push({ kind: 'placeholder', name: m[1] });
        i += m[0].length;
        continue;
      }
      if (m) {
        throw new LineTemplateError(
          `unknown placeholder ${m[0]} (known: ${knownList()})`,
          m[0],
        );
      }
      throw new LineTemplateError(
        'a `<` that starts no placeholder: write a literal `<` as `\\<`',
        '<',
      );
    }
    literal += ch;
    i++;
  }
  flush();
  return segments;
}

/**
 * A literal segment as template text. In the template syntax `\\` is literal
 * except before `<`, `\\` or at the end, where it starts an escape: those
 * backslashes are doubled, and every `<` becomes `\\<`.
 */
function escapeLiteralText(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === '<') out += '\\<';
    else if (
      ch === '\\' &&
      (next === undefined || next === '<' || next === '\\')
    )
      out += '\\\\';
    else out += ch;
  }
  return out;
}

/** Write segments back as a template (literal `<` and `\` before `<` escaped). */
export function formatLineTemplate(segments: TemplateSegment[]): string {
  return segments
    .map((s) =>
      s.kind === 'placeholder' ? `<${s.name}>` : escapeLiteralText(s.text),
    )
    .join('');
}

const escapeRegex = (text: string): string =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The anchored pattern a template compiles to, as source text. Throws
 * `LineTemplateError` (see `parseLineTemplate`).
 */
export function lineTemplatePattern(template: string): string {
  const body = parseLineTemplate(template.trim())
    .map((s) =>
      s.kind === 'literal'
        ? escapeRegex(s.text).replace(/\s+/g, '\\s+')
        : `(?:${LINE_PLACEHOLDERS[s.name].fragment})`,
    )
    .join('');
  return `^(?:${body})$`;
}

export function compileLineTemplate(template: string): RegExp {
  return new RegExp(lineTemplatePattern(template));
}

/** The first line (trimmed) a compiled template matches, if any. */
export function matchingLine(
  re: RegExp,
  lines: readonly string[],
): string | undefined {
  return lines.map((l) => l.trim()).find((l) => l !== '' && re.test(l));
}

/**
 * Apply `substitute` (`${VAR}` substitution) to the LITERAL parts of a
 * template only, escaping what it inserts: a variable whose value holds `<`
 * stays literal text instead of becoming a placeholder. Placeholders are left
 * as they are. A template that does not parse is returned unchanged (the
 * parse-time check reports it).
 */
export function substituteTemplateLiterals(
  template: string,
  substitute: (text: string) => string,
): string {
  let segments: TemplateSegment[];
  try {
    segments = parseLineTemplate(template);
  } catch {
    return template;
  }
  return formatLineTemplate(
    segments.map((s) =>
      s.kind === 'literal' ? { kind: 'literal', text: substitute(s.text) } : s,
    ),
  );
}

/** Every problem in a `lines_match` list, as messages naming the template. */
export function lineTemplateErrors(templates: unknown): string[] {
  if (!Array.isArray(templates)) return [];
  const errors: string[] = [];
  templates.forEach((t, i) => {
    if (typeof t !== 'string') return;
    try {
      parseLineTemplate(t);
    } catch (error) {
      if (error instanceof LineTemplateError) {
        errors.push(`lines_match[${i}] "${t}": ${error.message}`);
      } else throw error;
    }
  });
  return errors;
}

/**
 * Every invalid `lines_match` template in an operation (steps, sub-steps,
 * `variants.<env>`, step rollbacks and the operation-level rollback plan), as
 * parse errors. The parser throws on any, so `validate`, `lint`,
 * `generate manual` and `run` all refuse the file: a misspelled placeholder
 * can never become a check that silently passes or never runs.
 */
export function operationLineTemplateErrors(
  operation: Pick<Operation, 'steps' | 'rollback'>,
): { field: string; message: string; step: string }[] {
  const errors: { field: string; message: string; step: string }[] = [];
  for (const step of walkOperationSteps(operation)) {
    const expect = step.expect as unknown;
    if (!expect || typeof expect !== 'object') continue;
    const checks = (Array.isArray(expect) ? expect : [expect]) as {
      lines_match?: unknown;
    }[];
    for (const check of checks) {
      for (const message of lineTemplateErrors(check?.lines_match)) {
        errors.push({
          field: 'expect.lines_match',
          message: `step "${stepDisplayName(step)}": ${message}`,
          step: stepDisplayName(step),
        });
      }
    }
  }
  return errors;
}
