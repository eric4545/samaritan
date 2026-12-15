import type { NormalizedCommand } from './command-model';
import { BUILTIN_TOOLS, type ToolRegistry } from './tools/registry';

/*
 * Generic command helpers. Nothing here names a tool: what a tool's verbs,
 * options and outputs mean lives in its profile (`./tools/`), and rules ask
 * the `ToolRegistry` in their context.
 */

/**
 * A backup: the program's profile says so, or (any program) a word names a
 * backup or snapshot (`… > db.bak`, `cp app.conf app.conf.backup`).
 */
export function isBackup(
  cmd: NormalizedCommand,
  tools: ToolRegistry = BUILTIN_TOOLS,
): boolean {
  if (tools.isBackup(cmd)) return true;
  return [...cmd.operands, ...cmd.redirects.map((r) => r.target)].some((w) =>
    /backup|snapshot|\.bak\b/i.test(w),
  );
}

/** Shell variable names (not SAMARITAN ones) referenced in a word. */
export function shellVarsIn(
  word: string,
  declared: ReadonlySet<string>,
): string[] {
  const names: string[] = [];
  for (const m of word.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    if (!declared.has(m[1])) names.push(m[1]);
  }
  return names;
}

/** Writes stdout to a file (`> out`, `>> out`, `1> out`, `&> out`). */
/**
 * `trap '<handler>' <signal>…` split into its handler text and signals;
 * undefined for any other command, a reset (`trap - EXIT`) or a trap that
 * names no signal. `trap --` is already dropped by the command model.
 */
export function trapParts(
  cmd: NormalizedCommand,
): { handler: string; signals: string[] } | undefined {
  if (cmd.executable !== 'trap') return undefined;
  const [handler, ...signals] = cmd.operands;
  if (handler === undefined || handler === '-' || signals.length === 0) {
    return undefined;
  }
  return { handler, signals };
}

export const redirectsStdout = (cmd: NormalizedCommand): boolean =>
  cmd.redirects.some((r) => /^(1?>>?|&>>?|>\|)$/.test(r.op));

/** Last path component, without quotes. */
export function baseName(path: string): string {
  const clean = path.replace(/^["']|["']$/g, '');
  return clean.slice(clean.lastIndexOf('/') + 1);
}

/** `kubectl delete`, `aws rds delete-db-instance`: program + action, no values. */
export function describeCommand(
  cmd: NormalizedCommand,
  tools: ToolRegistry = BUILTIN_TOOLS,
): string {
  const words = cmd.operands
    .slice(0, tools.verbDepth(cmd))
    .filter((w) => !w.includes('$') && !w.includes('…'));
  return [cmd.executable, ...words].join(' ');
}

/** Does `cmd` mention any of `ids` (as an option value or a word)? */
export function mentionsAny(cmd: NormalizedCommand, ids: string[]): boolean {
  const words = [
    ...cmd.operands,
    ...cmd.options.map((o) => o.value ?? ''),
    ...cmd.redirects.map((r) => r.target),
  ];
  return ids.some((id) => words.some((w) => w === id || w.includes(id)));
}

/** Levenshtein distance, for "did you mean" suggestions. */
export function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(
        dp[j] + 1,
        dp[j - 1] + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = tmp;
    }
  }
  return dp[b.length];
}

/**
 * Does `path` match a file glob? `*` and `?` stay inside one path component,
 * `**` spans components. A glob without `/` is matched against the last
 * component only (`*.key` matches `/etc/ssl/web.key`). Case is ignored.
 */
export function globMatches(glob: string, path: string): boolean {
  const clean = path.replace(/^["']|["']$/g, '');
  const target = glob.includes('/') ? clean : baseName(clean);
  return globRegExp(glob).test(target);
}

/** Globs come from a handful of config lists: compile each once. */
const GLOB_CACHE = new Map<string, RegExp>();

function globRegExp(glob: string): RegExp {
  let re = GLOB_CACHE.get(glob);
  if (!re) {
    const body = glob
      .split('**/')
      .map((part) =>
        part
          .split('**')
          .map((piece) =>
            piece
              .replace(/[.+^${}()|[\]\\]/g, '\\$&')
              .replace(/\*/g, '[^/]*')
              .replace(/\?/g, '[^/]'),
          )
          .join('.*'),
      )
      .join('(?:.*/)?');
    re = new RegExp(`^${body}$`, 'i');
    GLOB_CACHE.set(glob, re);
  }
  return re;
}
