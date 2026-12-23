import type { ExpectConfig } from '../models/operation';
import {
  LineTemplateError,
  lineTemplatePattern,
  matchingLine,
} from './line-templates';

/**
 * ${VAR} substitution can resolve a bare-shorthand expect (e.g. "${COUNT}")
 * to a literal number/boolean (type-preserving substitution) — these should
 * be treated the same as the string shorthand rather than dropped as falsy (0).
 */
export function isPrimitiveExpectShorthand(
  expect: unknown,
): expect is number | boolean {
  return typeof expect === 'number' || typeof expect === 'boolean';
}

// Built via constructor so the control characters never appear in a regex
// literal (biome noControlCharactersInRegex).
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// OSC sequences (window titles etc.): ESC ] ... terminated by BEL or ESC \
const OSC_RE = new RegExp(
  `${ESC}\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);
// CSI sequences (colors, cursor movement): ESC [ params final-byte
const CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, 'g');
// DCS / SOS / PM / APC strings: ESC P|X|^|_ ... terminated by ESC \ (or BEL)
const STRING_ESC_RE = new RegExp(
  `${ESC}[PX^_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`,
  'g',
);
// Every other escape: ESC, optional intermediate bytes (0x20–0x2F), one final
// byte (0x30–0x7E) — covers charset selection (`ESC ( B`, emitted by
// `tput sgr0`), keypad mode (`ESC =`), save/restore cursor (`ESC 7`), …
const SIMPLE_ESC_RE = new RegExp(`${ESC}[ -/]*[0-~]`, 'g');
// C0 controls except TAB/LF/CR, DEL, and the C1 range — none of them are text.
// Built via the constructor for the same lint reason as ESC above.
const CONTROL_CHARS_RE = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0b)}-${String.fromCharCode(0x0c)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}${String.fromCharCode(0x7f)}-${String.fromCharCode(0x9f)}]`,
  'g',
);
const BACKSPACE = String.fromCharCode(0x08);

/**
 * Remove every control character except TAB, LF and CR (NUL, SI, a stray
 * ESC, DEL, C1 …) so the text is plain UTF-8. Used as the final pass over the
 * run report — `file` and Slack treat a single NUL as binary data.
 */
export function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_RE, '');
}

/** Apply backspaces the way a terminal does: each one erases the char before it. */
function applyBackspaces(line: string): string {
  if (!line.includes(BACKSPACE)) return line;
  const out: string[] = [];
  for (const ch of line) {
    if (ch === BACKSPACE) out.pop();
    else out.push(ch);
  }
  return out.join('');
}

/**
 * Clean raw terminal capture (tmux pipe-pane output) before asserting:
 * - strips ANSI/VT100 escape sequences (colors, cursor movement, OSC titles,
 *   DCS strings, charset selection) and any other control byte (NUL, SI, …)
 * - applies backspaces
 * - resolves carriage-return overwrites (`\r\n` line endings, progress bars)
 *
 * Without this, expected text that is visibly on screen fails `contains` /
 * `equals` checks because color codes interrupt it or every line ends in `\r`.
 */
export function cleanTerminalOutput(raw: string): string {
  const noAnsi = raw
    .replace(OSC_RE, '')
    .replace(STRING_ESC_RE, '')
    .replace(CSI_RE, '')
    .replace(SIMPLE_ESC_RE, '');
  return noAnsi
    .split('\n')
    .map((line) => {
      // Drop the \r of a \r\n line ending, then keep only the text after the
      // last remaining \r — emulating how the terminal overwrites the line.
      const stripped = line.endsWith('\r') ? line.slice(0, -1) : line;
      const overwriteIdx = stripped.lastIndexOf('\r');
      const visible =
        overwriteIdx === -1 ? stripped : stripped.slice(overwriteIdx + 1);
      // Backspaces erase (readline redraws, `\b \b`), then any remaining
      // control byte (NUL, SI, a lone ESC, …) is dropped — none is text.
      return stripControlChars(applyBackspaces(visible));
    })
    .join('\n');
}

