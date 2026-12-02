/**
 * Step `if:` conditions: a tiny expression language, parsed and evaluated here
 * and nowhere else. No shell, no `eval`: what is not in the grammar below is a
 * syntax error with a column, never a guess (fail closed).
 *
 *   expr     := or
 *   or       := and ('||' and)*
 *   and      := unary ('&&' unary)*
 *   unary    := '!' unary | '(' expr ')' | call | compare
 *   call     := success() | failure() | always()
 *   compare  := operand ('==' | '!=') operand
 *   operand  := ${NAME} | env.NAME | steps.<id>.status | 'text' | "text"
 *               | number | true | false
 *
 * The whole expression may be wrapped in `${{ … }}` (GitHub Actions style).
 * An operand is never a boolean on its own (`${FLAG}` alone is refused: is
 * "false" true?), and `!` never applies to an operand (`!${X} == 'a'` is
 * refused: write `${X} != 'a'` or `!(${X} == 'a')`).
 *
 * Values compare as strings. `success()` / `failure()` read the status of the
 * step just before this one; `always()` is true.
 */

export const STEP_STATUSES = [
  'completed',
  'failed',
  'skipped',
  'pending',
] as const;
export type ConditionStepStatus = (typeof STEP_STATUSES)[number];

export type ConditionOperand =
  | { kind: 'var'; name: string; column: number }
  | { kind: 'step'; id: string; column: number }
  | { kind: 'literal'; value: string; column: number };

export type ConditionNode =
  | { kind: 'and' | 'or'; left: ConditionNode; right: ConditionNode }
  | { kind: 'not'; operand: ConditionNode }
  | { kind: 'call'; name: 'success' | 'failure' | 'always'; column: number }
  | {
      kind: 'compare';
      op: '==' | '!=';
      left: ConditionOperand;
      right: ConditionOperand;
    };

/** An `if:` that does not parse. `column` is 1-based in the authored text. */
export class ConditionSyntaxError extends Error {
  constructor(
    message: string,
    readonly column: number,
  ) {
    super(message);
    this.name = 'ConditionSyntaxError';
  }
}

/** An `if:` that parses but names a variable or step the run does not have. */
export class ConditionEvalError extends Error {
  constructor(
    message: string,
    readonly column: number,
  ) {
    super(message);
    this.name = 'ConditionEvalError';
  }
}

type Token =
  | { t: 'op'; v: '==' | '!=' | '&&' | '||' | '!' | '(' | ')'; col: number }
  | { t: 'operand'; v: ConditionOperand; col: number }
  | { t: 'call'; v: 'success' | 'failure' | 'always'; col: number }
  | { t: 'end'; col: number };

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CALLS = new Set(['success', 'failure', 'always']);
const UNKNOWN_NAME_HINT =
  'use ${VAR}, env.VAR, steps.<id>.status, a quoted string, success(), failure() or always()';

