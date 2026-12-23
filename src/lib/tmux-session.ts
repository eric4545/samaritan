import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { SessionConfig } from '../models/operation';
import type {
  CaptureBackend,
  CaptureCheck,
  CaptureHistory,
  PaneOwner,
} from './capture-backend';
import type { PaneState } from './pane-enter-guard';
import { readFileFrom } from './read-file-from';
import { listUnresolvedVars, resolveVars } from './variable-resolver';

export function isLocalSession(config: SessionConfig | undefined): boolean {
  return !config?.host;
}

/**
 * Normalize a command before it is pasted into a pane:
 *
 * - CRLF / lone CR → LF. tmux `paste-buffer` rewrites every LF to CR, so a
 *   stray `\r` (e.g. from a CRLF variable value) arrives as `\r\r`: readline
 *   renders a blank line after each line AND a `\` continuation now escapes
 *   the CR instead of the newline — the block splits into separate commands.
 * - Trailing newlines are stripped: a YAML `|` block always ends in `\n`, and
 *   in a shell without bracketed paste that final newline is an Enter — the
 *   `[p]` contract is that the operator presses Enter, never samaritan.
 */
export function normalizePasteText(command: string): string {
  return command.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

/**
 * This process's own paste buffer. Per process: buffers are shared by the
 * whole tmux server, so with one name two runs pasting at the same moment
 * could each paste the other's command.
 */
export const PASTE_BUFFER = `samaritan-send-${process.pid}`;

/**
 * Build the two tmux calls used to paste a command into a pane.
 *
 * `load-buffer -` reads the WHOLE command (embedded newlines included) from
 * stdin, never from argv: tmux treats a `;` that ends an argument as its own
 * command separator, so `set-buffer -- 'find … -exec ls {} \;'` stored
 * `… {} ;` (and `echo hi;` lost its `;`), and an argument over ~16 KB fails
 * with "command too long". `paste-buffer`
 * uses `-p` so tmux wraps the paste in bracketed-paste markers: a multi-line
 * command lands at the prompt as ONE atomic block and does NOT execute
 * (bracketed paste suppresses the intermediate newlines' Enter behavior),
 * matching the sidecar `[p]` contract — the operator reviews then runs it. `-d`
 * deletes samaritan's own buffer afterwards so operator buffers are untouched.
 */
export function buildPasteBufferArgs(
  target: string,
  command: string,
): { loadArgs: string[]; input: string; pasteArgs: string[] } {
  return {
    loadArgs: ['load-buffer', '-b', PASTE_BUFFER, '-'],
    input: normalizePasteText(command),
    pasteArgs: ['paste-buffer', '-d', '-p', '-b', PASTE_BUFFER, '-t', target],
  };
}

/**
 * Paste a command into a tmux pane WITHOUT executing it (no Enter), via a named
 * paste buffer so the operator's own buffers are untouched. Used by the sidecar
 * `[p]` action — the operator reviews the command at their prompt and presses
 * Enter themselves. Never throws: false when tmux is unavailable or the pane is
 * gone, so the caller never says "pasted" when nothing was.
 */
function pasteBufferTo(target: string, command: string): boolean {
  try {
    const { loadArgs, input, pasteArgs } = buildPasteBufferArgs(
      target,
      command,
    );
    if (spawnSync('tmux', loadArgs, { input }).status !== 0) return false;
    if (spawnSync('tmux', pasteArgs).status === 0) return true;
    // Not pasted, so `-d` did not delete it: leave no buffer behind.
    spawnSync('tmux', ['delete-buffer', '-b', PASTE_BUFFER]);
    return false;
  } catch {
    return false;
  }
}

/**
 * `send-keys -l` argv that types `text` exactly as written. Without `-l` a
 * command that is also a key name (`Up`) is pressed, not typed; a final `;`
 * is tmux's command separator unless it is escaped.
 */
export function buildSendTextArgs(target: string, text: string): string[] {
  const literal = text.endsWith(';') ? `${text.slice(0, -1)}\\;` : text;
  return ['send-keys', '-t', target, '-l', '--', literal];
}

/** Scrollback depth for the screen fallback when the pipe slice is lost. */
const PANE_HISTORY_LINES = 2000;

/**
 * Capture the rendered screen of a tmux pane as clean text — `-p` prints to
 * stdout, `-J` joins wrapped lines and trims trailing whitespace, and the
 * absence of `-e` means NO escape sequences are emitted. Returns undefined when
 * tmux is unavailable or the target is gone. Used for the auto-captured verify
 * evidence so the report shows readable output instead of the raw pipe-pane
 * byte stream (ANSI/cursor-move/redraw noise).
 */
export function capturePaneScreen(
  target: string,
  historyLines?: number,
): string | undefined {
  try {
    const result = spawnSync('tmux', [
      'capture-pane',
      '-p',
      '-J',
      // -S -N: include N lines of scrollback above the visible screen.
      ...(historyLines ? ['-S', `-${historyLines}`] : []),
      '-t',
      target,
    ]);
    if (result.status !== 0) return undefined;
    return result.stdout?.toString('utf-8');
  } catch {
    return undefined;
  }
}

/**
 * Read the line the pane's cursor is on — the shell prompt (plus anything typed
 * after it) once a command has finished. No escape sequences. Returns
 * undefined when tmux is unavailable or the target is gone.
 */
export function capturePaneCursorLine(target: string): string | undefined {
  return readPaneState(target)?.cursorLine;
}

// `|`-separated (tmux renders a tab as `_`); the free-text program name goes
// LAST so a `|` inside it can't shift the numeric fields.
const PANE_STATE_FORMAT = [
  '#{pane_id}',
  '#{pane_dead}',
  '#{pane_in_mode}',
  '#{pane_synchronized}',
  '#{pane_input_off}',
  '#{cursor_x}',
  '#{cursor_y}',
  '#{history_size}',
  '#{pane_current_command}',
].join('|');

/**
 * Read the pane state the `[y]` Enter guard checks (`pane-enter-guard.ts`):
 * the flags + cursor, then the visible screen, of which the cursor's row is
 * kept. ONE tmux call for both: it is polled every 150ms while a command
 * runs, and output printed between two calls would pair a cursor position
 * with another row. Undefined when tmux or the pane is gone.
 */
export function readPaneState(target: string): PaneState | undefined {
  try {
    const r = spawnSync('tmux', [
      'display-message',
      '-p',
      '-t',
      target,
      PANE_STATE_FORMAT,
      ';',
      'capture-pane',
      '-p',
      '-t',
      target,
    ]);
    if (r.status !== 0) return undefined;
    const [raw = '', ...screen] = (r.stdout?.toString('utf-8') ?? '').split(
      '\n',
    );
    const f = raw.split('|');
    if (f.length < 9 || !f[0].startsWith('%')) return undefined;
    const [x, y, hist] = [f[5], f[6], f[7]].map((n) => Number.parseInt(n, 10));
    if (![x, y, hist].every(Number.isInteger)) return undefined;
    return {
      paneId: f[0],
      dead: f[1] === '1',
      inMode: f[2] === '1',
      synchronized: f[3] === '1',
      inputOff: f[4] === '1',
      currentCommand: f.slice(8).join('|'),
      cursorX: x,
      cursorY: y,
      historySize: hist,
      cursorLine: screen[y] ?? '',
    };
  } catch {
    return undefined;
  }
}

/** Press Enter in exactly this pane (by stable `%id`). True when tmux took it. */
export function sendEnterTo(paneId: string): boolean {
  try {
    return spawnSync('tmux', ['send-keys', '-t', paneId, 'Enter']).status === 0;
  } catch {
    return false;
  }
}

/**
 * Validate that a tmux target string (e.g. "mysession:0.0" or "%12") refers to
 * an existing pane. Returns true when the target resolves, false otherwise.
 * Never throws — a bad target simply returns false.
 */
export function validateTmuxTarget(target: string): boolean {
  // Guard explicitly: tmux falls back to the current/first pane for an empty
  // target, and display-message exits 0 even for unknown targets when a
  // server is running — list-panes is the only form that reliably errors.
  if (!target.trim()) return false;
  try {
    const result = spawnSync('tmux', ['list-panes', '-t', target], {
      stdio: 'pipe',
    });
    return result.status === 0;
  } catch {
    return false;
  }
}

export interface TmuxPaneInfo {
  /** Unique pane id, e.g. "%3" — stable even when windows are reordered */
  id: string;
  /** Positional target, e.g. "mysession:0.1" — shifts when panes close */
  target: string;
  /**
   * The name the picker shows: `session:windowName.pane` when the window was
   * named on purpose (`rename-window`, `new-window -n`), else the positional
   * target — an auto-renamed window's name follows its running program, so
   * it would change under the operator's eyes.
   */
  name: string;
  /** Command currently running in the pane, e.g. "zsh" */
  currentCommand: string;
  title: string;
  /** True when this is the pane samaritan itself is running in */
  isSelf: boolean;
}

/** The pane fields `paneDisplayName` builds a name from. */
export interface PaneNameParts {
  session: string;
  windowIndex: string;
  windowName: string;
  /** tmux's `automatic-rename` window option: "1" = name follows the program. */
  autoRename: string;
  paneIndex: string;
}

/**
 * Field separator for `list-panes -F`. NOT a TAB: tmux 3.4 renders control
 * characters in format output as `_` (in `list-panes` as in
 * `display-message`), so a TAB-split row never parsed and the picker always
 * fell back to "type a target". ASCII, so a non-UTF-8 locale keeps it.
 */
export const PANE_FIELD_SEP = '|~|';

/** The `#{...}` fields `parsePaneNameParts` reads. */
const PANE_NAME_FORMAT = [
  '#{session_name}',
  '#{window_index}',
  '#{window_name}',
  '#{automatic-rename}',
  '#{pane_index}',
].join(PANE_FIELD_SEP);

/**
 * `session:windowName.pane` for an explicitly named window, else the
 * positional `session:index.pane`. A name tmux could not resolve back to one
 * window (empty, or holding the `:`/`.` target separators) also falls back.
 */
export function paneDisplayName(p: PaneNameParts): string {
  const positional = `${p.session}:${p.windowIndex}.${p.paneIndex}`;
  const named =
    p.autoRename === '0' &&
    p.windowName.trim() !== '' &&
    !/[:.]/.test(p.windowName);
  return named ? `${p.session}:${p.windowName}.${p.paneIndex}` : positional;
}

function parsePaneNameParts(fields: string[]): PaneNameParts {
  const [
    session = '',
    windowIndex = '',
    windowName = '',
    autoRename = '',
    paneIndex = '',
  ] = fields;
  return { session, windowIndex, windowName, autoRename, paneIndex };
}

/**
 * Parse `list-panes -a -F LIST_PANES_FORMAT` output (`PANE_FIELD_SEP`-
 * separated; the pane title comes last, so a separator inside it stays in
 * the title). Malformed rows
 * (e.g. a partial line from `list-panes` racing a server teardown) are
 * dropped so every pane has an id and a target.
 */
export function parsePaneList(
  stdout: string,
  selfPane: string | undefined,
): TmuxPaneInfo[] {
  return stdout
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [id = '', currentCommand = '', ...rest] =
        line.split(PANE_FIELD_SEP);
      const parts = parsePaneNameParts(rest.slice(0, 5));
      const title = rest.slice(5).join(PANE_FIELD_SEP);
      const target =
        parts.session && parts.windowIndex && parts.paneIndex
          ? `${parts.session}:${parts.windowIndex}.${parts.paneIndex}`
          : '';
      return {
        id,
        target,
        name: target ? paneDisplayName(parts) : '',
        currentCommand,
        title,
        isSelf: id === selfPane,
      };
    })
    .filter((pane) => Boolean(pane.id) && Boolean(pane.target));
}

