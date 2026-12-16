import type { CaptureBackend } from './capture-backend';
import type { PaneState } from './pane-enter-guard';
import { normalizePasteText } from './tmux-session';

/**
 * Below this length a cursor line that is only a SUFFIX of the pasted command
 * (a long command wrapped across screen rows) is not trusted: a short bare
 * prompt or output line could end the command by chance.
 */
const MIN_WRAPPED_TAIL = 16;

/**
 * A command `[p]` pasted into a pane. `[p]` never presses Enter, so until the
 * operator runs (or clears) it, the text sits on the pane's input line.
 */
export interface PendingPaste {
  backend: CaptureBackend;
  sessionName: string;
  command: string;
  /**
   * The step or rollback entry the paste was made on (`step:3`,
   * `rollback:2:0`): the same key `[y]` pins its armed Enter to.
   */
  where: string;
  /** Its name, for the "still has the paste from …" warning. */
  name: string;
  /**
   * The pane right after the paste settled. When known, "still un-run" means
   * the pane is still exactly as the paste left it, not that some later row
   * happens to end with the command's last line.
   */
  landed?: PaneState;
}

/**
 * Whether the pane's cursor line still holds the pasted command, i.e. it was
 * never run. Once it runs, the cursor moves on to its output or a fresh prompt;
 * once cleared (Ctrl+U / Ctrl+C), the line is a bare prompt again.
 *
 * Compares the command's LAST line, since a multi-line bracketed paste leaves
 * the cursor after it. A long line wraps, so the cursor row can hold only its
 * tail: a long enough suffix counts too. Unknown cursor line → false (never
 * block on what cannot be read).
 */
export function pasteStillOnInputLine(
  cursorLine: string | undefined,
  command: string,
): boolean {
  const cursor = cursorLine?.trimEnd();
  const last = normalizePasteText(command).split('\n').pop()?.trimEnd();
  if (!cursor || !last) return false;
  if (cursor.endsWith(last)) return true;
  return cursor.length >= MIN_WRAPPED_TAIL && last.endsWith(cursor);
}

/**
 * Whether the pane is still exactly as the paste left it: the paste landed on
 * the input line, and the cursor is on the same absolute row of the same pane,
 * with the same text, in front of the same program. Matching the cursor line
 * by its END alone false-locked: once the command ran, any output row (a
 * `\r` progress line, a `top` process row) that ended with the paste's last
 * line (`done`, `top`) read as "still un-run" for as long as it stayed there.
 * Enter moves the cursor to a new row; Ctrl+U or an edit changes the text.
 * Either way the paste is no longer pending.
 */
export function pasteUnchangedSinceLanding(
  landed: PaneState | undefined,
  now: PaneState | undefined,
  command: string,
): boolean {
  if (!landed || !now) return false;
  if (!pasteStillOnInputLine(landed.cursorLine, command)) return false;
  return (
    now.paneId === landed.paneId &&
    !now.dead &&
    now.currentCommand === landed.currentCommand &&
    now.historySize + now.cursorY === landed.historySize + landed.cursorY &&
    now.cursorLine === landed.cursorLine
  );
}

/** The paste when it is still un-run on its pane, else undefined. */
export function unrunPaste(
  paste: PendingPaste | undefined,
): PendingPaste | undefined {
  if (!paste?.backend.hasTarget(paste.sessionName)) return undefined;
  const { backend, sessionName, command, landed } = paste;
  if (landed && backend.paneState) {
    const now = backend.paneState(sessionName);
    return pasteUnchangedSinceLanding(landed, now, command) ? paste : undefined;
  }
  // No snapshot (a backend without pane state): the cursor line alone.
  const cursor = backend.promptLine?.(sessionName);
  return pasteStillOnInputLine(cursor, command) ? paste : undefined;
}

/** One-line preview of a pasted command for warnings. */
export function pastePreview(command: string, max = 60): string {
  const flat = normalizePasteText(command).replace(/\s*\n\s*/g, ' ⏎ ');
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