function tokenize(src: string, base: number): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const col = (k: number) => base + k;
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === '==' || two === '!=' || two === '&&' || two === '||') {
      tokens.push({ t: 'op', v: two, col: col(i) });
      i += 2;
      continue;
    }
    if (c === '!' || c === '(' || c === ')') {
      tokens.push({ t: 'op', v: c, col: col(i) });
      i++;
      continue;
    }
    if (c === '=') {
      throw new ConditionSyntaxError('use == to compare, not =', col(i));
    }
    if (c === '<' || c === '>') {
      throw new ConditionSyntaxError(
        `"${c}" is not supported: only == and != compare`,
        col(i),
      );
    }
    if (c === '&' || c === '|') {
      throw new ConditionSyntaxError(`use ${c}${c}, not ${c}`, col(i));
    }
    if (c === '$') {
      if (src.startsWith('${{', i)) {
        throw new ConditionSyntaxError(
          '${{ … }} may only wrap the whole condition',
          col(i),
        );
      }
      const m = /^\$\{([^}]*)\}/.exec(src.slice(i));
      if (!m || !NAME.test(m[1])) {
        throw new ConditionSyntaxError(
          'expected ${NAME} (letters, digits, _)',
          col(i),
        );
      }
      tokens.push({
        t: 'operand',
        v: { kind: 'var', name: m[1], column: col(i) },
        col: col(i),
      });
      i += m[0].length;
      continue;
    }
    if (c === "'" || c === '"') {
      const end = src.indexOf(c, i + 1);
      if (end < 0) {
        throw new ConditionSyntaxError(`unterminated string (${c})`, col(i));
      }
      tokens.push({
        t: 'operand',
        v: { kind: 'literal', value: src.slice(i + 1, end), column: col(i) },
        col: col(i),
      });
      i = end + 1;
      continue;
    }
    const num = /^\d+(\.\d+)?/.exec(src.slice(i));
    if (num) {
      tokens.push({
        t: 'operand',
        v: { kind: 'literal', value: num[0], column: col(i) },
        col: col(i),
      });
      i += num[0].length;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)*/.exec(
      src.slice(i),
    );
    if (word) {
      tokens.push(wordToken(word[0], src.slice(i + word[0].length), col(i)));
      i += word[0].length;
      if (tokens.at(-1)?.t === 'call') {
        // Skip the `()` the call check already saw.
        i = src.indexOf(')', i) + 1;
      }
      continue;
    }
    throw new ConditionSyntaxError(`unexpected "${c}"`, col(i));
  }
  tokens.push({ t: 'end', col: col(src.length) });
  return tokens;
}

