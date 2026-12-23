# Running an operation

Driving an operation interactively: sidecar mode, the action bar, verification, sessions and resume.

## Sidecar mode (default)

**Sidecar** is the default run mode (`-m sidecar`). Samaritan acts as your copilot: it displays each step's resolved command, *you* run it yourself in your own terminal, and samaritan validates `step.expect` **only when you press `[v]`**. No commands are ever sent automatically.

```bash
# Default — sidecar mode
samaritan run deployment.yaml --env staging

# Attach to an existing tmux pane so [v] can read its output
samaritan run deployment.yaml --env staging --attach mysession:0.0

# Mid-flight: press [t] at any step to attach a pane
```

Pressing `[t]` fires immediately (no Enter needed) and shows a numbered picker of all existing tmux panes — pick one by number or name, or type a raw target (`mysession:deploy.0`, `%3`). Samaritan's own pane is marked `(this pane — samaritan)`:

```
    Available tmux panes:
      1) work:deploy.0  zsh  (%3)
      2) work:deploy.1  node  (%4)  (this pane — samaritan)
      3) work:2.0  bash  (%7)
    Select pane [number, name or target · r=refresh · Enter=cancel]:
```

- **Named targets.** A window you named (`tmux rename-window deploy`, `new-window -n deploy`) is listed as `session:windowName.pane`. A window tmux names after its running program (`automatic-rename`) keeps the index form (`work:2.0`), because that name changes whenever the program does.
- **Live list.** Your answer is checked against the panes as they are when you press Enter, not the list printed earlier. A number picks the pane by its stable id (`%3`), so a pane that tmux renumbered in the meantime is still the one you picked. If that pane has closed, samaritan says so and prints the current list. `r` re-lists without picking.
- **Pinned for the whole run.** Once attached, every paste, capture and `[y]` Enter goes to that pane id. Closing another pane in the window renumbers the panes, but samaritan keeps using the same pane. Messages show the pane's current name.

**How sidecar attach works:**

