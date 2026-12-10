import type {
  CaptureBackend,
  CaptureCheck,
  CaptureHistory,
} from './capture-backend';
import type { PaneState } from './pane-enter-guard';

/** Steps with no `session:` run under this name (`step.session ?? 'default'`). */
export const DEFAULT_SESSION = 'default';

/** What `--attach` / `resume --attach` asked for: one pane per session name. */
export interface AttachSpec {
  /** The pane for every step without a pane of its own. */
  default?: string;
  /** `name=target`: the pane for the steps with `session: name`. */
  named: Record<string, string>;
}

const SESSION_NAME_RE = /^[A-Za-z0-9_.-]+$/;

/**
 * Read the `--attach` values: `target` is the pane for every step,
 * `name=target` the pane for the steps with `session: name`. A target that
 * itself starts with `=` (tmux's exact-match prefix) is a plain target.
 * Throws on a second default, a name given twice, or an empty target.
 */
export function parseAttachSpecs(values: readonly string[]): AttachSpec {
  const spec: AttachSpec = { named: {} };
  for (const raw of values) {
    const value = raw.trim();
    const eq = value.indexOf('=');
    const name = eq > 0 ? value.slice(0, eq) : '';
    if (name && SESSION_NAME_RE.test(name)) {
      const target = value.slice(eq + 1).trim();
      if (!target)
        throw new Error(`--attach ${value}: give the pane after "${name}="`);
      if (name in spec.named)
        throw new Error(`--attach: session "${name}" is given twice`);
      spec.named[name] = target;
      continue;
    }
    if (!value) throw new Error('--attach: empty pane target');
    if (spec.default !== undefined)
      throw new Error(
        `--attach: two panes for every step ("${spec.default}", "${value}") — name one: --attach <session>=<pane>`,
      );
    spec.default = value;
  }
  return spec;
}

/**
 * One capture backend over several panes: the steps of `session: app` use the
 * pane attached for `app`, every other step the default pane. Lookup order:
 * a pane attached for the session, then the spawned `sessions:` backend when
 * it has that session, then the default pane. Each pane keeps its own pipe
 * file, so a step's offsets and reads stay on its own pane.
 */
export class PaneRouter implements CaptureBackend {
  private readonly named = new Map<string, CaptureBackend>();
  private defaultPane: CaptureBackend | undefined;

  /** `spawned`: the `sessions:` windows samaritan opened (never torn down here). */
  constructor(private readonly spawned?: CaptureBackend) {}

  /**
   * Attach `pane` for `sessionName` (`DEFAULT_SESSION` or undefined = the
   * default pane). Returns the pane it replaces, for the caller to tear down.
   */
  set(
    sessionName: string | undefined,
    pane: CaptureBackend,
  ): CaptureBackend | undefined {
    if (sessionName === undefined || sessionName === DEFAULT_SESSION) {
      const previous = this.defaultPane;
      this.defaultPane = pane;
      return previous;
    }
    const previous = this.named.get(sessionName);
    this.named.set(sessionName, pane);
    return previous;
  }

  /** The pane attached for exactly this name (not the default), if any. */
  attachedFor(sessionName: string): CaptureBackend | undefined {
    return sessionName === DEFAULT_SESSION
      ? this.defaultPane
      : this.named.get(sessionName);
  }

  /** The backend a step of `sessionName` reads from and pastes into. */
  route(sessionName: string): CaptureBackend | undefined {
    const named = this.named.get(sessionName);
    if (named) return named;
    if (this.spawned?.hasTarget(sessionName)) return this.spawned;
    return this.defaultPane;
  }

  /** The panes attached here (not the spawned ones), default first. */
  attached(): Array<{ session: string; pane: CaptureBackend }> {
    return [
      ...(this.defaultPane
        ? [{ session: DEFAULT_SESSION, pane: this.defaultPane }]
        : []),
      ...[...this.named].map(([session, pane]) => ({ session, pane })),
    ];
  }

  hasTarget(sessionName: string): boolean {
    return !!this.route(sessionName)?.hasTarget(sessionName);
  }

  currentOffset(sessionName: string): number {
    return this.route(sessionName)?.currentOffset(sessionName) ?? 0;
  }

  readOutput(sessionName: string, fromOffset: number): string {
    return this.route(sessionName)?.readOutput(sessionName, fromOffset) ?? '';
  }

  describeTarget(sessionName: string): string {
    return (
      this.route(sessionName)?.describeTarget(sessionName) ??
      `no pane for session ${sessionName}`
    );
  }

  pasteCommand(sessionName: string, command: string): void {
    this.route(sessionName)?.pasteCommand?.(sessionName, command);
  }

  paneState(sessionName: string): PaneState | undefined {
    return this.route(sessionName)?.paneState?.(sessionName);
  }

  sendEnter(sessionName: string, paneId: string): boolean {
    return !!this.route(sessionName)?.sendEnter?.(sessionName, paneId);
  }

  captureScreen(sessionName: string): string | undefined {
    return this.route(sessionName)?.captureScreen?.(sessionName);
  }

  promptLine(sessionName: string): string | undefined {
    return this.route(sessionName)?.promptLine?.(sessionName);
  }

  ensureCapture(sessionName: string): CaptureCheck {
    const pane = this.route(sessionName);
    if (!pane) return { status: 'unavailable' };
    return pane.ensureCapture?.(sessionName) ?? { status: 'ok' };
  }

  captureHistory(sessionName: string): CaptureHistory | undefined {
    return this.route(sessionName)?.captureHistory?.(sessionName);
  }

  /** Tear down the attached panes; the spawned backend is its owner's to close. */
  teardown(): void {
    for (const { pane } of this.attached()) pane.teardown();
    this.named.clear();
    this.defaultPane = undefined;
  }
}

/** The backend that actually serves `sessionName` (the router's route, else itself). */
export function paneBackendOf(
  backend: CaptureBackend | undefined,
  sessionName: string,
): CaptureBackend | undefined {
  return backend instanceof PaneRouter ? backend.route(sessionName) : backend;
}