function wordToken(word: string, rest: string, column: number): Token {
  if (CALLS.has(word)) {
    if (!/^\s*\(\s*\)/.test(rest)) {
      throw new ConditionSyntaxError(
        `write ${word}() with no arguments`,
        column,
      );
    }
    return {
      t: 'call',
      v: word as 'success' | 'failure' | 'always',
      col: column,
    };
  }
  if (/^\s*\(/.test(rest)) {
    throw new ConditionSyntaxError(
      `unknown function ${word}(): only success(), failure() and always()`,
      column,
    );
  }
  if (word === 'true' || word === 'false') {
    return {
      t: 'operand',
      v: { kind: 'literal', value: word, column },
      col: column,
    };
  }
  const parts = word.split('.');
  if (parts[0] === 'env' && parts.length === 2 && NAME.test(parts[1])) {
    return {
      t: 'operand',
      v: { kind: 'var', name: parts[1], column },
      col: column,
    };
  }
  if (parts[0] === 'steps') {
    if (parts.length === 3 && parts[1] && parts[2] === 'status') {
      return {
        t: 'operand',
        v: { kind: 'step', id: parts[1], column },
        col: column,
      };
    }
    throw new ConditionSyntaxError(
      'write steps.<id>.status (the step id, then .status)',
      column,
    );
  }
  throw new ConditionSyntaxError(
    `unknown name "${word}": ${UNKNOWN_NAME_HINT}`,
    column,
  );
}

/** The text inside a `${{ … }}` wrapper, and where it starts (0-based). */
function unwrap(text: string): { body: string; offset: number } {
  const lead = text.length - text.trimStart().length;
  const trimmed = text.trim();
  if (trimmed.startsWith('${{')) {
    if (!trimmed.endsWith('}}')) {
      throw new ConditionSyntaxError('${{ is not closed with }}', lead + 1);
    }
    return { body: trimmed.slice(3, -2), offset: lead + 3 };
  }
  return { body: text, offset: 0 };
}

/**
 * Parse an `if:` expression. Throws `ConditionSyntaxError` (with a 1-based
 * column into `text`) for anything outside the grammar.
 */
export function parseCondition(text: string): ConditionNode {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new ConditionSyntaxError('the condition is empty', 1);
  }
  const { body, offset } = unwrap(text);
  if (body.trim() === '') {
    throw new ConditionSyntaxError('the condition is empty', offset + 1);
  }
  const tokens = tokenize(body, offset + 1);
  let pos = 0;
  const peek = () => tokens[pos];
  const isOp = (tok: Token, v: string) => tok.t === 'op' && tok.v === v;
  const describe = (tok: Token): string =>
    tok.t === 'end'
      ? 'the end of the condition'
      : tok.t === 'op'
        ? `"${tok.v}"`
        : tok.t === 'call'
          ? `${tok.v}()`
          : 'a value';

  const parseOr = (): ConditionNode => {
    let left = parseAnd();
    while (isOp(peek(), '||')) {
      pos++;
      left = { kind: 'or', left, right: parseAnd() };
    }
    return left;
  };
  const parseAnd = (): ConditionNode => {
    let left = parseUnary();
    while (isOp(peek(), '&&')) {
      pos++;
      left = { kind: 'and', left, right: parseUnary() };
    }
    return left;
  };
  const parseUnary = (): ConditionNode => {
    const tok = peek();
    if (isOp(tok, '!')) {
      pos++;
      if (peek().t === 'operand') {
        throw new ConditionSyntaxError(
          '! applies to a whole comparison: write !(… == …) or use !=',
          peek().col,
        );
      }
      return { kind: 'not', operand: parseUnary() };
    }
    if (isOp(tok, '(')) {
      pos++;
      const inner = parseOr();
      if (!isOp(peek(), ')')) {
        throw new ConditionSyntaxError(
          `expected ")" but found ${describe(peek())}`,
          peek().col,
        );
      }
      pos++;
      return inner;
    }
    if (tok.t === 'call') {
      pos++;
      return { kind: 'call', name: tok.v, column: tok.col };
    }
    if (tok.t === 'operand') {
      pos++;
      const opTok = peek();
      if (!(isOp(opTok, '==') || isOp(opTok, '!='))) {
        throw new ConditionSyntaxError(
          `a value is not a condition on its own: compare it with == or != (found ${describe(opTok)})`,
          opTok.col,
        );
      }
      pos++;
      const rightTok = peek();
      if (rightTok.t !== 'operand') {
        throw new ConditionSyntaxError(
          `expected a value after ${(opTok as { v: string }).v} but found ${describe(rightTok)}`,
          rightTok.col,
        );
      }
      pos++;
      const node: ConditionNode = {
        kind: 'compare',
        op: (opTok as { v: '==' | '!=' }).v,
        left: tok.v,
        right: rightTok.v,
      };
      checkStatusLiteral(node.left, node.right);
      checkStatusLiteral(node.right, node.left);
      return node;
    }
    throw new ConditionSyntaxError(
      `expected a comparison, success(), failure(), always(), "!" or "(" but found ${describe(tok)}`,
      tok.col,
    );
  };

  const tree = parseOr();
  if (peek().t !== 'end') {
    throw new ConditionSyntaxError(
      `unexpected ${describe(peek())}: join conditions with && or ||`,
      peek().col,
    );
  }
  return tree;
}

/** `steps.x.status == 'compelted'` can never be true: refuse the typo. */
function checkStatusLiteral(
  side: ConditionOperand,
  other: ConditionOperand,
): void {
  if (side.kind !== 'step' || other.kind !== 'literal') return;
  if (!(STEP_STATUSES as readonly string[]).includes(other.value)) {
    throw new ConditionSyntaxError(
      `"${other.value}" is not a step status: use ${STEP_STATUSES.map((s) => `'${s}'`).join(', ')}`,
      other.column,
    );
  }
}

/** Every variable and step id an expression reads (deduplicated, in order). */
export function conditionRefs(node: ConditionNode): {
  variables: { name: string; column: number }[];
  steps: { id: string; column: number }[];
} {
  const variables: { name: string; column: number }[] = [];
  const steps: { id: string; column: number }[] = [];
  const seenVar = new Set<string>();
  const seenStep = new Set<string>();
  const operand = (o: ConditionOperand) => {
    if (o.kind === 'var' && !seenVar.has(o.name)) {
      seenVar.add(o.name);
      variables.push({ name: o.name, column: o.column });
    }
    if (o.kind === 'step' && !seenStep.has(o.id)) {
      seenStep.add(o.id);
      steps.push({ id: o.id, column: o.column });
    }
  };
  const walk = (n: ConditionNode): void => {
    if (n.kind === 'and' || n.kind === 'or') {
      walk(n.left);
      walk(n.right);
    } else if (n.kind === 'not') walk(n.operand);
    else if (n.kind === 'compare') {
      operand(n.left);
      operand(n.right);
    }
  };
  walk(node);
  return { variables, steps };
}

