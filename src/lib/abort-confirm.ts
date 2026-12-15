/**
 * Abort confirmation at the run's action bars.
 *
 * A single letter at a bar fires on press, and the wait after `[y]` trains
 * the operator to press keys ("any key: stop waiting"): the key after the one
 * that ended the wait lands on the bar. When that key was `q`, the run was
 * gone with no prompt and no undo. So a single-letter abort (`q`, or `a` in a
 * rollback) only asks: `Abort this run? [y/N]`. A typed word (`quit`,
 * `abort`) needs Enter on a terminal, so it is deliberate and acts at once.
 * Ctrl+C (save + abort) is not affected.
 */

/** What an abort ends: the whole run, or the rollback being walked. */
export type AbortTarget = 'run' | 'rollback';

/** The keys that abort from a bar on their own (single letters). */
const SINGLE_KEY_ABORTS = new Set(['q', 'a']);

/**
 * True when `choice` (already trimmed + lowercased) is a single-letter abort
 * that must be confirmed. The caller has already decided that `choice`
 * aborts here (`isQuitHere`); this only decides whether to ask first.
 */
export function abortNeedsConfirm(choice: string): boolean {
  return SINGLE_KEY_ABORTS.has(choice);
}

/** The question asked before a single-letter abort. Default: No. */
export function abortPrompt(target: AbortTarget): string {
  return `Abort this ${target}? [y/N]: `;
}

/**
 * The answer to `abortPrompt`: only `y` / `yes` aborts. Enter, `n` and any
 * other key keep the run where it was.
 */
export function abortConfirmed(answer: string): boolean {
  const a = answer.trim().toLowerCase();
  return a === 'y' || a === 'yes';
}

/** Printed when the operator declines: nothing changed. */
export function abortDeclinedMessage(target: AbortTarget): string {
  return target === 'rollback'
    ? '↩  Not aborted — the rollback goes on.'
    : '↩  Not aborted — back at the step, nothing changed.';
}

/**
 * Every printable key: at the abort prompt each one answers on press, so a
 * key other than `y` means No without needing Enter.
 */
export const ABORT_KEY_ANSWERS: ReadonlySet<string> = new Set(
  Array.from({ length: 0x7f - 0x20 }, (_, k) =>
    String.fromCharCode(0x20 + k).toLowerCase(),
  ),
);