const LIST_PANES_FORMAT = [
  '#{pane_id}',
  '#{pane_current_command}',
  PANE_NAME_FORMAT,
  '#{pane_title}',
].join(PANE_FIELD_SEP);

/**
 * List all panes across all tmux sessions so the operator can pick one by
 * number instead of typing a target. Returns [] when tmux is unavailable or
 * no server is running — never throws. Call it again right before using a
 * pick: the list is a snapshot.
 */
export function listTmuxPanes(): TmuxPaneInfo[] {
  try {
    const result = spawnSync(
      'tmux',
      ['list-panes', '-a', '-F', LIST_PANES_FORMAT],
      { stdio: 'pipe' },
    );
    if (result.status !== 0) return [];
    return parsePaneList(
      result.stdout?.toString() ?? '',
      process.env.TMUX_PANE,
    );
  } catch {
    return [];
  }
}

/**
 * The live picker name of one pane (`paneDisplayName`), undefined when gone.
 * One `list-panes` row parser for both, so the picker and messages agree.
 */
export function paneNameOf(target: string): string | undefined {
  const id = paneFormat(target, '#{pane_id}');
  if (!id) return undefined;
  return listTmuxPanes().find((p) => p.id === id)?.name;
}

export class TmuxSession implements CaptureBackend {
  private sessionId: string;
  private tmuxName: string;
  private owned: boolean;
  private paneMap: Map<string, string> = new Map();
  /** Per-entry tmux sessions this run created: session key -> tmux name. */
  private ownSessions: Map<string, string> = new Map();
  /** Per-entry tmux sessions that are the operator's. */
  private borrowedSessions: Set<string> = new Set();