/** What an expression is evaluated against. */
export interface ConditionContext {
  /** Status of the step just before this one; undefined = there is none. */
  previous?: string;
  /** A step's status by id; undefined = no such step. */
  stepStatus(id: string): string | undefined;
  /** A variable's value; undefined = not defined. */
  variable(name: string): unknown;
}

export interface ConditionResult {
  value: boolean;
  /** What the expression read, for the audit trail: `REGION=us-east-1`. */
  bindings: string[];
}

/**
 * Evaluate a parsed expression. Throws `ConditionEvalError` for a variable or
 * step the context does not have: an unresolvable condition never runs the
 * step and never skips it silently.
 */
export function evaluateCondition(
  node: ConditionNode,
  ctx: ConditionContext,
): ConditionResult {
  const bindings: string[] = [];
  const bound = new Set<string>();
  const bind = (text: string) => {
    if (!bound.has(text)) {
      bound.add(text);
      bindings.push(text);
    }
  };
  const operandValue = (o: ConditionOperand): string => {
    if (o.kind === 'literal') return o.value;
    if (o.kind === 'var') {
      const v = ctx.variable(o.name);
      if (v === undefined || v === null) {
        throw new ConditionEvalError(
          `variable ${o.name} is not defined: add it to variables: or pass --var ${o.name}=<value>`,
          o.column,
        );
      }
      const s = String(v);
      bind(`${o.name}=${s}`);
      return s;
    }
    const status = ctx.stepStatus(o.id);
    if (status === undefined) {
      throw new ConditionEvalError(`no step with id "${o.id}"`, o.column);
    }
    bind(`steps.${o.id}.status=${status}`);
    return status;
  };
  const evalNode = (n: ConditionNode): boolean => {
    switch (n.kind) {
      case 'and':
        // Both sides always evaluate: an undefined name on the right is an
        // error even when the left is false.
        return [evalNode(n.left), evalNode(n.right)].every(Boolean);
      case 'or':
        return [evalNode(n.left), evalNode(n.right)].some(Boolean);
      case 'not':
        return !evalNode(n.operand);
      case 'call':
        if (n.name === 'always') return true;
        bind(`previous=${ctx.previous ?? 'none'}`);
        if (n.name === 'success')
          return ctx.previous === undefined || ctx.previous === 'completed';
        return ctx.previous === 'failed';
      case 'compare': {
        const l = operandValue(n.left);
        const r = operandValue(n.right);
        return n.op === '==' ? l === r : l !== r;
      }
    }
  };
  const value = evalNode(node);
  return { value, bindings };
}

/** `if: <expr>` plus what it read: the reason recorded on a skipped step. */
export function conditionSkipReason(
  expr: string,
  result: ConditionResult,
): string {
  return result.bindings.length > 0
    ? `if: ${expr.trim()} (${result.bindings.join(', ')})`
    : `if: ${expr.trim()}`;
}

/**
 * The manuals' wording for a step's conditions, without the per-format icon:
 * `if:` as `Condition: …` (as every manual has always shown it) and
 * `ask_if:` as `Ask first: … — skip the step if not`. `resolve` substitutes
 * `${VAR}` in the `ask_if:` text where the format resolves variables.
 */
export function conditionManualTexts(
  step: { if?: string; ask_if?: string },
  resolve: (text: string) => string = (text) => text,
): { condition?: string; ask?: string } {
  return {
    ...(step.if ? { condition: `Condition: ${step.if}` } : {}),
    ...(step.ask_if
      ? { ask: `Ask first: ${resolve(step.ask_if)} — skip the step if not` }
      : {}),
  };
}