/**
 * Drop the echoed command from a pane capture so assertions and highlights
 * target the command's OUTPUT, not the command text the operator typed/pasted.
 *
 * In sidecar/manual mode `captureSinceStepStart()` returns everything the pane
 * emitted since the step began — which starts with the shell prompt + the
 * echoed command (sometimes duplicated by readline/SSH line-redraws). Without
 * this, `contains: stopped` matches a `Values=stopped` filter in the command
 * itself, and the highlight lands on the echo instead of the result.
 *
 * The echo ALWAYS precedes its output, so we anchor on the FIRST place the whole
 * command block appears consecutively (each output line matched with `endsWith`,
 * since the first echoed line carries the shell prompt and continuation lines a
 * PS2 `> ` prefix). We then consume any immediately-repeated copies — but only
 * when a copy's first line is byte-identical to the anchor's, which is what a
 * genuine redraw produces. That guard is what keeps a real RESULT line that
 * merely *ends with* a short command (e.g. `file.ls` after `ls`) from being
 * mistaken for the echo and dropped — the failure mode of anchoring on the last
 * match instead. Returns `output` unchanged when no command is given or no echo
 * is found, so it can never make a working capture worse.
 */
export function stripCommandEcho(output: string, command?: string): string {
  if (!command) return output;
  const cmdLines = command
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (cmdLines.length === 0) return output;

  const outLines = output.split('\n');
  const matchesAt = (start: number): boolean => {
    if (start + cmdLines.length > outLines.length) return false;
    for (let j = 0; j < cmdLines.length; j++) {
      if (!outLines[start + j].trimEnd().endsWith(cmdLines[j])) return false;
    }
    return true;
  };

  let anchor = -1;
  for (let i = 0; i + cmdLines.length <= outLines.length; i++) {
    if (matchesAt(i)) {
      anchor = i;
      break;
    }
  }
  if (anchor === -1) return output;

  // Skip redraw-duplicated echoes: consecutive copies whose leading (prompt-
  // carrying) line exactly repeats the anchor's — never a coincidental result.
  let end = anchor + cmdLines.length;
  while (matchesAt(end) && outLines[end] === outLines[anchor]) {
    end += cmdLines.length;
  }
  return outLines.slice(end).join('\n');
}

/**
 * Whether a pane capture echoes `command` (its first non-empty line, spaces
 * collapsed), i.e. it was pasted or typed in that pane. Any other output is
 * no proof the command ran: a command from an earlier step that is still
 * printing (a rollout, a polling loop) fills the pane without this one ever
 * being entered.
 */
export function commandEchoedIn(raw: string, command: string): boolean {
  const collapse = (s: string): string => s.trim().replace(/\s+/g, ' ');
  const first = command
    .split('\n')
    .map(collapse)
    .find((line) => line.length > 0);
  if (!first) return false;
  return cleanTerminalOutput(raw)
    .split('\n')
    .some((line) => collapse(line).includes(first));
}

/**
 * From a pane's scrollback (`capture-pane -S -N`), return the text starting
 * at the LAST line that echoes `command` (its first non-empty line, matched
 * with `endsWith` like `stripCommandEcho`) — i.e. the most recent run of the
 * command and everything after it. Undefined when no command is given or it
 * was never echoed. The screen fallback for a verify whose pipe slice was lost.
 */
export function sliceFromLastCommandEcho(
  screen: string,
  command?: string,
): string | undefined {
  const first = command
    ?.split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return undefined;
  const lines = screen.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trimEnd().endsWith(first)) return lines.slice(i).join('\n');
  }
  return undefined;
}