| Scenario | What happens |
|---|---|
| `sessions:` defined in YAML | Samaritan bootstraps (or [reuses](#tmux-session-name-and-reuse)) a tmux session, `samaritan-<id>` unless `run.tmux_session` names it, with one window per entry, named after it, and prints how to look at it (see below) |
| `--attach <target>` flag | Samaritan attaches a pipe-pane capture to your existing pane without touching your session |
| No sessions, no `--attach` | Prompt-only mode; `[v]` will indicate that you need `[t]` to attach a pane first |

**Caveats:**
- **Looking at spawned `sessions:`.** Outside tmux, samaritan prints `tmux attach -t samaritan-<id>`. Inside tmux that command is refused by tmux itself (`sessions should be nested with care`), so samaritan prints the two that work there:
  - `tmux split-window -h "TMUX= tmux attach -t samaritan-<id>"` opens the session in a split beside samaritan.
  - `tmux switch-client -t samaritan-<id>` moves your client to it; `prefix` + `L` comes back.
- **Several sessions.** Each `sessions:` entry is its own window (`samaritan-<id>:web`, `samaritan-<id>:db`). A step's `session:` decides which pane its `[p]`, `[y]` and `[v]` use, and the paste message names that pane. Panes are found by their tmux id, so `base-index` / `pane-base-index` set to 1 in your `tmux.conf` does not matter, and a session name may hold characters such as `.` (the window is then named with `_`).
- `--attach` mode uses a **single capture target** for all steps. It takes precedence over `sessions:`: the named sessions are **not** spawned, per-step `session:` routing is ignored, and every step's `[v]`/`[p]` uses the attached pane. Samaritan prints a one-line notice when the operation declares `sessions:`. Press `[t]` to point a step at a different pane (the new pane is used from then on). `resume` keeps the same precedence: it re-attaches the saved pane and does not spawn `sessions:`. To get one pane per named session, run without `--attach` and samaritan spawns them.
- tmux allows **one** `pipe-pane` per pane, so attaching replaces any existing pipe on it. Run one samaritan per pane. If a second run attaches to the same pane anyway:
  - it warns at attach (`This pane was captured by samaritan session <id> (pid N)`)
  - the first run notices at its next step or `[v]`/`[e]`, prints `Capture pipe on … was taken over by …`, and re-attaches
  - a verify whose pipe missed part of the step reads the pane scrollback instead of reporting `missing:` for output that is on screen: from the line `[p]` pasted the command on, or, when the command was typed rather than pasted, from its last echo (which may include an earlier attempt)
  - a run only closes the pipe on exit while it still owns it, so one run exiting never cuts the other's capture
- `[v]` with nothing captured since the step began prints a hint to run the command in the pane first.
- After `[p]`, `[v]` judges only output from that paste on, so output left by an earlier attempt of the same step (a retry, or a resumed run from another day) cannot trip a check such as `not_contains`. A new step or a `[t]` pane switch starts without a paste.
- `samaritan` **never kills** your session on exit — only the temporary capture pipe and temp file are cleaned up.

**Step display in sidecar:**
- `type: automatic` steps: Command is displayed prominently.
- `type: manual` steps: Same prompt loop as always.
- The command of either type is written to the audit log as `command_displayed` (not `command_sent`). The report renders it as `**Command (run by operator)**`, with `⏎ Enter sent from samaritan` when `[y]` ran it, or as `**Command (shown, step skipped)**` on a step you skipped.
- Each step is resolved with its `variants.<env>` overrides before it is shown, so the command, instruction, `[p]` paste and `[v]` verify match `generate manual --env <env>` exactly.
- **Script-only steps** (`script:` with no inline `command`): the run loop shows `Script: <path>`, embeds the script file's content, and displays the `bash <path>` invocation to run. `[c] copy` and `[p] send to pane` operate on that `bash <path>` invocation.
- Both types offer `[v] verify` (when `expect` is defined), `[t] attach pane`, and `[p] send to pane` (when the step has a command **or a `script`** and a pane is attached).

## Execution flow (spawn-own sessions)

```
samaritan run deployment-with-sessions.yaml --env production
  1. Creates a tmux session (samaritan-<id>, or run.tmux_session) — or reuses
     an existing one with that name
  2. Bootstraps one window per named session, named after it (local or SSH)
  3. Starts pipe-pane background capture on every pane
  4. Launches the interactive TUI in the current terminal
  5. Writes all events to /tmp/samaritan-<id>.jsonl
```

In iTerm2, panes open as native vertical splits automatically. In any other terminal with tmux, panes are split inside the current window.

## Interactive prompts

At each step, SAMARITAN pauses and shows the step details, then prompts based on step type.

Each step heading uses the **same number as the single-environment manual** (`generate manual --env <name>`), followed by the step's position in the run. Below the heading you get the parent section (for a sub-step) and what comes next:

```
[Step 10.2 · 34/46] MANUAL: review-upload-and-record-backup
    Section  : Step 10: upload-and-backup
    Next     : Step 10.3: verify-backup (12 remaining)
```

- `Step 10.2` is the number in `generate manual --env <name>`: sub-steps are dotted (`10.1`, `10.2`, `10.2.1`). It is not the letter scheme (`10a`, `10b1`) that the multi-environment manual uses.
- `34/46` is progress only: the 34th of the 46 steps this run visits (parents and sub-steps all count). It is never a step number. `[b]` back, `[j]` jump, `--from-step`, every message, `samaritan sessions` and `report.md` use `10.2`.
- `remaining` counts the steps still to visit. Steps that `when:` excludes for this environment are not counted.


| Step type / mode | Prompt | Keys |
|---|---|---|
| `automatic` in **sidecar** | `Command — [!] pastes and runs it in <pane> ([p] pastes only):` (pane attached) or `Run this command in your terminal ([t] attaches a pane for [p]/[v]):` | Bar: `!`=paste + run, `y`=run it (after `p`), `Enter`=done, `p`=paste, `v`=verify, `t`=attach (no pane yet), `s`=skip, `r`=rollback, `?`=more. Under `?`: `c`=copy, `n`=note, `e`=evidence, `x`=remove evidence, `t`=attach another pane, `b`=back, `j`=jump, `g`=global rollback, `q`/`abort`=quit (`q` asks `Abort this run? [y/N]` first) |
| `automatic` (tmux-backed, non-sidecar) | `▶  Send to tmux?` | `Enter`=send, `s`=skip, `r`=rollback, `g`=global rollback, `q`=quit (asks first) |
| `automatic` (prompt-only, non-sidecar) | `▶  Execute?` | `Enter`=confirm, `s`=skip, `r`=rollback, `g`=global rollback, `q`=quit (asks first) |
| `manual` | `✋ Mark done` | Same compact bar: `Enter`/notes=confirm, `v`=verify, `p`/`y`/`t` (sidecar), `s`=skip, `r`=rollback, `?`=more (`n`=note, `e`=evidence, `b`=back, `j`=jump, `g`=global rollback, `q`/`abort`=quit; `q` asks first) |
| `approval` | `approve↵ · reject↵ (stops the run)` | `approve`+`Enter`, `reject`+`Enter`, `e`=evidence, `n`=note, `r`+`Enter`=rollback, `g`+`Enter`=global rollback, `s`=skip (only with `approval.allow_skip: true`), `q`=quit (asks first; `abort`+`Enter` does not). See [Approval steps](#approval-steps) |

**The step bar is compact.** It shows the keys of the usual flow (`[!]` → `↵`, or `[p]` → `[y]` → `↵` to look before it runs, and `[v]`), plus `[s]`, `[r]` and `[?] more`. `[t]` is shown while no pane is attached, and `[e]` while a step's required evidence is missing. The first time the bar offers `[p]` with a pane attached, one line spells the flow out: `ℹ️  Flow: p pastes the command into the pane → y runs it (verify follows) → ↵ marks the step done. ? lists more keys.` `?` prints the rest once (copy, note, evidence, back, jump, global rollback, abort…). **Every key works whether it is shown or not**, so `n`, `e`, `b` and `j` need no `?` first.

`g`=global rollback is only offered when the operation declares a top-level `rollback:` block. It runs the consolidated recovery (see [Group per-step rollbacks into the global rollback](./rollback.md#group-per-step-rollbacks-into-the-global-rollback-aggregate_step_rollbacks)) and then aborts.

After the last step, when anything can be rolled back, the run shows **All steps done** with `↵ finish · r roll back a step · g global rollback`, so finishing the final step never takes rollback away.

The global-rollback confirmation asks `[y/N]`. On a TTY it is answered with a single key, without Enter.

Two guards keep a stray Enter from completing a step on a TTY:

- **Keys typed after an action key in one burst are discarded.** Typing `v⏎` quickly runs `[v]` only; the Enter does not mark the step done.
- **A second `↵` within 400 ms of one that was acted on, with no other key in between, is ignored**, with `↩ Enter ignored: pressed twice within 400 ms`. The Enter that submits a typed answer (notes, a `confirm:` result, an override reason, an evidence description) counts too. A double press on the step you just finished, or one extra Enter while finishing a typed answer, never completes the step that opened next. Press `↵` again to confirm.

## Approval steps

A `type: approval` step is a gate, and a gate that cannot tell never passes:

- **`approve`** (type the word, then Enter) completes the step and the run
  goes on. With `evidence: { required: true }` it waits for `[e]` first.
- **`reject`** stops the run. Nothing after the step runs. The report says
  `Stopped at Step N: … — approval rejected`, the step's outcome is
  `⛔ rejected — run stopped`, and the session is saved: `samaritan resume`
  asks for the approval again.
- **`s` skip** works only on a step that allows it, `approval: { allow_skip:
  true }`; the report shows it skipped, never approved. Without it, `s` is
  refused.
- **Anything else** (a bare Enter, a typo) is not a decision: the bar asks
  again.
- **`r` / `g`** (then Enter) roll back and come back to the same approval:
  it is still undecided, so the run does not move past it. `r` needs Enter
  here so that `reject` can be typed.

A `type: approval` entry in a rollback is the same gate: `approve`
continues the rollback; `reject` stops the run.

Before each step, samaritan prints `Expected: <criteria>` up front (e.g. `Expected: contains: Running, does not contain: CrashLoopBackOff`) so you know what `[v]` will check before you run anything.

## Verify output: checklist, highlighting, and the line-number gutter

Pressing `[v]` runs **every** check in `step.expect` (no short-circuit on the first failure) and renders a PASS/FAIL header, a per-check checklist, and the captured output — on **both** pass and fail:

```
    ✅ PASS
    ✅ contains: Running
    ✅ does not contain: CrashLoopBackOff
    ✅ does not contain: Error
    ✅ at least 1 line(s) (2 lines, expected ≥ 1)
  ╭─ output (tail) ────────────────────────────────────────╮
  │ 1  │ NAME           READY   STATUS    RESTARTS   AGE   │
  │ 2 →│ web-server-0   1/1     Running   0          45s   │
  ╰───────────────────────────────────────────────────────╯
```

- **Checklist** — one line per check (`✅`/`❌`), in the same order as `Expected:`. Numeric/count checks show their computed value inline, e.g. `found "2", need ≥ 3` or `2 lines, expected ≥ 1`.
- **Highlighted output** — the captured output (tail of the last 12 lines by default, or full output after `[m]`) is shown with:
  - **green + inverse** around the text that satisfied a passing `contains` / `any_line_contains` / `matches` / `any_line_matches` check
  - **red** around the offending text that violated a failing `not_contains` / `no_line_contains` / `no_line_matches` check
  - `missing: <expected>` for failing checks whose expected text isn't present in the output at all
- **Line-number gutter** — each line of the output block is prefixed with its absolute line number (accounting for tail truncation) and a `→` arrow on any line containing a highlight, e.g. ` 2 →│ web-server-0   1/1   Running   0   45s`. This makes it easy to see exactly which line satisfied (or violated) a check.

On **FAIL**, a single-key menu follows:

```
    ❌ FAIL
    ❌ contains: Running
    ❌ does not contain: CrashLoopBackOff
  ╭─ output (tail) ──────────────────────────────────────────────╮
  │ 1  │ NAME           READY   STATUS             RESTARTS   AGE │
  │ 2 →│ web-server-0   0/1     CrashLoopBackOff   3          2m  │
  │ 3  │ missing: Running                                         │
  ╰─────────────────────────────────────────────────────────────╯
⚠️  Assertion failed. [y=re-run / o=override with reason / r=rollback / c=copy command / m=more / v=re-verify / Enter=back to step]:
```

Each choice fires on a single key press (no Enter needed).

- `y` — **re-run** (sidecar, with a pane attached): paste the step's command into the pane again, press the same guarded Enter as `[y]` run it, wait for the command to finish, and verify again. Use it when the check waits on a state change — for example a rollout that still reports fewer ready replicas than desired. It is one key instead of Enter → `[p]` → `[y]`. Each run is its own `send_to_pane` + `enter_sent` audit event. If the paste can't be armed (the command isn't at the cursor) or Enter is refused, nothing is run and you're back on the step bar. For a resource that takes minutes, prefer a command that waits by itself (for example `kubectl rollout status deployment/web-server --timeout=10m`) so one run is enough.
- `o` — record an override reason in the audit log and continue. The reason is required: Enter on an empty reason cancels (`↩  No reason given — not overridden.`) and the prompt asks again, so `o` followed by a stray Enter never accepts a failed check.
- `r` — trigger rollback
- `c` — **copy command**: copy the step's `${VAR}`-resolved command to the clipboard so you can paste and re-run it, then the menu re-renders (copy is not a terminal choice). Only shown when the step has a command.
- `m` — **more**: re-render the same captured output in full (`output (full)`, starting the gutter at line 1) instead of just the tail
- `v` — **re-verify**: re-capture the pane output and re-run all checks (useful when the command is still finishing)
- Enter — **back to the step bar**. The step is not marked done and the run goes on (`↩  Back to the step — not marked done.`). Enter never ends the run here. In the non-sidecar `automatic` mode, where a failed check can stop the whole run, that takes `q=stop the run`, then `y` at `Abort this run? [y/N]`. Enter there only reminds you of `q`.

### "Command may still be running" — a long command verified too early

After `[y]`, samaritan waits for the pane to come back to its prompt before it verifies. When the pane prints nothing for a few seconds but is **not** back at the prompt it was pasted at, the command may still be running. A polling loop such as `until …; do sleep 30; done` does this when it runs over ssh, a bastion or `docker exec`: the same program stays in front of the pane during the `sleep`. Samaritan then says so instead of `✔ Finished.`, and a failing check is not called a failure:

```
    ⏸  No output for a few seconds, but the pane is not back at its prompt — the command may still be running.
    ...
    ⏳ Command may still be running — output not final yet. [v=re-verify / o=override with reason / r=rollback / c=copy command / m=more / Enter=back to step]:
```

Wait until the pane shows the final output, then press `v`. `y=re-run` is not offered while the command runs, because a paste would go into the running program. The same title appears for a `[v]` you press yourself while the pane is not back at the prompt of this step's `[p]` paste. A prompt that shows the directory still counts as the prompt after a `cd`. A command that changes the prompt beyond that can still show the title, so it says "may". Without a `[p]` this step, samaritan cannot tell and shows `Assertion failed`. A command that waits on its own (`kubectl rollout status --timeout=10m`) avoids the question. See `examples/sidecar-long-running.yaml`.

On **PASS**, samaritan prints `✅ Verify passed. The step is not done yet: press ↵ to mark it done, or [v] to re-check.` A pass never completes the step by itself: `↵` does, and you can re-run `[v]` as often as you like.

> Verification runs against **cleaned** pane output: ANSI color codes and escape sequences are stripped and `\r`-overwrites (progress bars, `\r\n` line endings) are resolved before `expect` assertions run — so `contains`/`equals` match what you actually see on screen, even when tools colorize their output.

> **Responsive output**: command boxes and the verify output are sized to your terminal. On a narrow terminal, over-long lines are truncated with `…` so box borders stay aligned, and the captured-output tail shrinks to fit a short window. When output is piped or redirected (no TTY), rendering is unbounded and full content is preserved.

## Manual-step actions: note, evidence, verify

`manual` steps offer extra operator actions while you're working the step — they don't complete the step, so you can use any of them as many times as you like before pressing Enter to mark the step done. The bar shows the common keys; `?` lists the rest:

```
[y] run it (after [p])  ·  [↵] done  ·  [p] paste  ·  [v] verify  ·  [s] skip  ·  [r] rollback  ·  [?] more
> ?
[c] copy  ·  [n] note  ·  [e] evidence  ·  [x] remove evidence  ·  [t] attach another pane  ·  [b] back  ·  [j] jump  ·  [g] global rollback  ·  [abort] abort
```

- **`[n]` note** — record a free-text annotation (e.g. "restarted pod manually, confirmed with on-call"). Stored in the JSONL audit log as a `user_input`/`note` event and rendered as a bullet list under the step in the `--report` Markdown.
- **`[n]` note** accepts a multi-line paste as one note.
- **`[e]` evidence** — one prompt takes whatever you have. SAMARITAN works out the kind from what you give it:

  ```
      📎 Add evidence (this step asks for: screenshot)
         ↵ alone    capture pane output since step start
         Ctrl+V     the screenshot on your clipboard (or type v)
         file       drag a screenshot or file in, or type its path
         link       paste a URL (chat message, CI build, dashboard)
         text       type or paste it, several lines are fine
         Esc        cancel
      Evidence >
  ```

  | You give | Recorded as | In `report.md` |
  |---|---|---|
  | `↵` alone (a pane is attached) | `command_output`: the pane output since the step started, cleaned of colour codes. When nothing was printed since the step started (a "record the result" step that follows the step that ran the command), the pane **screen** instead | fenced code block |
  | A path to an existing file, dragged in or typed (quotes, `\ ` escapes and `~` are understood) | `screenshot` for `png`/`jpg`/`jpeg`/`webp`/`gif`, `video` for `mp4`/`webm`/`mov`, `file` for anything else. The file is **copied** to `evidence/` in the run directory, beside `report.md` | image (`![description](evidence/<file>)`) or link |
  | `↵` alone, when a screenshot or file was **copied during this step** (the prompt then says `📋 On your clipboard: the screenshot you just copied`) | that screenshot (`screenshot`) or that file, as for a path; the pane capture moves to the answer `capture` | image or link |
  | `Ctrl+V` on the empty prompt (or the answer `v`) | `screenshot`: the **image** on your clipboard, saved as `evidence/<id>-clipboard.png`. A **file** copied in Finder or a file manager is attached as that file | image |
  | A single `http://` / `https://` URL: a chat message permalink, a CI build, a dashboard | `link` | clickable link |
  | Anything else, one line or many | `text` | fenced `text` block |

  A **multi-line paste is one answer**: every line stays in the evidence, and Enter submits only once the paste is in. A path that does not exist prints `File not found` and records nothing; an empty answer with no pane records nothing. `Esc` cancels. You are then asked for an optional description, which becomes the label in the report.

  **Clipboard images.** A terminal paste carries text only, so a copied screenshot cannot arrive through the normal paste shortcut. `Ctrl+V` makes SAMARITAN fetch the image from the operating system's clipboard with a helper program:

  | Where SAMARITAN runs | Helper | Notes |
  |---|---|---|
  | macOS | `pngpaste` when installed, then the built-in `osascript`: an AppKit reader (takes PNG, or converts TIFF), then AppleScript | Nothing to install |
  | Linux, Wayland | `wl-paste` (package `wl-clipboard`) | |
  | Linux, X11 | `xclip` | |
  | A host reached over SSH | none | The clipboard is on your own computer. Save the screenshot, copy it to the host and give its path, or paste a link to it |

  When there is no image on the clipboard, or no helper, a line says why and nothing is recorded. When a helper **fails** (not allowed to run, timed out), the line quotes its own error (`No image taken: could not read the clipboard (osascript: …)`) rather than calling the clipboard empty. Some terminals bind `Ctrl+V` to their own paste; answer `v` at the prompt instead.

  **Copy, then ↵.** A Mac terminal sends nothing at all for `⌘V` when the clipboard holds an image or a copied file (there is no text to paste), so SAMARITAN looks at the clipboard itself: when a step starts, when `[e]` opens and when you press `↵`. Anything copied in between, a screenshot (`⌘⌃⇧4`) or a file (`⌘C` in Finder), is what `↵ alone` attaches, even when you copied it after opening `[e]`. It is taken once: the next `[e]` does not offer the same copy. A copy from before the step started is only mentioned (`on it now: screenshot, not a new copy`); `Ctrl+V` takes it. This works on macOS and on a Linux desktop with `wl-paste` or `xclip`; not over SSH.

  **On a Mac:**

  | What happens | Why | Do this |
  |---|---|---|
  | `⌘V` at the prompt does nothing | `⌘V` is the terminal's text paste; with only an image or a file on the clipboard it sends nothing | Press `↵`: what you copied during the step is attached. Or `Ctrl+V` (the control key), or type `v` and Enter |
  | `the clipboard holds no image` right after a screenshot | `⌘⇧4` / `⌘⇧3` save the screenshot to a file; only `⌘⌃⇧4` / `⌘⌃⇧3` copy it to the clipboard | Take it with `⌘⌃⇧4`, or drag the saved file (or its thumbnail) into the prompt |
  | You copied a file in Finder | The clipboard holds the file (and its icon) | `↵` or `Ctrl+V` attaches the file itself, not the icon |
  | `could not read the clipboard (osascript: …)` | The quoted error is from macOS | Act on it, or save the screenshot and give its path |
  | Over SSH to another host | The clipboard is on your Mac | Copy the file to the host and give its path, or paste a link |

  The old two-step answers still work: `f` asks for a path, `t` for text, `l` for a URL.

  When the step lists `evidence.types` and you record another kind (a link on a `types: [screenshot]` step), it is still recorded and still satisfies `evidence.required`; a line tells you so, and you can press `[e]` again to add the kind the step asked for.

  Attached files live in `<operation-dir>/.samaritan-runs/<session-id>/evidence/`, so the run directory can be zipped or attached to a ticket as a whole and the report's images open. A report written somewhere else (`run --report <dir>`, `report --output <file>`) links back to that directory with a relative path. To share one file instead, write the report as HTML (`run --report <dir> --report-format html`, `report --format html`): screenshots are embedded in it, see [Evidence & reports](./evidence-and-reports.md#one-file-to-share-html).
- **`[x]` remove evidence** — only offered once at least one item has been captured for the current step. Lists the step's evidence (type, description, stored path), lets you pick one by number, removes it from the session record and, for an attached file, deletes the copy in the run's `evidence/` directory (your original file is never touched). Recorded in the JSONL audit log as an `evidence_removed` event; the report omits removed items.
- **A key that does not apply never marks the step done.** `[v]` on a step without `expect`, `[p]` on a step without a command, `[x]` with no evidence, `[b]` on the first step and so on print why (`[v] — this step has no expect, so there is nothing to verify ([e] captures evidence). The step is not marked done (↵ does that).`) and keep you on the bar. Only `↵` (or typed notes) completes a step.
- **`↵` with nothing run asks first** (sidecar, pane attached). When the step (or rollback entry) has a command, nothing was pasted with `[p]`, no `[v]` passed, and the step's command does not appear in the pane output since the step started, `↵` asks `Nothing was pasted or run in <pane> since this step started. Mark done anyway? [y / n=go back]`. This catches a stray Enter that lands on the next step after a verify pass or a typed answer. A command you type into the pane yourself is echoed there, so it never asks. Other output does not count: while an earlier step's command is still printing, the question adds `The pane printed output since, but not this step's command: an earlier command may still be running.` `y` is logged (`user_input`/`done_without_run`) and shows as a ⚠️ note on the step in `report.md`.
- **`[v]` verify** — only offered when the step defines `expect`. Reads the pane output captured since the step started and asserts it against `expect` (the same `assertOutputDetailed`/`interpolateExpect` machinery `automatic` steps use), evaluating **every** check (not just the first failure) and rendering the PASS/FAIL checklist + highlighted, line-numbered output described in [Verify output: checklist, highlighting, and the line-number gutter](#verify-output-checklist-highlighting-and-the-line-number-gutter) — and, on failure, the override/rollback/`[m]` more/`[v]` re-verify/stop prompt. This is what actually checks `expect` on `manual` steps; without pressing `[v]`, a manual step's `expect` is documentation only.
  - **Auto-capture on pass (closes the `expect` ↔ `evidence` loop):** the first time a step's `[v]` verify **passes**, the verified pane output is automatically saved as a `command_output` evidence item (marked `automatic`/`validated`, `source: verify`) — so the output you checked also becomes the output recorded in the session and `--report`. The evidence is captured from the pane's **rendered screen** (`tmux capture-pane -p -J`), so it reads as clean text in the report instead of the raw terminal byte stream (no ANSI/cursor-move/redraw noise). Re-pressing `[v]` won't record duplicates. `evidence` (the record) and `expect` (the check) stay separate concepts; this just records what you verified.
- **`[r]` rollback** — previews *this step's* `rollback` entries and asks `Run this step's rollback? [y/N]` (any key other than `y` keeps you on the step), then runs it. When nothing runs (you said no, or there is no rollback anywhere) you stay on the step's bar; before, the run moved on to the next step and left this one unrun. In sidecar/manual runs it is operator-driven: each `${VAR}`-resolved command is shown, `[p]` pastes it into the attached pane, `[v]` verifies its `expect`, `↵` confirms you ran it (see [Running a rollback](./rollback.md#running-a-rollback)); a non-sidecar run with spawn-own sessions sends it via tmux. If this step has **no rollback**, it offers the **nearest upstream** step's rollback instead — following the `needs` chain if present, otherwise scanning earlier steps in document order (only completed steps are offered).
- **`[g]` global rollback** — only offered when the operation declares a top-level `rollback:` block. Previews the **consolidated** recovery — the explicit `rollback.steps` plus, when `aggregate_step_rollbacks` is on, every **completed** step's own rollback in reverse order (ordered by reverse-topological order when `needs` are present) — asks for a single-key `y` confirmation, runs it the same way as `[r]`, then aborts the operation (the session stays resumable). Use it when a failure means abandoning forward progress and unwinding what's been done so far.
- **Prerequisites (`needs`)** — before starting a step whose `needs` have not completed in this run (a dependency skipped by `[j]` jump, `--from-step` or `s`), the run says which (`⛓ This step needs: Step 1: … (skipped)`) and asks `Start anyway? [y=start without it / Enter=run Step 1: … first, then come back]`. Enter walks the prerequisite as a normal step (same pane, `[p]`/`[y]`/`[v]`, evidence) — its heading says `Next : back to Step 3: … (it needs this step)` — then the run comes back (`↪ Back at Step 3`). Several prerequisites run in the order the list names them, each one's own unmet needs first, and you are asked once. The steps in between keep their status. A prerequisite that already **completed** is never walked again, so a value it recorded stays the one it recorded; use `[b]` to re-run it on purpose. If you skip the prerequisite again, the gate asks once more: `y` starts the step without it. The report notes it on both steps (`⛓ Run first: Step 3 … needs it`, `⛓ Its needs ran first: …`, or `⚠️ Started without its needs: …`). Rollback entries work the same way within their own list.
- **`[p]` send to pane** (sidecar only) — **pastes** the step's `${VAR}`-resolved command into the attached tmux pane **without** pressing Enter, so you review it at your own prompt and run it yourself. The command is delivered via a tmux paste buffer with **bracketed paste** (`paste-buffer -p`), so a multi-line command (e.g. a heredoc script) lands as **one atomic block** at your prompt and does **not** execute line-by-line — you press Enter once yourself to run it. Only offered when the step has a command and a pane is attached (a spawn-own `sessions:` pane, or one attached via `[t]`/`--attach`); with nothing attached it tells you to `[t]` attach first, and when the pane was closed it says `Nothing pasted`. Before pasting, line endings are normalized: CRLF or a lone CR becomes LF, and trailing newlines are stripped. tmux rewrites every LF to CR when it pastes. A stray `\r`, for example from a CRLF variable value, would therefore reach the shell as a blank line after each `\` continuation and split the block into separate commands. A trailing newline would act as Enter in a shell without bracketed paste. **Multi-line commands paste straight away, with no confirmation.** They land as one un-run block because the pane's shell supports bracketed paste (on by default in bash ≥ 4.4 and zsh ≥ 5.1). Don't use `[p]` for a multi-line command in a `sh`/`dash` pane, or with bracketed paste turned off: there each line runs as it arrives. In bash, an empty row after a line that exactly fills the pane width is a readline redraw artifact. The pasted bytes are unchanged. To re-run a command during verify, just press `[p]` again, then `[v]`. Logged as a `user_input`/`send_to_pane` breadcrumb in the JSONL audit log. `[p]` itself never executes anything; `[y]` (below) is the one explicit way to have samaritan press Enter.
  - **An un-run paste is tracked.** Once the paste settles, samaritan records the pane's state (cursor row, its text, the program in front). While the pane is still exactly as the paste left it, the command has not run. Enter moves the cursor to a new row and Ctrl+U changes its text, so either one ends it. An output row that happens to end with the command's last line (a progress line ending in `done`, a `top` row) does not count as the paste:
    - `[p]` is **refused** (`Nothing pasted.`) until you run or clear it (Ctrl+U), so a new paste never lands on the end of an old one (`echo aecho b`).
    - `↵` on that step asks `Mark done anyway? [y / n=go back]`. `y` is logged (`user_input`/`paste_not_run`) and shows as a ⚠️ note on the step in `report.md`.
    - Entering a later step warns when an earlier step's paste is still on the pane's input line.
    - Rollback `p` and `↵` follow the same rules.
- **`[!]` paste + run** (sidecar only, with a pane attached) — one key for `[p]` then `[y]`: pastes the command and presses the same guarded Enter, then waits and verifies `expect`. The command is already shown in samaritan's pane, so you read it there first. It is its own key and not `y` on purpose: a `y` meant for a yes/no prompt that lands on the bar must never start a command. Use `[p]` when you want to see the command on the pane's input line before it runs. With `run.advance_on_pass: true` a PASS then completes the step, so a healthy step is one key.
- **`[y]` run it (Enter in pane)** (sidecar only, shown right after a `[p]` paste) — samaritan presses Enter in the attached pane for you, so you don't have to switch panes. It sends Enter **only while the pane is exactly as the paste left it**. Right after `[p]`, samaritan waits for the paste to finish echoing, then checks the command is sitting at the cursor (otherwise `[y]` isn't offered). When you press `[y]` it re-reads the pane and refuses with `🛑 Enter NOT sent: <reason>` if any of these changed:

  | Check | Why |
  |---|---|
  | Same pane (`#{pane_id}`), still alive | Enter must go to the pane that holds the paste |
  | Not in copy/view mode | Enter would copy a selection instead of running the command |
  | `synchronize-panes` off | Enter would reach every pane in the window |
  | Input not disabled (`select-pane -d`) | The key would be dropped |
  | Same foreground program (`#{pane_current_command}`) | Something else (`vim`, `less`, `ssh`…) took over the pane |
  | No pane output since the paste, cursor and prompt row unchanged | Nothing was typed or edited, and the command hasn't already run, so it can't run twice |

  **After Enter, samaritan waits for the command and verifies it for you.** It shows `⏳ Running… verify follows`, counting up in place (`· 1m 05s`), with `no output for 12s` once the command goes quiet. Once the pane is back at the bare prompt it showed before the paste and output has been quiet for 0.3s, it prints `✔ Finished. (1m 07s)`, and rings the terminal bell when that took 10 seconds or more. Digits such as clocks or exit codes may differ, and so may the directory, branch or venv a prompt shows (`[staging|alice@web-01:repo-a]$` → `…:repo-b]$` after a `cd`): the row still counts when it has the prompt's shape, meaning the same ending (`]$`, `$`, `#`, `%`, `>`, `❯`), the same start, and the cursor waiting at its end. It then runs `[v]` against the step's `expect`. A step without `expect` just reports it finished. A slow, silent program in the foreground (e.g. `kubectl rollout status`) keeps it waiting. If the prompt can't be recognised, 3s of quiet with the shell back in front counts as finished. **Any key stops waiting** and hands the action bar back; press `[v]` yourself when the command is done. The usual step flow is `[p]` → glance at the pane → `[y]` → `↵`.

  A refusal sends nothing and keeps `[y]` available (leave copy-mode, press `[y]` again). If the pane changed, press Enter there yourself, or `[p]` to paste again. `[y]` only ever applies to the paste made from the same step (or rollback entry). It isn't carried over to another step, or to the same step revisited with `[b]`. Logged as `user_input`/`enter_sent`, and the report marks the command `⏎ Enter sent from samaritan [y]`. There is no flag or setting for it.
- **`[b]` back** — go back to an earlier, already-processed step to re-run it (e.g. an external dependency was fixed and you want to retry from there). Shows the prior steps, one per row, under the same number as the heading and the manual (`2.7  deploy  (completed)`). When steps have an `id`, it is listed in its own column (`2.7  deploy-api  deploy  (completed)`). Type the number, the `id`, or the step name. Part of a name or id **finds**: when it matches several steps, the list narrows to them and the prompt asks again (`🔎 2 steps match "scale":`); a typo also asks again; Enter cancels. The number the multi-environment manual prints for the same step (`2g`) and text copied from a heading (`Step 2.7:`) work too. A plain `2` always means Step 2, never the second row. The chosen step **and every step after it** are reset to pending and execution resumes from there. The append-only JSONL audit log keeps the full history of the earlier attempt, and the rewound step index is persisted so `resume` stays consistent. Not offered on the first step.
  - **Re-run only one step.** When there are steps between the one you pick and the one you are on, `[b]` asks `Re-run only Step <picked>, then come back to Step <current>? [y / n=rewind: …]`.
    - `y` resets **only** the picked step. Its header shows `Next : back to Step <number>: <name>`. Once it is done (or skipped), the run returns straight to where you were, and the steps in between keep their status: they are neither re-run nor marked skipped.
    - `n` rewinds as described above.
    - Logged as `user_input` `rerun` / `rerun_return`, each with the `return_stack` still pending. If you abort during the re-run, `resume` picks the re-run step up again and then comes back to the step you came from.
    - Prefer this over `[b]` followed by `[j]`: a `[j]` back over the rewound steps records them as **skipped** even though they ran.
- **`[j]` jump** — jump **forward** to a later step (e.g. steps 3–5 are irrelevant this run and you want to go straight to step 6). Shows the steps after the current one and takes the same answers as `[b]`; the current step and every step up to (but not including) the target are recorded as **skipped** (⏭) in the run report, and execution resumes at the target. The append-only JSONL audit log keeps the full history. Not offered on the last step. To start a fresh run partway through instead, use `run --from-step <step>` (see below).

## Evidence-required gate

A step that declares evidence shows it in its header, before you start:

```
[Step 1 · 1/2] MANUAL: Announce the deploy
    Evidence : required — screenshot  ([e] adds it)
```

When a step declares `evidence: { required: true }`, completing it (pressing `Enter`/notes on a `manual`/sidecar step, or `approve` on an `approval` step) is **blocked** until at least one item has been recorded via `[e]`. There is no separate gate menu — trying to complete with nothing recorded just prints a one-line warning **on the same action bar**, so you never leave it:

```
    ⚠️  This step requires evidence (screenshot) — press [e] then ↵ to capture the pane output, or [e] and give a file, a URL or text. [s] skips.
```

With no pane attached the line reads `press [e] and give a file, a URL or text (typed text is fine)`. While the evidence is missing, `e evidence` is shown on the step bar itself, not only under `?`.

- **`[e]`** — the same `[e]` flow described above; any recorded item (a file, a link, a typed note) satisfies the requirement, and the step completes on your next `Enter`. `evidence.types` says what the step would like; it does not restrict what counts. If you can't attach real evidence right now, type a note explaining why — it's recorded in the run report as the audit trail.
- **`[s]`** — skip the step. It's recorded as **skipped** (not completed) in the run record, distinct from a completed step.

`approval` steps get an `[e] evidence` key on their own bar too, so they're satisfied the same way (capture, then `approve`).

This is **on by default** — declaring `evidence.required: true` is enough, no flag needed. To disable enforcement (e.g. a CI rehearsal or dry-run walk-through), pass `--no-require-evidence` to `run` or `resume`. The gate applies to `manual`/sidecar step completion and to `approval` steps' `approve` path; it does **not** gate plain (non-sidecar) `type: automatic` steps. See `examples/evidence-required-step.yaml`.

## Confirm gate (`confirm:`): a check made outside the pane

Some gates are met where samaritan cannot look: a dashboard, a browser, another operator's terminal. A step with `confirm:` shows the question above its action bar:

```
[Step 2 · 2/3] MANUAL: Check the canary on the dashboard
    ☑️  Confirm before done: Error rate below 1% on the web-server dashboard? (result required)
```

Pressing `↵` (done) asks it:

| Answer | What happens |
|---|---|
| `y` | Asks for the result you saw (a value, a link, a line or a pasted block). With `result: required` an empty result is refused; otherwise `↵` skips it. The step is then marked done. |
| `n` | The step stays open and the refusal is recorded. Check again, or `s` skip / `r` roll back. |

The report shows a confirmed step apart from one that was simply completed:

```markdown
**Confirmation (out of band)**: ✅ CONFIRMED by alice at Thu, 01 Jan 2026 00:00:00 UTC (answered "no" 1× first)
- Asked: Error rate below 1% on the web-server dashboard?
- Result: 0.3 over 5 minutes
```

The gate is asked on the `manual`/sidecar step bar and on an operator-driven rollback entry that declares `confirm:`. It is not asked on `approval` steps (the approval is the assertion) or in a non-sidecar `automatic` run. See `examples/confirm-out-of-band.yaml`.

## Step conditions (`if:` / `ask_if:`): decided before the command is shown

A step with `if:` is checked when the run reaches it. When it does not hold,
the heading is printed with the reason and nothing else:

```
[Step 2 · 2/4] MANUAL: Warm the premium tier
    ⏭  Skipped — condition not met: if: ${TIER} == 'premium' (TIER=standard)
```

A step with `ask_if:` asks first, before its command or instruction appears:

```
    ❓ Condition: The incident channel asked for an update
    Does it hold? [y=yes, run it / N=no, skip it]:
```

`y` shows the step as usual; Enter or `n` skips it. Rollback entries are gated
the same way, one entry at a time. The report shows `⏭ skipped (condition)`
in **Steps at a glance**, the reason under the step, a `Conditions attested`
summary line and, for `ask_if:`, `Condition (asked before the command): ✅
HOLDS — attested by <you> at <time>`. A rollback whose entries were skipped by
condition counts only the entries that applied (`1/1 step(s) confirmed run, 1
skipped by condition`).

Every `if:` is checked when the run starts, with the run's variables
(`--var` included): a condition that does not parse, names an unknown step or
reads an undefined variable stops the run before its first step. The
`--dry-run` plan prints each condition under its step (`🔀 only if: …`,
`❓ only if the operator answers yes: …`); the dry run itself evaluates `if:`
and skips `ask_if:` steps (no one to ask). See
`examples/conditional-recovery.yaml`.

## Variables only known at run time

A runbook can leave a value for the run to supply, such as a report date or a
ticket: reference `${REPORT_DATE}` and define it nowhere. Pass it with
`--var REPORT_DATE=2026-01-01`, or run on a terminal and answer the question
the run asks before its first step:

```text
📝 This run uses variable(s) that nothing defines (variables:, --var). Enter a value, or leave it empty to keep it unresolved:
   REPORT_DATE = 2026-01-01
```

| When | What happens |
|---|---|
| Sidecar or manual run on a terminal | Asked once per name, in the order the steps use them. The answer is the run's value: every step (heading, command, `expect`) and so `report.md` use it, and it is saved on the session, so `resume` keeps it. |
| An empty answer | The name stays undefined: the step shows `${REPORT_DATE}` and the run warns, as before. |
| `--no-prompt`, `--auto-approve`, `--dry-run`, `automatic` mode, or no terminal (CI, piped input) | Never asked. The run warns and leaves the placeholder, so an unattended run cannot wait on a question. |

Only names this environment's steps use are asked: a step's own
`variables:` (and, for a rollback entry, its step's) count as defined, and a
step `when:` leaves out is not read. A `${VAR}` in `run.tmux_session` is
asked too when the run spawns `sessions:`. The answers come before the `if:` check,
so an `if:` may read an answered variable. Example:
`examples/report-with-runtime-date.yaml`.

## Dry run (`--dry-run`): see every command before the real run

`samaritan run <op> --env <env> --dry-run` runs nothing and sends nothing to a
pane. It prints, per step this environment runs, the command with the run's
variables resolved (`[dry-run] Would execute: …`), the session it would use,
and a `⚠️ unresolved: ${NAME}` line for any variable nothing defines. Then it
runs the checks of `samaritan validate --env <env>` (lint rules included) and
ends with what it checked and what it did not:

```text
📝 Plan for 'staging':
  Step 1  Pre-flight checks on the bastion  [manual] · session bastion
  Step 1.1  Confirm the cluster context  [automatic] · session bastion
      [dry-run] Would execute: kubectl config current-context
  ...
🔎 What this dry run checked:
   ✅ YAML and schema, environment 'staging', all 4 step(s) traversed
   ✅ The checks of `samaritan validate --env staging` (lint rules included): no findings
   ❌ Not checked: that any command succeeds, `expect` against real output, or that panes and hosts are reachable
```

The exit code is 1 when `validate` reports an error and 0 otherwise, warnings
included (as `validate`). Exit 0 means the file parses, the environment exists
and every step was walked; it says nothing about the commands themselves. A
typo in an `expect` value cannot be found without output: `--mock` replays
`expect` against recorded `evidence.results`.

## Mock run (`--mock`): replay `expect` against captured evidence

`samaritan run <op> --env <env> --mock` validates your verification rules
**without** a terminal, tmux, or executing anything. For each step that defines
`expect`, it pulls the `command_output`/`log` entries from
`evidence.results[<env>]` (inline `content` or a referenced `file`), runs them
through the same `assertOutputDetailed` engine the interactive `[v]` verify
uses, and prints a per-step PASS/FAIL/SKIP report with the highlighted output:

```bash
samaritan run examples/mock-run-expect.yaml --env staging --mock
```

- Steps with `expect` but no replayable evidence for the environment are
  **skipped** (reported, not failed). So is a step whose evidence `file`
  cannot be read: the skip line names the file, and the step is not checked
  against the part that could be read.
- `${VAR}` references in `expect` are resolved against the environment's
  variables, exactly as a real run would.
- Exits **non-zero** if any assertion fails — so CI can catch the day your
  `expect` rules drift from the output you actually capture.
- `--fail-on-skipped` also exits non-zero when any step was skipped or when
  no `expect` was evaluated at all. Without it, a file with no replayable
  evidence passes having checked nothing. Use it as the CI gate, on the
  files that carry evidence for every `expect`:

  ```bash
  samaritan run examples/mock-run-expect.yaml --env staging --mock --fail-on-skipped
  ```

  `--min-evaluated <n>` fails the run when fewer than `n` steps had their
  `expect` evaluated, for files where some skips are expected.

  Conditions are evaluated against the mock state: an `expect` that passed is
  `completed`, one that failed `failed`, one with no evidence `skipped`, a
  step without `expect` `completed`. A step whose `if:` does not hold is
  listed as `not run, condition false` and is not a skip. An `ask_if:` step
  cannot be attested without a person: it is skipped with
  `human-condition:not-attested`, which `--fail-on-skipped` counts.

  A passing mock run means the recorded outputs still satisfy the `expect`
  rules. It does not run the commands. Pair it with `samaritan lint` (see
  [Linting](/linting)).

This reuses `evidence.results` read-only; it doesn't change what evidence is
for. See [examples/mock-run-expect.yaml](https://github.com/eric4545/samaritan/blob/main/examples/mock-run-expect.yaml).

### Replay a recorded run (`--mock --from-run`)

You edited an `expect` after a run. Would it have passed on the output that run really produced?

```bash
samaritan run --mock --from-run <session-id>
samaritan run ops/release.yaml --mock --from-run ops/.samaritan-runs/<session-id>
```

The current `expect` of every step is checked on the output the run recorded, with the evaluator `[v]` uses. Nothing is executed and nothing is written: no session, no tmux, no event. The run is a session id (or a unique start of it), a run directory or an `events.jsonl` file. Without an operation file, the one the run recorded is used.

| | What replay uses |
|---|---|
| Output | the latest `[v]` of the step, or the output `run.capture_output` kept (below) |
| Environment, group | the run's own; another `--env` / `--group` is refused |
| Variables | the file as it is now, then the run's `--var` values and start-prompt answers, then `--var` given here |
| Clock variables (`${CURRENT_DATE}`, …) | the time the output was captured |
| Steps | matched by name, as `resume` does: added, removed and moved steps do not shift the outputs. A renamed step is a new one |

What you see per step:

| Result | Meaning |
|---|---|
| ✅ / ❌ | the current `expect` passes / fails on the recorded output |
| `⚠️  the command changed…` | the output came from another command, so the verdict says little about the new one. A change inside a `script:` file is not detected |
| `skipped` | nothing to judge: no output recorded, the step is new or renamed, or the run never reached it |
| `not run, condition false` | its `if:` / `ask_if:` left it out of the run |

The exit code is 1 when an `expect` fails. A skipped step alone exits 0, so in CI add `--fail-on-skipped` or `--min-evaluated <n>`.

Limits:

- Rollback entries are not replayed (the output says how many the run verified).
- The recorded output is already cleaned: terminal codes, the echoed command and the prompt are gone. Replay does not test that cleaning.
- A log written before samaritan recorded `--var` values uses the saved session's variables instead, and says so.

#### Keep the output of steps you did not verify (`run.capture_output`)

Only a verify records a step's output. A step with no `expect`, or completed with `↵` alone, leaves nothing to replay. To keep it too:

```yaml
run:
  capture_output: true   # default false
```

In a sidecar or manual run with a pane attached, completing a step then records its command's output in `events.jsonl`, and `report.md` shows it. Nothing is recorded for a skipped step, a paste that was never run, or a step whose command never appeared in the pane. It is off by default because command output can hold secrets.

#### Make it a permanent sample (`report evidence`)

```bash
samaritan report evidence <session-id> -o evidence.yaml
```

prints each step's recorded output as an `evidence.results` block to paste into that step. From then on a plain `--mock` checks it in CI without the run directory. Local paths are stripped, but **it is real output: remove secrets, hosts and account ids before you commit it.** Note that `evidence.results` also appears in the generated manuals.

Do not copy the "Auto-captured on passing verify" evidence of a report for this. That is the whole pane screen, earlier steps' output included, so a wrong `expect` can pass on it.

Example: `examples/replay-recorded-run.yaml`.

## The run record (durable, beside the operation)

Every `samaritan run`/`resume` writes a **run record next to the operation file**, so the audit trail travels with the operation you ran (operations-as-code) and can be committed or attached to a change ticket:

```
<operation-dir>/.samaritan-runs/<session-id>/
├── events.jsonl   # append-only "black box": every step start, command, capture,
│                  # verification, evidence, approval, and rollback (paths printed as 📝 Audit log)
└── report.md      # human-readable Markdown report, written automatically every run (📄 Report)
```

- **Always-on**: `report.md` is generated on every run — `--report <dir>` now writes an *extra copy* to a directory of your choice (e.g. an evidence bundle).
- **Local paths redacted**: operator-local path prefixes in commands, output, and evidence are stripped so a shared report doesn't leak machine-specific locations — your home directory shows as `~`, and the run directory / operation directory are relativized to their tail (e.g. `/tmp/operation/runs/JOB-1/email.html` → `email.html`).
- **Append-only across resume**: `resume` continues the same `events.jsonl`, so the full history survives across processes.
- **Verification & approvals**: the report surfaces each `expect` check (pass/fail with expected-vs-actual) and an **Approval Trail** (approver, decision, rationale, timestamp).
- **Read-only fallback**: if the operation's directory isn't writable, the run record falls back to `~/.samaritan/sessions/<session-id>/`.
- **Gitignored by default**: `.samaritan-runs/` is in `.gitignore` to keep working trees clean — `git add -f` a specific run folder when you want to commit it.

## Sessions & resume

A run started with `--group` (see [Groups](./groups.md)) stores the group in its session, so `resume` needs no flag for it.

Every `samaritan run` also creates a resumable **session state** file at `~/.samaritan/sessions/<session-id>.json`, persisted after each completed step (the session ID is printed at the start of the run: `📋 Session: <id>`). This file now carries a structured **`step_log`** — per step it records the input command(s), captured output, verification result, approval (with rationale), notes, evidence references, status, and timing — derived by folding `events.jsonl`, so the saved session is meaningful on its own, not just metadata.

```bash
# List resumable sessions (running / paused / failed)
# (a finished session shows `Step: all done`)
samaritan sessions

# Include completed and cancelled sessions
samaritan sessions --all

# Continue a run where you left off. The id can be shortened to any unique
# leading part (`samaritan sessions` prints the shortest one, like a git hash)
samaritan resume <session-id>
samaritan resume 3f2a9c1e

# Or jump to a specific step
samaritan resume <session-id> --from-step 2.7      # the manual's step number, a step id, or a step name

# Sidecar: capture from a different pane than the one the run used
samaritan resume <session-id> --attach work:0.1
```

**Sidecar resume re-attaches your pane.** The pane a sidecar run captures from (`--attach` or `[t]`) is saved on the session as tmux's stable pane id (`%3`), so `resume` re-attaches it automatically (`🔗 Re-attached capture to tmux pane: %3`) and `[v]` keeps working. The id is used, not a positional target like `work:0.0`: when a pane closes, tmux renumbers the window, and `work:0.0` could then point at a different pane, even samaritan's own. If the saved pane no longer exists, `resume` warns (`Saved tmux pane "%3" no longer exists — press [t] …`). `--attach` overrides the saved pane. Samaritan also refuses to attach to the pane it is running in.

**A stray key never ends, finishes or redirects a step on its own.** Pressing any key to stop waiting hands the bar back while the command may still be running. The next key then lands on the bar, and these keys ask first (`[y/N]`: only `y` goes ahead, and any other key, Enter included, means no):

| Key | When it asks | Question |
|---|---|---|
| `q` (`a` on a rollback entry) | always | `Abort this run? [y/N]` / `Abort this rollback? [y/N]` |
| `!` / `p` | the pane is not back at the prompt the last `[y]` command was pasted at | `Paste anyway? [y/N]` (otherwise the paste, and `!`'s Enter, would go to the running program) |
| `↵` / notes | this step's `[y]` command is not back at its prompt and no verify passed | `Mark done anyway? [y/N]` |
| `s` | the same | `Skip anyway? [y/N]` |
| `r` | the step has its own rollback | `Run this step's rollback? [y/N]`, after a preview |

Once the pane is back at its prompt, nothing extra is asked. A `cd` into another directory does not make the pane look busy: the prompt is matched by its shape, not letter for letter (see the `[y]` wait above). When `Paste anyway?` does ask, the line under it shows what was compared (`Cursor row: "…"; prompt before the paste: "…"`), so a false alarm is plain to see.

**`q` asks before it aborts.** A single `q` at any action bar prints `Abort this run? [y/N]` (in a rollback: `Abort this rollback? [y/N]`). `y` aborts. `n`, Enter or any other key returns to the bar with nothing changed (`↩  Not aborted — back at the step, nothing changed.`). This matters right after `[y]`: the wait ends on any key (`⏳ Running… · any key: stop waiting`), so the next key you press lands on the bar. A `q` pressed there to stop waiting used to end the run. The typed words `abort` and `quit` (with Enter) are deliberate and abort without asking, and so does **`Ctrl+C`**. If stdin has already closed (piped input), there is no one left to answer, so `q` aborts.

```
⏳ Running… verify follows · 12s · any key: stop waiting
<space>   → ↩  Stopped waiting — press [v] once the command is done.
q         → Abort this run? [y/N]
n         → ↩  Not aborted — back at the step, nothing changed.
q → y     → ⛔ Execution aborted by operator.  (the session stays resumable)
```

Quitting a run with `q` + `y`, `abort`, or **`Ctrl+C`** stops execution but **saves the session as paused**, prints the resume command, and keeps it listed in `samaritan sessions` — so you can stop mid-operation and pick it back up later. (`Ctrl+C` no longer hard-quits without saving — it now unwinds through the same save path as `abort`.) Resume restores variables, execution mode, and the current step index, then re-enters the interactive loop.

### Resuming safely

A step can be stopped halfway: the command was sent, the run stopped before you marked it done. Running it again is harmless for some commands (`kubectl apply`) and harmful for others (a `POST`, an `INSERT`, a counter). `resume` does not guess. It works from the run's `events.jsonl`:

- **Earlier steps keep the status they ended with.** A step you skipped stays skipped, so a later step that `needs` it still offers to run it first (`⛓ This step needs: Step 1: Step A (skipped)`). A rolled-back step stays not done. Steps `resume --from-step` jumps over without a record count as done.
- **Stopped while a prerequisite ran?** The run resumes on the prerequisite (`▶️ Resuming at Step 1: …` / `Then back to Step 3: … (it needs this step).`) and comes back to the step that needed it once it is done. The same holds for a step you were re-running with `[b]` → re-run only. `resume --from-step` starts over at the step you name instead.
- **An edited runbook is reconciled by step name, with one confirmation.** Events address steps by position, so a step added, removed or reordered at or before the step the run stopped on would make the recorded progress point at the wrong steps. Instead of resuming blind, `resume` matches the recorded steps to the file as it is now by step **name** (the second step called `Check` matches the second step called `Check`; a renamed step counts as removed plus new), prints the result and asks once:

  ```text
  ⚠️  The runbook changed since this run started. Recorded steps matched by name:

      Step  Recorded            →  Now                   Disposition
      1     1 Check replicas    →  Check replicas        kept (completed)
      2     —                   →  Drain old pods        new: runs first, then back
      3     2 Scale web-server  →  Scale web-server      kept (started, not finished)
      4     3 Check health      →  Check health          pending

  Apply, run the 1 new step(s) first, then resume at 3 Scale web-server? [y/N]
  ```

  | Disposition | Meaning |
  |---|---|
  | `kept` | Recorded, still in the file: keeps its status, outputs and evidence. |
  | `kept …, ⚠ command changed` | Same name, different command or script than the run recorded. A warning line repeats it above the question: answering `y` keeps the old outcome. |
  | `new: runs first, then back` | Added before the step the run stopped on. It never ran, so the run takes it first (`s` skips it), then comes back to that step. |
  | `new` / `pending` | After the resume point: run in order like any other step. |
  | `not in the runbook now` | Recorded, then removed from the file. Its record stays in the report under **Runbook changed during the run**. It never blocks the resume. |

  `y` continues the same session: one report, nothing left behind. Anything else stops, as before, with the two other options (restore the file, or `samaritan run <file> --env <env> --from-step "<step>"` for a new run). Nothing in `events.jsonl` is rewritten: a `runbook_reconciled` event records the mapping and every reader (`resume`, `report`, `report merge`, `sessions`) applies it. `resume --from-step` resolves the step against the edited file, and a new step before it is counted as skipped, never done. `report merge` still refuses runs of two versions of a file: merge sessions that ran the same version. Try it with `examples/resume-edited-runbook.yaml`.
- **The step the run stopped on shows what was done on it.**

  ```text
      ↻  This step was started before the run stopped (09:12:03).
         • pasted into the pane at 09:12:03
         • Enter sent from samaritan at 09:12:04
         The command may already have run. Check its result before running it again.
  ```

  `report.md` records the same as a note on the step. A command you typed by hand is not recorded, so when nothing was sent from samaritan the recap says so.
- **When samaritan had sent the command and the step has `expect`, its output is checked first.** Sidecar re-attaches the pane the run used; if the command's output is still in its scrollback, `resume` verifies it against the step's `expect`, like `[v]`. On a PASS (`↻ It already ran and passed`), `↵` completes the step without running the command again. On a FAIL, or with no output left in the pane, you get the normal step. This needs the same pane (`attach_target`, or `resume --attach`) and the output within tmux's history.

**Write steps that can run twice.** This is the same rule as Ansible's desired state, with the fields a step already has: prefer a command that converges (`kubectl apply`, `helm upgrade --install`) over one that acts (`kubectl create`, `kubectl scale` by a delta), and let `expect` accept both "already there" and "changed". Then running it again after a resume is harmless, and its output tells the report which one happened:

```yaml
- name: Apply web-server deployment
  command: kubectl apply -f deploy/web-server.yaml
  expect:
    any_line_matches: 'deployment\.apps/web-server (unchanged|configured|created)'
```

For a command that cannot converge, put a read-only check step before it with an `expect` for the target state: if that check passes, skip (`s`) the change step. See `examples/idempotent-resume.yaml`.

## Named sessions

Define where each step runs — local or over SSH:

```yaml
sessions:
  execution:
    host: prod-bastion.example.com
    user: deploy
    env:
      KUBECONFIG: /home/deploy/.kube/prod-config
  monitoring:
    host: monitoring.example.com
    user: sre-readonly         # read-only verification host
```

**`env`.** When samaritan spawns the sessions, it sets each session's `env` in that pane's shell, after the `ssh` connect, so on the host the steps run on: one ` export NAME='value'` line per entry. Values are literal (single-quoted: no `$` expansion, no command substitution), and the leading space keeps the line out of shell history where `HISTCONTROL` ignores space-prefixed lines. The line is still visible in the pane, so keep secrets out of `env`. With `--attach` nothing is spawned and nothing is set: samaritan names the variables it did not set (`⚠️ Their env is NOT set in this pane: KUBECONFIG`), so export them yourself. (Before, `env` was ignored everywhere: `KUBECONFIG` was empty in the pane.)

**Variable names.** `${VAR}` in a session name is resolved against common variables, so sessions can be
derived from, say, a ticket id instead of hardcoding. Quote keys that start with `${`:

```yaml
common_variables:
  ticket: JIRA-1234

sessions:
  "${ticket}":                  # → session "JIRA-1234"
    host: prod-bastion.example.com
    user: deploy
  "${ticket}-local": {}         # → session "JIRA-1234-local" (local pane)
```

`${VAR}` in a step's `session:` reference resolves the same way, so `session: ${ticket}` lines up with
the resolved session key. Remote-vs-local stays **config-driven** — a config with `host:` makes Samaritan
auto-run `ssh`; an empty `{}` is a local pane. See `examples/sessions-with-vars.yaml`.

Assign a step to a session with `session: <name>`. Verification can run in a *different* session than execution:

```yaml
steps:
  - name: Deploy
    session: execution
    command: kubectl apply -f deployment.yaml -n ${NAMESPACE}
    verify:
      session: monitoring      # check via the read-only pane
      command: kubectl rollout status deployment/web -n ${NAMESPACE}
      expect:
        contains: "successfully rolled out"
```

### Sub-steps run in their parent's session

A sub-step without `session:` runs in the session of its nearest ancestor that
sets one; a `session:` on the sub-step itself always wins. Declare the session
once on the parent:

```yaml
steps:
  - name: Pre-flight checks on the bastion
    session: bastion
    sub_steps:
      - name: Check the web-server pods      # runs in bastion
        command: kubectl get pods -n ${NAMESPACE}
      - name: Record the start time locally
        session: local                        # explicit: runs in local
        command: date -u
```

The run loop (`Session :` line, `[p]`/`[y]`/`[v]`, `events.jsonl`,
`report.md`), the manuals (every format, with and without `--env`) and the lint
rules (`flow/aws-local-session`, `flow/sts-before-mutate`, `flow/cwd-lost`) all
apply this rule. A top-level step without `session:` has no spawned pane of
its own (attach one with `[t]`). To send one sub-step to a different pane, give
it its own `session:` that names a declared entry (e.g. `local: {}`). A
step's `rollback` entries follow the same rule: see
[Rollback sessions](./rollback.md#rollback-sessions). See
`examples/substep-sessions.yaml`. To review which steps now run in an
inherited session, turn on the opt-in lint rule `compat/inherited-session`
once.

## Complete a step on a verify PASS (`run.advance_on_pass`)

```yaml
run:
  advance_on_pass: true   # default false
```

In a sidecar or manual run, a passing `expect` verify (after `[!]`, `[y]` or `[v]`) completes the step without waiting for `↵`. It is set in the operation, not on the command line: the runbook author decides whether a PASS is enough.

| The step still waits for you when | Why |
|---|---|
| it has no `expect` | nothing was checked |
| the verify failed | you choose: re-run, override, roll back |
| required evidence is missing | `[e]` first |
| it has a `confirm:` gate | the question is asked before it completes |

## tmux session name and reuse

By default the `sessions:` windows live in a throwaway tmux session called `samaritan-<run id>`.
`run.tmux_session` gives it a name you choose. Put the environment in it so that, with staging and production
both open, a staging command can never land in a production pane:

```yaml
common_variables:
  TICKET: OPS-0000

sessions:
  remote: {}
  local: {}

run:
  tmux_session: ${TICKET}-${ENV}   # → OPS-0000-staging with --env staging
  default_session: remote          # steps without session: run here
```

`${VAR}` resolves **at run time** against the run's variables (including `--var`), plus these built-ins.
Your own variable of the same name wins:

| Built-in | Value |
|---|---|
| `${ENV}` | target environment (`--env`) |
| `${SESSION_ID}` | the run id (the default name is `samaritan-${SESSION_ID}`) |
| `${OPERATION_ID}` | the operation id |

A variable that can't be resolved stops `run`/`resume` before anything starts, because a wrong name could
pick the wrong session. `validate` warns about it for each environment. Characters tmux doesn't allow
(`.`, `:`, spaces) become `_`.

**Reusing an existing session.** If a tmux session with that name already exists, Samaritan uses it
instead of creating another one:

| In the existing session | What Samaritan does |
|---|---|
| A window named after a `sessions:` key | **Adopts it as-is.** It types nothing into it, not even `ssh`, because it is yours and already connected |
| No window for a key | Adds a window with that name (and runs `ssh` if the session has `host:`) |
| Any other window | Never touches it |
| When the run ends | Closes Samaritan's capture pipes. **Never kills** a session it didn't create |

New windows are opened together, and the run starts once each one shows a shell prompt (any prompt; at most 10 seconds). When a login asks for a password or a host key, samaritan says which session is waiting (`🔑 Session db is waiting for you to log in`) and does not type that session's `env` into the question: answer it in its window, then set the variables it lists.

So you can open and connect the panes yourself first, then run:

```bash
tmux new-session -d -s OPS-0000-staging -n remote   # then ssh in yourself
tmux new-window  -t OPS-0000-staging: -n local
samaritan run op.yaml --env staging
```

A session Samaritan creates is tagged with the run id (tmux option `@samaritan_owner`). After a `Ctrl+C`,
`samaritan resume` finds the same session, re-adopts its windows (your SSH connections are still there),
and kills it when the run finishes. If you resume with `--attach` instead, that earlier session is left
alone; close it with `tmux kill-session -t <name>`.

**`run.default_session`** must name a `sessions:` key (`validate` errors otherwise). Steps, sub-steps
and operation-level rollback steps that have no `session:` (their own or, for a sub-step, an
ancestor's) use that pane, so `[p]` send-to-pane and `[v]`
verify work for them. A step's own `rollback` entries still follow the step's session. It applies at
run time only: generated manuals show only the sessions you wrote.

## Run modes (`auto_send` / `auto_exec`)

Control how hands-off the operator experience is:

```yaml
run:
  auto_send: false   # true → command auto-loaded into terminal on step start
  auto_exec: false   # true → Enter sent automatically after send
```

| `auto_send` | `auto_exec` | Behaviour |
|---|---|---|
| `false` | `false` | `[s]` loads command, operator presses Enter (most cautious) |
| `true` | `false` | command auto-loads, operator reviews then presses Enter |
| `false` | `true` | `[s]` loads and immediately executes |
| `true` | `true` | fully automatic — no operator intervention |

## Rule-based assertions

Verify command output automatically. Shorthand string = `contains`:

```yaml
verify:
  command: kubectl get pods -n prod | grep web | grep -c Running
  expect: "3"                 # shorthand: output must contain "3"
```

Or structured:

```yaml
verify:
  command: kubectl get pod web-0 -o jsonpath='{.status.phase}'
  expect:
    equals: "Running"
    retry:
      interval: 5s
      max: 12               # retry up to 12 times (60s total)
```

**All supported assertion types:**

| YAML key | Passes when |
|---|---|
| `contains: "text"` | output includes substring |
| `not_contains: "Error"` | output does not include substring |
| `equals: "value"` | trimmed output exactly equals value |
| `matches: "regex"` | output matches regular expression |
| `not_empty: true` | output is non-empty |
| `any_line_contains: "text"` | at least one line includes substring |
| `no_line_contains: "Error"` | no line includes substring |
| `all_lines_match: "regex"` | every non-empty line matches pattern |
| `any_line_matches: "regex"` | at least one line matches pattern (regex sibling of `any_line_contains`) |
| `no_line_matches: "Error\|FATAL"` | no line matches pattern (regex sibling of `no_line_contains`) |
| `lines_match: ['status: <word>']` | each template matches one whole line ([line templates](#line-templates-lines-match)) |
| `line_count: 3` | exactly N non-empty lines |
| `line_count_gte: 1` | at least N non-empty lines |
| `numeric_gte: 80` | first number in output ≥ value |
| `jsonpath: "$.status" equals: "ok"` | JSONPath expression equals value |
| `equals_captured: VAR` | output equals a previously captured variable |

> **Variables in `expect`**: only `${VAR}` operation variables (`variables:`,
> `common_variables:`, `--var`) resolve in `expect`. A bare shell variable such
> as `contains: $USER` is **compared literally** — the shell that expanded
> `$USER` in your command never sees `expect`, and samaritan does not read its
> own environment (an SSH pane's `$USER` would differ). `samaritan validate`
> warns (`expect-lint:`) about every such `$NAME`, and a failing `[v]` prints a
> hint. Use `${USER}` with a variable you define, or a literal value.

> **Checks that pass for the wrong reason**: `samaritan validate` also warns
> (`expect-lint:`) when a `contains` / `any_line_contains` value also appears
> in the step's own command (`ls -la dist/main.js` with
> `contains: dist/main.js`) — it can match the echoed command line instead of
> the output — and when the value is a bare short number (`contains: '2'` also
> matches `12` and `20`; use `matches: '\b2\b'` or `equals: '2'`).

> **Shell prompt**: in sidecar capture, the prompt the shell prints after the
> output (`user@host:~$ `) is stripped before checks run, so `line_count`,
> `all_lines_match`, `equals` and friends see only the command's output. With
> an attached pane the pane's current prompt line is removed exactly;
> otherwise an unterminated last line ending in `$ # % > ❯ ➜ » λ` is dropped.

> **Regex semantics**: `matches`, `all_lines_match`, `any_line_matches`, and
> `no_line_matches` compile with Node's `new RegExp(pattern)` using **default
> flags** — case-sensitive, no multiline, and an **unanchored partial match**
> (`Running` matches anywhere; anchor with `^...$` for a full-string/full-line
> match). `samaritan validate` runs a built-in **regex-lint** pass over these
> fields (and `expect.retry.while`) on every step, sub-step and rollback step,
> including `rollback.steps`: an uncompilable pattern is a hard **error**,
> and an obviously catastrophic (ReDoS-prone) pattern such as `(a+)+` is a
> **warning** (promoted to an error under `--strict`).

### Line templates (`lines_match`)

A regex is strict but unreadable in a manual, and a `contains` can pass on
the echoed command line. `lines_match` checks the **shape** of what the
command printed, in plain text that the manual prints as you wrote it:

```yaml
expect:
  lines_match:
    - 'restore group id: ${CLUSTER}-restore-<timestamp>'
    - 'security groups: <aws-sg-id-list>'
```

The manual shows `- [ ] a line matches: restore group id:
web-cache-restore-<timestamp>`; the check compiles the same text to one
anchored pattern, `^(?:restore\s+group\s+id:\s+web-cache-restore-(?:[0-9]{12,14}))$`.
The template is the source and the pattern is derived from it, so the two can
never disagree. The pattern appears only when a check fails (on the `[v]`
screen and in `report.md`), under the template.

- **Each template must match one whole output line**, in any order. Leading
  and trailing whitespace on the line (indentation, `\r`) is ignored; a run
  of spaces in the template matches any run of spaces or tabs.
- **Text is literal.** `10.0.0.1` and `sg-abc (old)` need no escaping.
- **`<name>` is a placeholder** from the fixed catalog below. An unknown name
  (`<timestmp>`) or a `<` that starts no placeholder is an error when the file
  is parsed, so `validate`, `lint`, `generate manual` and `run` all stop and
  list the known names. Write a literal `<` as `\<`.
- **`${VAR}` resolves first**, like every other `expect` field; a value that
  holds `<` stays literal text.
- **There is no wildcard placeholder** (`<any>`, `<text>`) by design: a
  wildcard would let the echoed command line or an error message that quotes
  your filter satisfy the check again. When the catalog has no fitting name,
  use `any_line_matches` with a regex.

Because the template is anchored, `$ echo "restore group id: ..."` (the
echoed command line) cannot satisfy it: a line has to start with the
template's text and the placeholder has to match a real value.

| Placeholder | Matches | Example |
|---|---|---|
| `<word>` | one token: letters, digits, `_`, `-` | `web-cache` |
| `<identifier>` | a token that may also hold `.`, `:`, `/` | `web-server.v2:blue` |
| `<number>` | an integer or decimal, optionally negative | `-12.5` |
| `<timestamp>` | a compact date-time: 12 to 14 digits | `202601011130` |
| `<date>` | `YYYY-MM-DD` | `2026-01-01` |
| `<time>` | `HH:MM:SS` | `11:30:00` |
| `<epoch-seconds>` / `<epoch-millis>` | 10 / 13 digits | `1767225600` |
| `<uuid>` | a lowercase canonical UUID | `123e4567-e89b-12d3-a456-426614174000` |
| `<ipv4>` | an IPv4 address, octets 0-255 | `192.0.2.10` |
| `<cidr>` | an IPv4 address with a prefix length 0-32 | `198.51.100.0/24` |
| `<port>` | 1-65535 | `8443` |
| `<path>` | no whitespace, at least one `/` | `deploy/template.yaml` |
| `<hostname>` | DNS labels separated by `.` | `web.example.com` |
| `<aws-account-id>` | 12 digits | `123456789012` |
| `<aws-region>` | an AWS region | `us-east-1`, `us-gov-west-1` |
| `<aws-arn>` | an ARN; the account is empty (S3) or 12 digits | `arn:aws:iam::123456789012:role/web-server` |
| `<aws-sg-id>` / `<aws-sg-id-list>` | one / one or more security group ids (`,` or `, `) | `sg-0123abcd, sg-89abcdef` |
| `<aws-instance-id>`, `<aws-ami-id>`, `<aws-vpc-id>`, `<aws-subnet-id>`, `<aws-volume-id>` | `i-`, `ami-`, `vpc-`, `subnet-`, `vol-` + 8-17 hex | `i-0123456789abcdef0` |
| `<aws-hosted-zone-id>` | a Route 53 hosted zone id | `Z0123456789ABCDEFGHIJ` |

Example: `examples/expect-lines-match.yaml` (`run --mock` replays it).

> **Checks that pass on the echo, after `${VAR}`**: `validate` and `lint`
> (`expect/token-from-command`) also warn when a `contains` value appears in
> the command only once `${VAR}` is resolved (`Values=${APP}` with
> `contains: web-server`), naming the environments where it does.

### Retryable verification (`expect.retry`)

Some checks need a moment to settle (rolling deploys, health endpoints, async
jobs). Add a `retry` block so an **automatic** step's verify re-captures the
pane and re-asserts up to `max` times, `interval` apart:

```yaml
- name: Wait for rollout
  type: automatic
  command: kubectl rollout status deployment/web -n staging
  expect:
    contains: successfully rolled out
    retry:
      interval: 5s          # '5s', '500ms', '2m', or a bare number (ms)
      max: 10               # stop after 10 retries
      while: timeout|503    # OPTIONAL: only retry while output looks transient
```

- Without `while`, **any** failure is retried until it passes or `max` is hit.
- With `while` (substring **or** regex), only failures whose captured output
  matches the pattern are retried — a non-transient failure (e.g. a permission
  error) **fails fast** instead of burning the remaining attempts. This is the
  "retryable code / retryable message" guard.
- Polling applies to the automatic-step verify path; manual `[v]` verify stays
  operator-driven (press `[v]` again to re-check).
- The retry policy is also **rendered in generated manuals** (Markdown,
  Confluence, and ADF) as an extra Expected criterion, e.g. `retry up to 10×
  every 5s` (or `… while "<guard>"` when a `while` guard is set), so the runbook
  documents the polling behaviour alongside the assertion.

See [examples/expect-retry.yaml](https://github.com/eric4545/samaritan/blob/main/examples/expect-retry.yaml).

## Capture — carry values forward

Extract values from command output and use them in later steps:

```yaml
steps:
  - name: Build image
    command: docker build -t myapp .
    capture:
      IMAGE_ID:
        pattern: "Successfully built ([a-f0-9]+)"
        group: 1            # capture group 1 from the regex
      LAST_LINE:
        line: last          # or: line: first

  - name: Deploy
    command: kubectl set image deployment/web web=myapp:${IMAGE_ID}
    verify:
      command: kubectl get pod -l app=web -o jsonpath='{.items[0].spec.containers[0].image}'
      expect:
        contains: "${IMAGE_ID}"    # ${VAR} interpolated at runtime
```