  /**
   * @param owned true when samaritan created this tmux session (teardown kills
   *   it); false when it adopted an operator's existing session of the same
   *   name (teardown only closes samaritan's capture pipes — never kills).
   */
  constructor(sessionId: string, tmuxName: string, owned = true) {
    this.sessionId = sessionId;
    this.tmuxName = tmuxName;
    this.owned = owned;
  }

  /** Record a per-entry tmux session this run created (teardown kills it). */
  registerOwnSession(sessionName: string, tmuxName: string): void {
    this.ownSessions.set(sessionName, tmuxName);
  }

  /** Record an operator's session this run uses (teardown only lets it go). */
  registerBorrowedSession(tmuxName: string): void {
    this.borrowedSessions.add(tmuxName);
  }

  /** True when samaritan created the tmux session (and will kill it). */
  isOwned(): boolean {
    return this.owned;
  }

  /**
   * Pane for a session name. An unregistered name (a step with no `session:`
   * and no `run.default_session`) falls back to the FIRST declared session's
   * pane — never a bare `<tmux>:0.0`, which in a reused operator session could
   * be an unrelated window (and does not exist under `base-index 1`).
   */
  paneFor(sessionName: string): string {
    // Never a positional `:0.0`: with `base-index 1` it does not exist.
    const pane =
      this.paneMap.get(sessionName) ?? this.paneMap.values().next().value;
    return pane ?? `${this.tmuxName}:`;
  }

  getPipeFilePath(sessionName: string): string {
    // Sanitize both parts: the path is embedded in a shell command via pipe-pane
    return capturePipeFile(
      `${sanitizeSessionName(this.sessionId)}-${sanitizeSessionName(sessionName)}`,
    );
  }

  send(sessionName: string, command: string, sendEnter = true): void {
    const pane = this.paneFor(sessionName);
    // Enter on its own, and only when the text was typed: never a bare Enter.
    const typed = spawnSync('tmux', buildSendTextArgs(pane, command));
    if (sendEnter && typed.status === 0)
      spawnSync('tmux', ['send-keys', '-t', pane, 'Enter']);
  }

  /** Paste a command into the pane without executing it (no Enter). */
  pasteCommand(sessionName: string, command: string): boolean {
    return pasteBufferTo(this.paneFor(sessionName), command);
  }

  /** Capture the pane's rendered screen as clean text (no escape sequences). */
  captureScreen(sessionName: string): string | undefined {
    return capturePaneScreen(this.paneFor(sessionName));
  }

  /** The pane's current cursor line (the prompt once a command finished). */
  promptLine(sessionName: string): string | undefined {
    const pane = this.paneFor(sessionName);
    return capturePaneCursorLine(pane);
  }

  /** Pane state for the `[y]` Enter guard. */
  paneState(sessionName: string): PaneState | undefined {
    return readPaneState(this.paneFor(sessionName));
  }

  /** Press Enter in the given pane id (the guard has already checked it). */
  sendEnter(_sessionName: string, paneId: string): boolean {
    return sendEnterTo(paneId);
  }

  hasTarget(sessionName: string): boolean {
    return this.paneMap.has(sessionName);
  }

  currentOffset(sessionName: string): number {
    try {
      return statSync(this.getPipeFilePath(sessionName)).size;
    } catch {
      return 0;
    }
  }

  readOutput(sessionName: string, fromOffset: number): string {
    try {
      return readFileFrom(
        this.getPipeFilePath(sessionName),
        fromOffset,
      ).toString('utf-8');
    } catch {
      return '';
    }
  }

  /** The pane's live name (`samaritan-<id>:web.0`), not its bare id. */
  describeTarget(sessionName: string): string {
    const pane = this.paneMap.get(sessionName);
    return pane
      ? `tmux pane ${paneNameOf(pane) ?? pane}`
      : `tmux session ${this.tmuxName}`;
  }

  async waitForPrompt(
    sessionName: string,
    timeoutMs: number,
    promptPattern?: string,
    idleThresholdMs = 0,
  ): Promise<'done' | 'timeout' | 'idle'> {
    const pane = this.paneFor(sessionName);
    const deadline = Date.now() + timeoutMs;
    const re = new RegExp(promptPattern ?? '\\$\\s*$', 'm');
    const pollMs = 200;

    let lastSize = idleThresholdMs > 0 ? this.currentOffset(sessionName) : 0;
    let lastChangeTime = Date.now();

    while (Date.now() < deadline) {
      const result = spawnSync('tmux', ['capture-pane', '-p', '-t', pane]);
      const output = result.stdout?.toString() ?? '';
      if (re.test(output)) return 'done';

      if (idleThresholdMs > 0) {
        const size = this.currentOffset(sessionName);
        if (size !== lastSize) {
          lastSize = size;
          lastChangeTime = Date.now();
        } else if (Date.now() - lastChangeTime >= idleThresholdMs) {
          return 'idle';
        }
      }

      await sleep(pollMs);
    }
    return 'timeout';
  }