/**
 * From a pane's scrollback slice, return the text starting at an ABSOLUTE pane
 * line — the deterministic sibling of `sliceFromLastCommandEcho`. The caller
 * knows the exact line the command landed on (recorded when `[p]` pasted it as
 * `history_size` + `cursor_y`), so stale output from an earlier run of the
 * same command — which echo-anchoring can latch onto, e.g. a resumed run whose
 * previous attempt printed a line that trips `not_contains` — is excluded.
 * `baseLine` is the absolute line of `screen`'s first row (the scrollback size
 * at capture time minus the number of captured lines; the visible screen
 * starts at `history_size`). Returns undefined when no anchor line is given or
 * it fell outside the captured window (e.g. the command scrolled off a long
 * output), so the caller can fall back to echo-anchoring.
 *
 * With `command`, the anchored row must echo it (its first non-empty line,
 * `endsWith` like `sliceFromLastCommandEcho`); otherwise the NEAREST echo at or
 * before the anchor is used. Once the scrollback is full (`history-limit`,
 * tmux default 2000) `history_size` stops growing while old lines drop off, so
 * the recorded line points K rows too far down — at the command's own output.
 * The true row is then above the anchor, and the nearest earlier echo is this
 * attempt's: an earlier attempt is always above it. Undefined when no echo is
 * at or before the anchor.
 */
export function sliceFromPaneLine(
  screen: string,
  startLine: number | undefined,
  baseLine: number | undefined,
  command?: string,
): string | undefined {
  if (startLine === undefined || !Number.isFinite(startLine)) return undefined;
  if (baseLine !== undefined && !Number.isFinite(baseLine)) return undefined;
  const start = startLine - (baseLine ?? 0);
  if (start < 0) return undefined;
  const lines = screen.split('\n');
  if (start > lines.length) return undefined;
  const first = command
    ?.split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return lines.slice(start).join('\n');
  for (let i = Math.min(start, lines.length - 1); i >= 0; i--) {
    if (lines[i].trimEnd().endsWith(first)) return lines.slice(i).join('\n');
  }
  return undefined;
}

