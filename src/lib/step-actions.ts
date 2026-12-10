/**
 * Which step action keys the run loop's action bar SHOWS, and which it tucks
 * behind `?`. Every key keeps working whether shown or not — this only decides
 * the hint line, so muscle memory never breaks.
 *
 * Shown: the keys of the usual sidecar flow (`[!]` or `[p]` → `[y]` → `↵`,
 * `[v]`), skip, rollback, `[t]` while no pane is attached (attaching is the
 * first thing to do then) and `[e]` while required evidence is missing. The
 * bar is ordered by what comes next (see `stepActionHints`). Everything else
 * (copy, note, evidence, back, jump, global rollback, `q` stop, and `[t]` to
 * swap an attached pane) is listed by `?`.
 */

export interface KeyHint {
  key: string;
  label: string;
}

export interface StepActionContext {
  /** `--mode sidecar` (the default). */
  sidecar: boolean;
  /** A `[p]` paste from this step is armed for `[y]`. */
  armed: boolean;
  /** The step has something runnable (command or `bash <script>`). */
  hasCommand: boolean;
  hasExpect: boolean;
  /** A tmux pane is attached for this step's session. */
  paneAttached: boolean;
  /**
   * `[!]` can paste and press the guarded Enter on this pane (sidecar, a
   * command, a pane that supports both writes). Optional: absent = no.
   */
  canRun?: boolean;
  /** Evidence already captured on this step (`[x]` can remove it). */
  hasEvidence: boolean;
  /**
   * `evidence.required` and nothing captured yet: `[e]` moves into the bar,
   * since ↵ will refuse until it is used. Optional: absent = not required.
   */
  evidenceMissing?: boolean;
  canGoBack: boolean;
  canJump: boolean;
  hasGlobalRollback: boolean;
  /**
   * This step's command already ran from samaritan (`[!]`/`[y]` finished)
   * or its verify passed: the next thing is `↵`, so the bar leads with it
   * and offers the command again as `! run again` / `p paste again`.
   * Optional: absent = not yet.
   */
  ran?: boolean;
  /**
   * The bar of a rollback entry (`[r]`, nearest-upstream or `[g]` walks the
   * same loop as forward steps): there is no rollback of a rollback, and
   * `q` aborts the rollback, not the run. Optional: absent = forward step.
   */
  inRollback?: boolean;
}

export const MORE_KEY: KeyHint = { key: '?', label: 'more' };

export function stepActionHints(ctx: StepActionContext): {
  primary: KeyHint[];
  more: KeyHint[];
} {
  const when = (cond: boolean, hint: KeyHint): KeyHint[] =>
    cond ? [hint] : [];
  // At most five buttons, led by the one the operator most likely presses
  // next: a pending paste (`y`), the command not run yet (`!`, else `p`, else
  // `t` to attach a pane), required evidence (`↵` would refuse), else `↵`.
  // Once the command ran it comes back behind `↵`/`v` as "run again".
  // Everything else is one `?` away and works unshown.
  const fresh = !ctx.ran || ctx.armed;
  const hasPaste = ctx.sidecar && ctx.hasCommand;
  const canRun = ctx.sidecar && !ctx.armed && !!ctx.canRun;
  const pasteIsTheRun = hasPaste && ctx.paneAttached && !canRun && !ctx.armed;
  const attachFirst = ctx.sidecar && !ctx.paneAttached;
  const next: KeyHint[] =
    ctx.armed && ctx.sidecar
      ? [{ key: 'y', label: 'run it' }]
      : !fresh
        ? []
        : canRun
          ? [{ key: '!', label: 'paste + run' }]
          : pasteIsTheRun
            ? [{ key: 'p', label: 'paste' }]
            : attachFirst
              ? [{ key: 't', label: 'attach pane' }]
              : [];
  const again: KeyHint[] = fresh
    ? []
    : canRun
      ? [{ key: '!', label: 'run again' }]
      : pasteIsTheRun
        ? [{ key: 'p', label: 'paste again' }]
        : [];
  const primary: KeyHint[] = [
    ...next,
    ...when(!!ctx.evidenceMissing, { key: 'e', label: 'evidence' }),
    { key: '↵', label: 'done' },
    ...when(ctx.hasExpect, { key: 'v', label: 'verify' }),
    ...again,
    { key: 's', label: 'skip' },
    MORE_KEY,
  ];
  const shown = new Set(primary.map((h) => h.key));
  const more: KeyHint[] = [
    ...when(hasPaste && !shown.has('p'), { key: 'p', label: 'paste only' }),
    ...when(ctx.hasCommand, { key: 'c', label: 'copy' }),
    { key: 'n', label: 'note' },
    ...when(!ctx.evidenceMissing, { key: 'e', label: 'evidence' }),
    ...when(ctx.hasEvidence, { key: 'x', label: 'remove evidence' }),
    ...when(ctx.sidecar && !shown.has('t'), {
      key: 't',
      label: ctx.paneAttached ? 'attach another pane' : 'attach pane',
    }),
    ...when(ctx.canGoBack, { key: 'b', label: 'back' }),
    ...when(ctx.canJump, { key: 'j', label: 'jump' }),
    ...when(!ctx.inRollback, { key: 'r', label: 'rollback' }),
    ...when(ctx.hasGlobalRollback && !ctx.inRollback, {
      key: 'g',
      label: 'global rollback',
    }),
    // A rollback entry is walked as a step: the same bar, only `q` ends
    // the rollback walk instead of the run.
    ctx.inRollback ? { key: 'q', label: 'abort rollback' } : QUIT_HINT,
  ];
  return { primary, more };
}