  registerPane(sessionName: string, paneTarget: string): void {
    this.paneMap.set(sessionName, paneTarget);
  }

  getPaneMap(): ReadonlyMap<string, string> {
    return this.paneMap;
  }

  teardown(): void {
    try {
      if (this.owned) {
        killTmuxSession(this.tmuxName);
      } else {
        for (const tmuxName of this.ownSessions.values())
          killTmuxSession(tmuxName);
        for (const tmuxName of this.borrowedSessions)
          spawnSync('tmux', ['set-option', '-u', '-t', tmuxName, PID_OPTION], {
            stdio: 'ignore',
          });
        // Adopted operator session: close only samaritan's pipes (pipe-pane
        // with no command), leaving every window, pane and scrollback alive.
        for (const [name, pane] of this.paneMap) {
          if (this.ownSessions.has(name)) continue;
          spawnSync('tmux', ['pipe-pane', '-t', pane], { stdio: 'ignore' });
        }
      }
    } catch {
      // session may already be gone
    }
    for (const name of this.paneMap.keys()) {
      try {
        unlinkSync(this.getPipeFilePath(name));
      } catch {
        // best effort
      }
    }
  }
}

function killTmuxSession(tmuxName: string): void {
  spawnSync('tmux', ['kill-session', '-t', `=${tmuxName}`], {
    stdio: 'ignore',
  });
}

/** Read a tmux format string for a pane; undefined when tmux/the pane is gone. */
function paneFormat(target: string, format: string): string | undefined {
  // An empty `-t` means tmux's CURRENT pane, never "no pane".
  if (!target.trim()) return undefined;
  try {
    // While any tmux server runs, `display-message -t <unknown target>` exits
    // 0 with every field empty. Ask for the pane id too and treat an empty id
    // as "no such pane"; otherwise the empty result became the target of the
    // next call (`-t ''` = current pane), so a missing pane resolved to some
    // other session's pane, and ensureCapture re-attached our pipe there.
    const r = spawnSync('tmux', [
      'display-message',
      '-p',
      '-t',
      target,
      `#{pane_id}${PANE_FIELD_SEP}${format}`,
    ]);
    if (r.status !== 0) return undefined;
    const out = r.stdout?.toString('utf-8').trim() ?? '';
    const sep = out.indexOf(PANE_FIELD_SEP);
    if (sep <= 0) return undefined;
    return out.slice(sep + PANE_FIELD_SEP.length).trim();
  } catch {
    return undefined;
  }
}

/** True while `pid` is a running process (EPERM = alive, owned by another user). */
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/**
 * The file a `pipe-pane` capture appends pane output to. Like the owner
 * markers below it lives in a private per-user directory
 * (`~/.samaritan/pipes`, mode 0700), never the shared temp dir: `cat >>`
 * creates it with the default umask (usually world-readable), and the pane
 * output can hold secrets; a predictable name there also invites a planted
 * symlink that would redirect the append. `name` must already be sanitized.
 */
export function capturePipeFile(name: string): string {
  const dir = join(homedir(), '.samaritan', 'pipes');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `samaritan-${name}.pipe`);
}

/**
 * Quote `path` for the `sh -c` command tmux runs for `pipe-pane`: single
 * quotes, with any embedded `'` closed, escaped and reopened, so a home or
 * temp dir containing spaces or quotes stays one word.
 */