// Characters a shell prompt conventionally ends with (bash `$`/`#`, zsh `%`,
// PS2/fish `>`, and the common starship/oh-my-zsh glyphs).
const PROMPT_SIGIL_RE = /[$#%>❯➜»λ]$/;

/**
 * Drop the shell prompt the pane prints AFTER a command's output, so
 * line-based checks (`line_count`, `all_lines_match`, …) and `equals` see only
 * the output. A finished command's output lines are newline-terminated; the
 * prompt that follows is not — so only a non-empty LAST line is a candidate.
 *
 * - `promptLine` (the pane's current cursor line, e.g. `user@host:~$ `) is the
 *   exact prompt: it is removed as a suffix, so output that lacked a trailing
 *   newline (`printf abc` → `abcuser@host:~$ `) keeps its `abc`.
 * - Without it (no live pane), the line is dropped only when it ends with a
 *   prompt sigil (`$ # % > ❯ ➜ » λ`).
 *
 * Returns `output` unchanged when the last line is newline-terminated or does
 * not look like a prompt, so it never makes a working capture worse.
 */
export function stripTrailingPrompt(
  output: string,
  promptLine?: string,
): string {
  const lines = output.split('\n');
  const last = lines[lines.length - 1].trimEnd();
  if (!last.trim()) return output;

  const prompt = promptLine?.trimEnd();
  let rest: string | undefined;
  if (prompt?.trim()) {
    if (last.endsWith(prompt)) rest = last.slice(0, -prompt.length);
  } else if (PROMPT_SIGIL_RE.test(last)) {
    rest = '';
  }
  if (rest === undefined) return output;

  const kept = lines.slice(0, -1);
  if (rest.trim()) kept.push(rest);
  return kept.join('\n');
}

/**
 * A pane capture reduced to the command's own output: terminal codes
 * resolved, the echoed command and the trailing prompt removed. The one
 * cleaning a verify judges and `run.capture_output` records.
 */
export function commandOutputOf(
  raw: string,
  command?: string,
  promptLine?: string,
): string {
  return stripTrailingPrompt(
    stripCommandEcho(cleanTerminalOutput(raw), command),
    promptLine,
  );
}

export interface AssertResult {
  pass: boolean;
  actual: string;
  expected: string;
  type: string;
  /**
   * The raw literal a check was looking for, carried alongside the
   * human-readable `expected` description so renderers can highlight it
   * without re-parsing the formatted message. Currently set for
   * `not_contains`/`no_line_contains`, whose `expected` wraps the value in
   * `not contains "..."` text.
   */
  needle?: string;
  /**
   * For `lines_match`: the anchored pattern the template (`expected`)
   * compiles to. Secondary detail on a failure; the template stays primary.
   */
  pattern?: string;
}

/**
 * Compile a user-supplied pattern, returning undefined for invalid regex
 * syntax instead of throwing mid-run.
 */
export function compileRegex(pattern: string): RegExp | undefined {
  try {
    return new RegExp(pattern);
  } catch {
    return undefined;
  }
}

/**
 * Build all `AssertResult`s for the active fields on a single (non-array,
 * non-shorthand) `ExpectConfig` — no short-circuit. Shared by `assertOutput`
 * (which stops at the first failure) and `assertOutputDetailed` (which keeps
 * every check for richer rendering).
 */
function buildChecks(output: string, expect: ExpectConfig): AssertResult[] {
  const trimmed = output.trim();
  const lines = trimmed.split('\n').filter((l) => l.trim() !== '');

  const checks: AssertResult[] = [];

  if (expect.jsonpath !== undefined) {
    checks.push(evalJsonPath(output, expect.jsonpath, expect.equals));
  } else if (expect.equals !== undefined) {
    checks.push({
      pass: trimmed === expect.equals,
      actual: trimmed,
      expected: expect.equals,
      type: 'equals',
    });
  }

  if (expect.contains !== undefined) {
    checks.push({
      pass: output.includes(expect.contains),
      actual: trimmed,
      expected: expect.contains,
      type: 'contains',
    });
  }

  if (expect.not_contains !== undefined) {
    checks.push({
      pass: !output.includes(expect.not_contains),
      actual: trimmed,
      expected: `not contains "${expect.not_contains}"`,
      type: 'not_contains',
      needle: expect.not_contains,
    });
  }

  if (expect.matches !== undefined) {
    const re = compileRegex(expect.matches);
    checks.push({
      pass: re?.test(output) ?? false,
      actual: trimmed,
      expected: re
        ? expect.matches
        : `valid regex (invalid pattern: ${expect.matches})`,
      type: 'matches',
    });
  }

  // `not_empty: false` is no check (it used to check the same as `true`).
  if (expect.not_empty === true) {
    checks.push({
      pass: trimmed.length > 0,
      actual: trimmed,
      expected: 'non-empty',
      type: 'not_empty',
    });
  }

  if (expect.any_line_contains !== undefined) {
    const target = expect.any_line_contains;
    checks.push({
      pass: lines.some((l) => l.includes(target)),
      actual: trimmed,
      expected: target,
      type: 'any_line_contains',
    });
  }

  if (expect.no_line_contains !== undefined) {
    const target = expect.no_line_contains;
    checks.push({
      pass: !lines.some((l) => l.includes(target)),
      actual: trimmed,
      expected: `no line contains "${target}"`,
      type: 'no_line_contains',
      needle: target,
    });
  }

  if (expect.all_lines_match !== undefined) {
    const re = compileRegex(expect.all_lines_match);
    checks.push({
      pass: re !== undefined && lines.every((l) => re.test(l)),
      actual: trimmed,
      expected: re
        ? expect.all_lines_match
        : `valid regex (invalid pattern: ${expect.all_lines_match})`,
      type: 'all_lines_match',
    });
  }

  if (expect.any_line_matches !== undefined) {
    const re = compileRegex(expect.any_line_matches);
    checks.push({
      pass: re !== undefined && lines.some((l) => re.test(l)),
      actual: trimmed,
      expected: re
        ? expect.any_line_matches
        : `valid regex (invalid pattern: ${expect.any_line_matches})`,
      type: 'any_line_matches',
    });
  }

  if (expect.no_line_matches !== undefined) {
    const re = compileRegex(expect.no_line_matches);
    checks.push({
      pass: re !== undefined && !lines.some((l) => re.test(l)),
      actual: trimmed,
      expected: re
        ? `no line matches "${expect.no_line_matches}"`
        : `valid regex (invalid pattern: ${expect.no_line_matches})`,
      type: 'no_line_matches',
      needle: expect.no_line_matches,
    });
  }

  for (const template of expect.lines_match ?? []) {
    checks.push(lineTemplateCheck(template, lines, trimmed));
  }

  if (expect.line_count !== undefined) {
    checks.push({
      pass: lines.length === expect.line_count,
      actual: String(lines.length),
      expected: String(expect.line_count),
      type: 'line_count',
    });
  }

  if (expect.line_count_gte !== undefined) {
    checks.push({
      pass: lines.length >= expect.line_count_gte,
      actual: String(lines.length),
      expected: `>= ${expect.line_count_gte}`,
      type: 'line_count_gte',
    });
  }

  if (expect.numeric_gte !== undefined) {
    const match = output.match(/[-\d.]+/);
    const num = match ? Number(match[0]) : Number.NaN;
    checks.push({
      pass: !Number.isNaN(num) && num >= expect.numeric_gte,
      actual: String(num),
      expected: `>= ${expect.numeric_gte}`,
      type: 'numeric_gte',
    });
  }

  if (expect.numeric_lte !== undefined) {
    const match = output.match(/[-\d.]+/);
    const num = match ? Number(match[0]) : Number.NaN;
    checks.push({
      pass: !Number.isNaN(num) && num <= expect.numeric_lte,
      actual: String(num),
      expected: `<= ${expect.numeric_lte}`,
      type: 'numeric_lte',
    });
  }

  if (expect.equals_captured !== undefined) {
    checks.push({
      pass: false,
      actual: trimmed,
      expected: `captured variable "${expect.equals_captured}" (not found in session state)`,
      type: 'equals_captured',
    });
  }

  return checks;
}

/**
 * One `lines_match` template: passes when a whole (trimmed) output line
 * matches its anchored pattern. A template that does not compile (an unknown
 * placeholder reaching here through a path that skipped the parse-time check)
 * fails, naming the problem, instead of throwing mid-run.
 */
function lineTemplateCheck(
  template: string,
  lines: string[],
  actual: string,
): AssertResult {
  try {
    const pattern = lineTemplatePattern(template);
    return {
      pass: matchingLine(new RegExp(pattern), lines) !== undefined,
      actual,
      expected: template,
      type: 'lines_match',
      pattern,
    };
  } catch (error) {
    if (!(error instanceof LineTemplateError)) throw error;
    return {
      pass: false,
      actual,
      expected: `valid template (${error.message}): ${template}`,
      type: 'lines_match',
    };
  }
}

export function assertOutput(
  output: string,
  expect: ExpectConfig | ExpectConfig[] | string,
): AssertResult {
  if (typeof expect === 'string') {
    return assertOutput(output, { contains: expect });
  }

  if (isPrimitiveExpectShorthand(expect)) {
    return assertOutput(output, { contains: String(expect) });
  }

  if (Array.isArray(expect)) {
    for (const check of expect) {
      const result = assertOutput(output, check);
      if (!result.pass) return result;
    }
    return {
      pass: true,
      actual: output.trim(),
      expected: '(all checks passed)',
      type: 'all',
    };
  }

  const trimmed = output.trim();
  const checks = buildChecks(output, expect);

  if (checks.length === 0) {
    return {
      pass: true,
      actual: trimmed,
      expected: '(no assertion)',
      type: 'none',
    };
  }

  const failure = checks.find((r) => !r.pass);
  if (failure) return failure;
  return checks.length === 1
    ? checks[0]
    : {
        pass: true,
        actual: trimmed,
        expected: '(all checks passed)',
        type: 'all',
      };
}

/**
 * Like `assertOutput`, but evaluates EVERY active check with no
 * short-circuit — used by the sidecar-mode verify UX to show a full
 * checklist of pass/fail results rather than stopping at the first failure.
 *
 * For array `expect`, flattens all elements' checks into a single list.
 * For string/primitive shorthand, delegates the same way `assertOutput` does.
 */
export function assertOutputDetailed(
  output: string,
  expect: ExpectConfig | ExpectConfig[] | string,
): { pass: boolean; actual: string; checks: AssertResult[] } {
  if (typeof expect === 'string') {
    return assertOutputDetailed(output, { contains: expect });
  }

  if (isPrimitiveExpectShorthand(expect)) {
    return assertOutputDetailed(output, { contains: String(expect) });
  }

  const trimmed = output.trim();

  if (Array.isArray(expect)) {
    const checks = expect.flatMap(
      (e) => assertOutputDetailed(output, e).checks,
    );
    return {
      pass: checks.every((c) => c.pass),
      actual: trimmed,
      checks,
    };
  }

  const checks = buildChecks(output, expect);
  return {
    pass: checks.every((c) => c.pass),
    actual: trimmed,
    checks,
  };
}

function evalJsonPath(
  output: string,
  path: string,
  expectedValue: string | undefined,
): AssertResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.trim());
  } catch {
    return {
      pass: false,
      actual: 'invalid JSON',
      expected: path,
      type: 'jsonpath',
    };
  }

  const actual = resolveSimpleJsonPath(parsed, path);
  const actualStr =
    typeof actual === 'string' ? actual : JSON.stringify(actual);

  if (expectedValue !== undefined) {
    return {
      pass: actualStr === expectedValue,
      actual: actualStr,
      expected: expectedValue,
      type: 'jsonpath',
    };
  }

  return {
    pass: actual !== undefined && actual !== null,
    actual: actualStr,
    expected: `${path} exists`,
    type: 'jsonpath',
  };
}