/**
 * `q` on every forward bar (step, approval, ?): it stops the run and saves
 * it for `resume`. One name for one key — the bars said `quit`, `abort` and
 * `abort abort` before. A rollback walk's `q` is `abort rollback`.
 */
export const QUIT_HINT: KeyHint = { key: 'q', label: 'stop (resumable)' };

/**
 * Every yes/no question of the run loop, in one shape: what `y` does and what
 * `N` — also a bare Enter, the default — does. They used to read `[y/N]`,
 * `[y / n=go back]`, `[y=proceed / Enter=go back …]`, and some needed Enter.
 */
export function yesNoPrompt(question: string, yes: string, no: string): string {
  return `${question} [y = ${yes} / N = ${no}]: `;
}

/**
 * The sidecar completion flow, spelled out once per run (the first time the
 * bar offers `[p]` with a pane attached): `p → y → ↵` is not guessable from
 * the bar alone. Undefined when the flow does not apply to this step.
 */
export function sidecarFlowLegend(ctx: StepActionContext): string | undefined {
  if (!ctx.sidecar || !ctx.hasCommand || !ctx.paneAttached) return undefined;
  const verify = ctx.hasExpect ? ' and verifies it' : '';
  if (ctx.canRun)
    return `ℹ️  ! runs the command in the pane${verify}, then ↵ marks the step done. ? shows every key.`;
  return `ℹ️  p pastes the command into the pane, y runs it${verify}, then ↵ marks the step done. ? shows every key.`;
}

/**
 * The inline warning when ↵ is refused because `evidence.required` has
 * nothing yet. With a pane attached it names the one-keystroke path — the
 * output is already in the pane, so retyping it is never needed.
 */
export function evidenceGateMessage(
  paneAttached: boolean,
  wanted?: string,
): string {
  const asks = wanted ? ` (${wanted})` : '';
  return paneAttached
    ? `⚠️  This step requires evidence${asks} — press [e] then ↵ to capture the pane output, or [e] and give a file, a URL or text. [s] skips.`
    : `⚠️  This step requires evidence${asks} — press [e] and give a file, a URL or text (typed text is fine). [s] skips.`;
}

/**
 * The line above the command box in sidecar mode: where the command runs (the
 * attached pane, or your terminal). The keys are on the bar below it.
 */
export function runCommandHeader(opts: {
  /** `undefined` = no pane attached. */
  paneTarget?: string;
  script?: boolean;
  /** `[!]` (paste + guarded Enter) works on this pane. */
  canRun?: boolean;
}): string {
  const what = opts.script ? 'Run' : 'Command';
  // The bar under it names the keys; the header only says where it runs.
  if (opts.paneTarget) return `${what} → ${opts.paneTarget}`;
  return `${what} (in your terminal · [t] attaches a pane)`;
}

/**
 * Why an action key does nothing on this step, or `undefined` when the key is
 * not an unavailable action (↵, skip, rollback, free-text notes). The run loop
 * shows this and stays on the bar: a known key used to fall through to "done"
 * — `[v]` on a step without `expect` marked it complete (field report).
 */
export function unavailableKeyMessage(
  key: string,
  ctx: StepActionContext,
): string | undefined {
  const reason = ((): string | undefined => {
    switch (key) {
      case 'v':
        return ctx.hasExpect
          ? undefined
          : 'this step has no expect, so there is nothing to verify ([e] captures evidence)';
      case 'p':
        if (!ctx.sidecar)
          return '[p] pastes into a tmux pane in sidecar mode only';
        return ctx.hasCommand ? undefined : 'this step has no command to paste';
      case '!':
        if (!ctx.sidecar)
          return '[!] pastes and runs in a tmux pane in sidecar mode only';
        return ctx.hasCommand ? undefined : 'this step has no command to run';
      case 'y':
        return ctx.sidecar
          ? undefined
          : '[y] runs a [p] paste in sidecar mode only';
      case 't':
        return ctx.sidecar
          ? undefined
          : '[t] attaches a tmux pane in sidecar mode only';
      case 'c':
        return ctx.hasCommand ? undefined : 'this step has no command to copy';
      case 'x':
        return ctx.hasEvidence
          ? undefined
          : 'this step has no evidence to remove';
      case 'b':
        return ctx.canGoBack ? undefined : 'this is the first step';
      case 'j':
        return ctx.canJump ? undefined : 'this is the last step';
      case 'r':
        return ctx.inRollback
          ? 'this is a rollback entry, and a rollback has no rollback of its own'
          : undefined;
      case 'g':
        if (ctx.inRollback)
          return 'this is a rollback entry, and a rollback has no rollback of its own';
        return ctx.hasGlobalRollback
          ? undefined
          : 'this operation has no operation-level rollback';
      default:
        return undefined;
    }
  })();
  return reason
    ? `[${key}] — ${reason}. The ${ctx.inRollback ? 'entry' : 'step'} is not marked done (↵ does that).`
    : undefined;
}

/**
 * Printed after `[r]` rolled the current step back: the run stays on the step
 * (undone is not done), so say so and name the ways forward. The redo key is
 * the one the bar offers for this step.
 */
export function afterStepRollbackLine(
  stepRef: string,
  ctx: StepActionContext,
): string {
  const redo =
    ctx.sidecar && ctx.canRun
      ? '! runs it again'
      : ctx.sidecar && ctx.hasCommand && ctx.paneAttached
        ? 'p pastes it again'
        : '↵ marks it done';
  return `↩  Still on ${stepRef} — not done. ${redo} · s skips it · q stops the run (resumable).`;
}