function shellQuotePath(path: string): string {
  return `'${path.replace(/'/g, `'\\''`)}'`;
}

/**
 * The marker file recording which samaritan capture owns a pane's single
 * `pipe-pane` slot. It lives in a private per-user directory
 * (`~/.samaritan/panes`, mode 0700) — never the shared, world-writable temp
 * dir, where a predictable name invites a planted symlink. The key is the tmux
 * server's socket plus the stable pane id (`%3`): pane ids restart at `%0` on
 * every server, so the id alone would collide across servers.
 */
export function paneOwnerFile(paneKey: string): string {
  const dir = join(homedir(), '.samaritan', 'panes');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return join(dir, `${sanitizeSessionName(paneKey)}.owner`);
}

/** `<tmux socket>#<pane id>` — the pane's identity across tmux servers. */
function paneKeyOf(target: string): string | undefined {
  const key = paneFormat(target, '#{socket_path}#{pane_id}');
  return key?.includes('%') ? key : undefined;
}

/** Read a pane's owner marker (by `paneKeyOf`); undefined when absent/unreadable. */
export function readPaneOwner(paneKey: string): PaneOwner | undefined {
  try {
    const owner = JSON.parse(readFileSync(paneOwnerFile(paneKey), 'utf-8'));
    return typeof owner?.captureId === 'string' &&
      typeof owner?.pid === 'number'
      ? owner
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * TmuxPaneCapture — attach samaritan's capture pipe to an operator-owned pane.
 *
 * The operator pane is NEVER killed; teardown() only closes the pipe and
 * removes the temp file. Per-step `session:` routing is ignored in attach mode
 * (all reads come from the single attached pane).
 *
 * tmux allows ONE `pipe-pane` per pane, so a second samaritan run attached to
 * the same pane silently replaces ours. Ownership is recorded in a per-pane
 * marker (`paneOwnerFile`, private per-user dir), so `ensureCapture()` can tell the pipe was taken
 * (or closed) and re-attach, and `teardown()` never closes another run's pipe.
 */
export class TmuxPaneCapture implements CaptureBackend {
  private target: string;
  private pipeFile: string;
  private captureId: string;
  private paneId: string | undefined;
  private paneKey: string | undefined;

  constructor(captureId: string, target: string) {
    this.target = target;
    this.captureId = captureId;
    this.pipeFile = capturePipeFile(
      `${sanitizeSessionName(captureId)}-attached`,
    );
  }

  /** The file this capture's `pipe-pane` appends the pane output to. */
  getPipeFilePath(): string {
    return this.pipeFile;
  }

  /**
   * Start piping the pane output to our temp file and record ownership.
   * No `-o` flag: any existing pipe on the pane is replaced so attach is
   * deterministic (`-o` would silently skip opening when a pipe exists).
   * Returns the live samaritan run that owned the pane before, if any, so the
   * caller can warn that it is taking the pane over.
   */
  attach(): { previousOwner?: PaneOwner } {
    const key = this.ownerKey();
    const previous = key ? readPaneOwner(key) : undefined;
    const previousOwner =
      previous &&
      previous.captureId !== this.captureId &&
      isProcessAlive(previous.pid)
        ? previous
        : undefined;
    spawnSync('tmux', [
      'pipe-pane',
      '-t',
      this.pane(),
      `cat >> ${shellQuotePath(this.pipeFile)}`,
    ]);
    if (key) {
      const owner: PaneOwner = {
        captureId: this.captureId,
        pid: process.pid,
        since: new Date().toISOString(),
      };
      try {
        writeFileSync(paneOwnerFile(key), JSON.stringify(owner), {
          mode: 0o600,
        });
      } catch {
        // best effort — without the marker we just can't detect a takeover
      }
    }
    return previousOwner ? { previousOwner } : {};
  }

  /**
   * Make sure our pipe still feeds this pane's output. When the pane's pipe
   * was closed (`#{pane_pipe}` = 0) or another samaritan run's marker replaced
   * ours, re-attach and report who had it — output produced while detached is
   * NOT in our pipe file. `unavailable` when tmux or the pane is gone.
   */
  ensureCapture(_sessionName: string): CaptureCheck {
    const pipe = paneFormat(this.pane(), '#{pane_pipe}');
    if (pipe === undefined) return { status: 'unavailable' };
    const key = this.ownerKey();
    const owner = key ? readPaneOwner(key) : undefined;
    const takenBy =
      owner && owner.captureId !== this.captureId ? owner : undefined;
    if (pipe === '1' && !takenBy) return { status: 'ok' };
    this.attach();
    return takenBy
      ? { status: 'reattached', takenBy }
      : { status: 'reattached' };
  }

  /**
   * The pane's stable id (`%3`). Unlike a positional target (`work:0.1`) it
   * never shifts to another pane when the window's panes are renumbered, so
   * it is what a session saves for `resume`. Undefined when tmux is gone.
   */
  resolvePaneId(): string | undefined {
    this.paneId ??= paneFormat(this.target, '#{pane_id}');
    return this.paneId;
  }

  /**
   * What every tmux call addresses: the pane id once resolved. The
   * positional target only names the pane at construction time — after an
   * earlier pane in the window closes, `work:0.1` is a DIFFERENT pane (it was
   * samaritan's own in a real-tmux repro, so [p] pasted into samaritan).
   */
  private pane(): string {
    return this.resolvePaneId() ?? this.target;
  }

  /** The owner-marker key for this pane (`paneKeyOf`), resolved once. */
  private ownerKey(): string | undefined {
    this.paneKey ??= paneKeyOf(this.pane());
    return this.paneKey;
  }

  /** Whether this capture still owns the pane's pipe (or nobody recorded one). */
  private ownsPane(): boolean {
    const key = this.ownerKey();
    if (!key) return true;
    const owner = readPaneOwner(key);
    return !owner || owner.captureId === this.captureId;
  }

  /** Always true — single capture target; session name is ignored. */
  hasTarget(_sessionName: string): boolean {
    return true;
  }

  currentOffset(_sessionName: string): number {
    try {
      return statSync(this.pipeFile).size;
    } catch {
      return 0;
    }
  }

  readOutput(_sessionName: string, fromOffset: number): string {
    try {
      return readFileFrom(this.pipeFile, fromOffset).toString('utf-8');
    } catch {
      return '';
    }
  }

  /** The pane's live name (`paneNameOf`), so it stays right after renumbering. */
  describeTarget(_sessionName: string): string {
    return `tmux pane ${paneNameOf(this.pane()) ?? this.target}`;
  }

  /** Paste a command into the attached pane without executing it (no Enter). */
  pasteCommand(_sessionName: string, command: string): boolean {
    return pasteBufferTo(this.pane(), command);
  }

  /** Capture the attached pane's rendered screen as clean text. */
  captureScreen(_sessionName: string): string | undefined {
    return capturePaneScreen(this.pane());
  }

  /** The attached pane's cursor line (the prompt once a command finished). */
  promptLine(_sessionName: string): string | undefined {
    return capturePaneCursorLine(this.pane());
  }

  /** Pane state for the `[y]` Enter guard. */
  paneState(_sessionName: string): PaneState | undefined {
    return readPaneState(this.pane());
  }

  /** Press Enter in the given pane id (the guard has already checked it). */
  sendEnter(_sessionName: string, paneId: string): boolean {
    return sendEnterTo(paneId);
  }

  /** Scrollback + screen of the attached pane, plus its first row's absolute line. */
  captureHistory(_sessionName: string): CaptureHistory | undefined {
    const text = capturePaneScreen(this.pane(), PANE_HISTORY_LINES);
    if (text === undefined) return undefined;
    let baseLine = 0;
    const size = paneFormat(this.pane(), '#{history_size}');
    if (size !== undefined) {
      const hs = Number.parseInt(size, 10);
      if (Number.isInteger(hs)) baseLine = Math.max(0, hs - PANE_HISTORY_LINES);
    }
    return { text, baseLine };
  }

  /**
   * Close the pipe and remove the temp file — but only close the pipe while
   * we still own it: another samaritan run that took the pane over keeps its
   * capture. NEVER kills the tmux session — the pane belongs to the operator.
   */
  teardown(): void {
    if (this.ownsPane()) {
      // Close the pipe by running pipe-pane without a command argument
      try {
        spawnSync('tmux', ['pipe-pane', '-t', this.pane()]);
      } catch {
        // best effort
      }
      const key = this.ownerKey();
      if (key) {
        try {
          unlinkSync(paneOwnerFile(key));
        } catch {
          // best effort
        }
      }
    }
    try {
      if (existsSync(this.pipeFile)) {
        unlinkSync(this.pipeFile);
      }
    } catch {
      // best effort
    }
  }
}

export function sanitizeSessionName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * What a freshly opened pane ends with once its shell (or the ssh login) is
 * ready: `$`, `#` (root), `%` (zsh), `>` or `❯`. Only for the bootstrap wait,
 * where it is a shortcut: any other prompt is recognised by holding still
 * (`freshPaneStatus`).
 */
export const BOOTSTRAP_PROMPT_PATTERN = '[$#%>❯]\\s*$';

/** A login question ssh (or a PAM module) asks before there is a shell. */
const LOGIN_QUESTION =
  /(pass(word|phrase|code)|verification code|one-time|otp|yes\/no).*[:?]\s*$/i;

/** How long the cursor row must hold still before it counts. */
const PROMPT_SETTLE_MS = 150;
/** The same for a row that is not a known prompt (`➜`, `λ`, a custom PS1). */
const UNKNOWN_PROMPT_SETTLE_MS = { local: 400, ssh: 1500 };

/**
 * What a freshly opened pane is waiting for, from its cursor row (text left
 * of the cursor, so a right-hand prompt does not hide the real one):
 * `ready` = a shell prompt, `question` = a login prompt the operator has to
 * answer, undefined = not there yet. A row that matches no known prompt but
 * holds still is one too: such shells used to wait out the whole timeout.
 */
export function freshPaneStatus(
  now: Pick<PaneState, 'cursorLine' | 'cursorX'>,
  stillMs: number,
  opts: { ssh: boolean; promptPattern?: string },
): 'ready' | 'question' | undefined {
  const row = now.cursorLine.slice(0, now.cursorX);
  if (!row.trim() || stillMs < PROMPT_SETTLE_MS) return undefined;
  if (LOGIN_QUESTION.test(row)) return 'question';
  if (new RegExp(opts.promptPattern ?? BOOTSTRAP_PROMPT_PATTERN).test(row))
    return 'ready';
  const settle = UNKNOWN_PROMPT_SETTLE_MS[opts.ssh ? 'ssh' : 'local'];
  return stillMs >= settle ? 'ready' : undefined;
}

/** Poll a fresh pane until `freshPaneStatus` settles, at most `timeoutMs`. */
async function waitForFreshPane(
  pane: string,
  opts: { ssh: boolean; promptPattern?: string },
  timeoutMs = 10_000,
): Promise<'ready' | 'question' | 'timeout'> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  let since = Date.now();
  while (Date.now() < deadline) {
    const now = readPaneState(pane);
    if (now) {
      const key = `${now.historySize}:${now.cursorY}:${now.cursorX}:${now.cursorLine}`;
      if (key !== last) {
        last = key;
        since = Date.now();
      }
      const status = freshPaneStatus(now, Date.now() - since, opts);
      if (status) return status;
    }
    await sleep(75);
  }
  return 'timeout';
}

/** Create a tmux object detached and return the id of its first pane (`%3`). */
function createPane(args: string[]): string | undefined {
  const r = spawnSync('tmux', [...args, '-P', '-F', '#{pane_id}']);
  const id = r.status === 0 ? r.stdout?.toString('utf-8').trim() : '';
  return id?.startsWith('%') ? id : undefined;
}

/**
 * Default tmux session name: unique per run so concurrent runs never collide.
 */
const DEFAULT_TMUX_SESSION_TEMPLATE = 'samaritan-${SESSION_ID}';

export interface TmuxSessionNameContext {
  sessionId: string;
  /** Target environment name, e.g. `staging` — exposed as `${ENV}`. */
  env: string;
  operationId: string;
}

/**
 * `${VAR}` names in a `run.tmux_session` template that neither the run's
 * variables nor the run-scoped built-ins (SESSION_ID / ENV / OPERATION_ID)
 * define. Lets `run`/`resume` fail fast — before creating a session record —
 * and `validate` warn per environment.
 */
export function listUnresolvedTmuxSessionVars(
  template: string | undefined,
  vars: Record<string, any>,
): string[] {
  // The default template only uses built-ins, so it always resolves.
  if (!template) return [];
  const ctx = { sessionId: '', env: '', operationId: '' };
  return listUnresolvedVars(template, tmuxNameScope(vars, ctx));
}

/** Run-scoped built-ins for `run.tmux_session`, merged UNDER the user's vars. */
function tmuxNameScope(
  vars: Record<string, any>,
  ctx: TmuxSessionNameContext,
): Record<string, any> {
  return {
    SESSION_ID: ctx.sessionId,
    ENV: ctx.env,
    OPERATION_ID: ctx.operationId,
    ...vars,
  };
}

/**
 * Resolve the tmux session name for a run from `run.tmux_session` (default
 * `samaritan-${SESSION_ID}`). Built-ins are merged UNDER the user's variables,
 * matching every other built-in. The result is sanitized to tmux-safe
 * characters (tmux forbids `.` and `:` in session names). Throws on an
 * unresolved `${VAR}` — a wrong name could route commands to the wrong pane.
 */
export function resolveTmuxSessionName(
  template: string | undefined,
  vars: Record<string, any>,
  ctx: TmuxSessionNameContext,
): string {
  const raw = template ?? DEFAULT_TMUX_SESSION_TEMPLATE;
  let resolved: string;
  try {
    resolved = resolveVars(raw, tmuxNameScope(vars, ctx));
  } catch (err: any) {
    throw new Error(`run.tmux_session "${raw}": ${err.message}`);
  }
  const name = sanitizeSessionName(resolved.trim());
  if (!name) throw new Error(`run.tmux_session "${raw}" resolved to empty`);
  return name;
}

/** Tmux user option marking which samaritan run created a tmux session. */
const OWNER_OPTION = '@samaritan_owner';
/** Tmux user option: pid of the samaritan run using the session right now. */
const PID_OPTION = '@samaritan_pid';

function tmuxHasSession(tmuxName: string): boolean {
  try {
    return (
      spawnSync('tmux', ['has-session', '-t', `=${tmuxName}`], {
        stdio: 'ignore',
      }).status === 0
    );
  } catch {
    return false;
  }
}

function tmuxSessionOption(tmuxName: string, option: string): string {
  const r = spawnSync('tmux', ['show-options', '-t', tmuxName, '-qv', option], {
    stdio: 'pipe',
  });
  return r.status === 0 ? (r.stdout?.toString() ?? '').trim() : '';
}

function tmuxSessionOwner(tmuxName: string): string {
  return tmuxSessionOption(tmuxName, OWNER_OPTION);
}

/**
 * Why an existing tmux session must not be used, if so: it is the terminal
 * samaritan runs in (commands would be typed into samaritan), or another run
 * that is still going uses it (tmux allows one capture per pane, and two runs
 * would send commands to the same place).
 */
function sessionInUse(tmuxName: string): string | undefined {
  const pane = paneFormat(`=${tmuxName}:`, '#{pane_id}');
  if (process.env.TMUX && pane && pane === process.env.TMUX_PANE)
    return `tmux session "${tmuxName}" is the one samaritan runs in; start samaritan in another terminal tab`;
  const pid = Number(tmuxSessionOption(tmuxName, PID_OPTION));
  if (pid > 0 && pid !== process.pid && isProcessAlive(pid))
    return `tmux session "${tmuxName}" is used by another samaritan run (pid ${pid}); finish that run first, or use another session name`;
  return undefined;
}

/**
 * Parse `list-windows -F '#{window_name}<sep>#{pane_id}'` into
 * window name → active pane id. Pure for unit testing; first window wins on a
 * duplicate name (tmux's own `-t name:window` lookup is ambiguous there).
 */
export function parseWindowPanes(stdout: string): Map<string, string> {
  const windows = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const at = line.lastIndexOf(PANE_FIELD_SEP);
    if (at <= 0) continue;
    const name = line.slice(0, at);
    const pane = line.slice(at + PANE_FIELD_SEP.length).trim();
    if (pane && !windows.has(name)) windows.set(name, pane);
  }
  return windows;
}

function listWindowPanes(tmuxName: string): Map<string, string> {
  const r = spawnSync(
    'tmux',
    [
      'list-windows',
      '-t',
      `=${tmuxName}`,
      '-F',
      `#{window_name}${PANE_FIELD_SEP}#{pane_id}`,
    ],
    { stdio: 'pipe' },
  );
  return r.status === 0
    ? parseWindowPanes(r.stdout?.toString() ?? '')
    : new Map();
}

export interface BootstrapResult {
  tmux: TmuxSession;
  /**
   * True when a tmux session named exactly `tmuxName` already had a window
   * named after a key: its windows are used, not one tmux session per key.
   */
  reused: boolean;
  /** `sessions:` keys whose tmux session (or window) already existed. */
  adopted: string[];
  /** `sessions:` keys samaritan opened a new tmux session (or window) for. */
  created: string[];
  /** Adopted keys whose tmux session is not this run's: never killed. */
  kept: string[];
  /** `sessions:` key -> the tmux session to attach to for it. */
  targets: Map<string, string>;
  /**
   * Keys whose login asks the operator something (a password, a host key):
   * their `env` is NOT set, it would have been typed into that question.
   */
  waitingForLogin: string[];
}

/**
 * The tmux session name of each `sessions:` key: the key itself, or
 * `<base>-<key>` with a base (`run.tmux_session`). Two keys that
 * sanitize to the same name (`db.a`, `db_a`) get a numbered suffix, so one
 * never lands in the other's session. Same input, same names: `resume` finds
 * the sessions again.
 */
export function tmuxSessionNames(
  base: string | undefined,
  keys: string[],
): Map<string, string> {
  const names = new Map<string, string>();
  const used = new Set<string>();
  for (const key of keys) {
    const wanted = [base, sanitizeSessionName(key)].filter(Boolean).join('-');
    let name = wanted;
    for (let n = 2; used.has(name); n++) name = `${wanted}_${n}`;
    used.add(name);
    names.set(key, name);
  }
  return names;
}

/**
 * Bring up one tmux SESSION per `sessions:` key, named after the key, or
 * `<tmuxName>-<key>` when `run.tmux_session` (`tmuxName`, resolved) is set, so the operator can keep
 * each one open in its own terminal tab: no tmux window or pane to switch.
 *
 * - No such tmux session -> create it, tag it with the run's id
 *   (`@samaritan_owner`), and kill it on teardown.
 * - It already exists (the operator's own, or this run's from before an
 *   abort) -> REUSE it: samaritan never types into it (no `ssh`, it's already
 *   connected). Teardown kills it only when this run created it.
 * - A tmux session named exactly `tmuxName` has a window named after a key ->
 *   the operator prepared one session with a window per key: those windows
 *   are adopted, and a missing one is added there.
 *
 * Every pane is addressed by the id tmux returns for it, never by position
 * (`<name>:0.0` is not there under a `base-index 1` tmux.conf). Panes are
 * registered under the name as written in the YAML, which is what a step's
 * `session:` holds.
 */
export async function bootstrapSessions(
  sessionId: string,
  sessions: Record<string, SessionConfig>,
  {
    tmuxName: base,
    promptPattern,
  }: { tmuxName?: string; promptPattern?: string } = {},
): Promise<BootstrapResult> {
  // A bad `env` name fails before any pane is opened.
  for (const [name, config] of Object.entries(sessions)) {
    for (const key of Object.keys(config?.env ?? {})) {
      if (!SHELL_VAR_NAME.test(key)) {
        throw new Error(
          `env name "${key}" in session "${name}" is not a shell variable name`,
        );
      }
    }
  }
  // Without a base this only finds a run paused by an older version.
  const tmuxName = base ?? `samaritan-${sessionId}`;
  const existing: Map<string, string> = tmuxHasSession(tmuxName)
    ? listWindowPanes(tmuxName)
    : new Map();
  // Only a session prepared for this run counts, not any session that happens
  // to have the name (the one samaritan was started in, say).
  const reused = Object.keys(sessions).some((name) =>
    existing.has(sanitizeSessionName(name)),
  );
  const owned = reused && tmuxSessionOwner(tmuxName) === sessionId;
  const tmuxSession = new TmuxSession(sessionId, tmuxName, owned);
  const adopted: string[] = [];
  const created: string[] = [];
  const kept: string[] = [];
  const names = tmuxSessionNames(base, Object.keys(sessions));
  if (!reused) {
    for (const name of names.values()) {
      const problem = tmuxHasSession(name) ? sessionInUse(name) : undefined;
      if (problem) throw new Error(problem);
    }
  }
  const targets = new Map<string, string>();
  const opened: Array<{ name: string; pane: string; config: SessionConfig }> =
    [];

  for (const [name, config] of Object.entries(sessions)) {
    const windowName = sanitizeSessionName(name);
    const ownName = names.get(name) as string;
    targets.set(name, reused ? tmuxName : ownName);
    const existed = !reused && tmuxHasSession(ownName);
    const existingPane = existed
      ? paneFormat(`=${ownName}:`, '#{pane_id}')
      : existing.get(windowName);
    const isNew = existingPane === undefined;
    const paneId = isNew
      ? createPane(
          reused
            ? ['new-window', '-d', '-t', `=${tmuxName}:`, '-n', windowName]
            : ['new-session', '-d', '-s', ownName, '-n', windowName],
        )
      : existingPane;
    if (!paneId) {
      tmuxSession.teardown();
      throw new Error(`tmux could not open a pane for session "${name}"`);
    }
    if (!reused && isNew) {
      spawnSync('tmux', ['set-option', '-t', ownName, OWNER_OPTION, sessionId]);
    }
    const ours = reused
      ? owned
      : isNew || tmuxSessionOwner(ownName) === sessionId;
    if (!reused) {
      if (ours) tmuxSession.registerOwnSession(name, ownName);
      else tmuxSession.registerBorrowedSession(ownName);
      spawnSync('tmux', [
        'set-option',
        '-t',
        ownName,
        PID_OPTION,
        String(process.pid),
      ]);
    }
    if (isNew) created.push(name);
    else adopted.push(name);
    if (!isNew && !ours) kept.push(name);
    const pane = paneId;

    // Start pipe-pane capture; the pipe file name is sanitized, so no shell
    // injection. No `-o`: replace any stale pipe (left by an aborted run in a
    // reused session) so capture lands in THIS run's file.
    const pipeFile = tmuxSession.getPipeFilePath(name);
    spawnSync('tmux', [
      'pipe-pane',
      '-t',
      pane,
      `cat >> ${shellQuotePath(pipeFile)}`,
    ]);
    tmuxSession.registerPane(name, pane);

    // An adopted session or window is the operator's, already connected and set up:
    // samaritan never types into it (no `ssh`, no `env`).
    if (!isNew) continue;

    // SSH connect if host defined
    if (config.host) {
      const userAtHost = config.user
        ? `${config.user}@${config.host}`
        : config.host;
      spawnSync('tmux', [
        'send-keys',
        '-t',
        pane,
        `ssh ${userAtHost}`,
        'Enter',
      ]);
    }

    opened.push({ name, pane, config });
  }

  // Every window is open and connecting: wait for them together. One after
  // the other, the start took the sum of all logins.
  const waitingForLogin: string[] = [];
  await Promise.all(
    opened.map(async ({ name, pane, config }) => {
      const wait = { ssh: !!config.host, promptPattern };
      const env = Object.entries(config.env ?? {});
      if ((await waitForFreshPane(pane, wait)) === 'question') {
        waitingForLogin.push(name);
        return;
      }
      if (env.length === 0) return;
      // The session's `env`, set in the pane's shell (after `ssh`, so on the
      // host the steps run on).
      for (const [key, value] of env) {
        spawnSync(
          'tmux',
          buildSendTextArgs(pane, envExportLine(key, String(value))),
        );
        spawnSync('tmux', ['send-keys', '-t', pane, 'Enter']);
      }
      await waitForFreshPane(pane, wait);
    }),
  );

  return {
    tmux: tmuxSession,
    reused,
    adopted,
    created,
    kept,
    targets,
    waitingForLogin,
  };
}

const SHELL_VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * ` export NAME='value'`: the value single-quoted, so it is set literally
 * (no `$` expansion, no command substitution); a `'` inside is closed,
 * escaped and reopened. The leading space keeps the line out of shell
 * history where `HISTCONTROL` ignores space-prefixed lines.
 */
export function envExportLine(name: string, value: string): string {
  return ` export ${name}='${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * How to look at the panes of a spawned session. `tmux attach` refuses to run
 * inside tmux ("sessions should be nested with care"), which is where a
 * sidecar operator usually is: there the working commands are
 * `switch-client` (this client moves to the session) and a nested attach in a
 * split, which keeps samaritan visible beside it.
 */
export function attachHintLines(
  tmuxName: string,
  insideTmux: boolean,
): string[] {
  if (!insideTmux) return [`Attach with: tmux attach -t ${tmuxName}`];
  return [
    `Beside this pane: tmux split-window -h "TMUX= tmux attach -t ${tmuxName}"`,
    `Or switch to it:  tmux switch-client -t ${tmuxName}   (prefix + L comes back)`,
  ];
}

/**
 * How to look at every spawned session. One tmux session: `attachHintLines`.
 * Several: one `tmux attach` per session, each for its own terminal tab. That
 * command also works for an operator inside tmux, since a new terminal tab is
 * not; the split form stays as the alternative there.
 */
export function sessionHintLines(
  targets: ReadonlyMap<string, string>,
  insideTmux: boolean,
): string[] {
  const names = new Set(targets.values());
  if (names.size === 1) return attachHintLines([...names][0], insideTmux);
  const lines = ['Open each one in its own terminal tab:'];
  for (const [key, name] of targets)
    lines.push(`  ${key}: tmux attach -t ${name}`);
  if (insideTmux) {
    lines.push('Or beside this pane:');
    for (const [key, name] of targets)
      lines.push(
        `  ${key}: tmux split-window -h "TMUX= tmux attach -t ${name}"`,
      );
  }
  return lines;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