function resolveSimpleJsonPath(obj: unknown, path: string): unknown {
  // Supports simple paths: $.key.nested or $.items[0].field
  const parts = path
    .replace(/^\$\.?/, '')
    .split(/[.[\]]/)
    .filter(Boolean);

  let current: unknown = obj;
  for (const part of parts) {
    if (current === null || current === undefined) return undefined;
    if (typeof current === 'object') {
      current = (current as Record<string, unknown>)[part];
    } else {
      return undefined;
    }
  }
  return current;
}

/**
 * Where `renderExpectParts` text goes. Only a `lines_match` template is
 * formatted per target: its `<placeholder>`s would be swallowed as HTML tags
 * by Markdown, and `-text-` is strikethrough in Confluence wiki markup.
 */
export type ExpectTextFormat =
  | 'plain'
  | 'markdown'
  | 'markdown-table'
  | 'confluence';

/**
 * A GFM table cell splits on a `|` that is not backslash-escaped, and `\\`
 * is itself an escape pair. So every `|` becomes `\\|`, and a `\\` that
 * stands right before a `|` is doubled first: `a\\|b` must not end the cell.
 */
function escapeTableCellPipes(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '|') out += '\\|';
    else if (ch === '\\' && text[i + 1] === '|') out += '\\\\';
    else out += ch;
  }
  return out;
}

function quoteTemplate(template: string, format: ExpectTextFormat): string {
  if (format === 'markdown' || format === 'markdown-table') {
    // A code span (a longer fence when the template holds backticks); in a
    // table cell `|` is escaped so the cell does not end there.
    const text =
      format === 'markdown-table' ? escapeTableCellPipes(template) : template;
    const runs = text.match(/`+/g) ?? [];
    const fence = '`'.repeat(Math.max(0, ...runs.map((r) => r.length)) + 1);
    const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
    return `${fence}${pad}${text}${pad}${fence}`;
  }
  if (format === 'confluence') {
    // Monospace, every wiki-markup character escaped so it prints as typed.
    return `{{${template.replace(/[\\{}[\]|*_+^~!#-]/g, '\\$&')}}}`;
  }
  return template;
}

/**
 * Returns all active assertion fields as human-readable strings.
 * Used by generators to render bullet lists of checks. `includeRetry: false`
 * leaves out the `retry up to N×` part: it is how the run polls, not a check.
 */
export function renderExpectParts(
  expect: ExpectConfig | ExpectConfig[] | string | undefined,
  format: ExpectTextFormat = 'plain',
  { includeRetry = true }: { includeRetry?: boolean } = {},
): string[] {
  if (expect === undefined || expect === null) return [];
  if (typeof expect === 'string') return [expect];
  if (isPrimitiveExpectShorthand(expect)) return [String(expect)];
  if (Array.isArray(expect)) {
    return expect
      .flatMap((e) => renderExpectParts(e, format, { includeRetry }))
      .filter(Boolean);
  }
  const parts: string[] = [];
  if (expect.jsonpath !== undefined) {
    parts.push(
      expect.equals !== undefined
        ? `${expect.jsonpath} equals ${expect.equals}`
        : `${expect.jsonpath} exists`,
    );
  } else if (expect.equals !== undefined) {
    parts.push(`equals ${expect.equals}`);
  }
  if (expect.contains !== undefined) {
    const val = String(expect.contains).replace(/^"|"$/g, '');
    parts.push(`contains: ${val}`);
  }
  if (expect.not_contains !== undefined) {
    const val = String(expect.not_contains).replace(/^"|"$/g, '');
    parts.push(`does not contain: ${val}`);
  }
  if (expect.matches !== undefined) {
    const pattern = String(expect.matches);
    const altMatch = pattern.match(/\(([^)]+)\)/);
    if (altMatch) {
      parts.push(`matches ${altMatch[1].split('|').join(' or ')}`);
    } else {
      const readable = pattern
        .replace(/\\[^\\]/g, '')
        .replace(/[\\^$.*+?[\]{}|]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      parts.push(`matches: ${readable}`);
    }
  }
  if (expect.not_empty) parts.push('is not empty');
  if (expect.any_line_contains !== undefined)
    parts.push(`any line contains: ${expect.any_line_contains}`);
  if (expect.no_line_contains !== undefined)
    parts.push(`no line contains: ${expect.no_line_contains}`);
  if (expect.all_lines_match !== undefined)
    parts.push(`all lines match: ${expect.all_lines_match}`);
  if (expect.any_line_matches !== undefined)
    parts.push(`any line matches: ${expect.any_line_matches}`);
  if (expect.no_line_matches !== undefined)
    parts.push(`no line matches: ${expect.no_line_matches}`);
  // The authored template, verbatim: it IS the check (the pattern is derived).
  for (const template of expect.lines_match ?? [])
    parts.push(`a line matches: ${quoteTemplate(template, format)}`);
  if (expect.line_count !== undefined)
    parts.push(`exactly ${expect.line_count} line(s)`);
  if (expect.line_count_gte !== undefined)
    parts.push(`at least ${expect.line_count_gte} line(s)`);
  if (expect.numeric_gte !== undefined)
    parts.push(`value ≥ ${expect.numeric_gte}`);
  if (expect.numeric_lte !== undefined)
    parts.push(`value ≤ ${expect.numeric_lte}`);
  if (
    includeRetry &&
    expect.retry !== undefined &&
    expect.retry !== null &&
    expect.retry.interval !== undefined &&
    expect.retry.max !== undefined
  ) {
    const { interval, max, while: whileGuard } = expect.retry;
    parts.push(
      whileGuard
        ? `retry up to ${max}× every ${interval} while "${whileGuard}"`
        : `retry up to ${max}× every ${interval}`,
    );
  }
  return parts;
}

/**
 * Convert an assertion expectation to clean, human-readable text for manuals.
 * Thin wrapper over renderExpectParts — joins with '; '.
 */
export function renderExpectDescription(
  expect: ExpectConfig | ExpectConfig[] | string | undefined,
): string {
  return renderExpectParts(expect).join('; ');
}
