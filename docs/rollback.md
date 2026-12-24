# Rollback

Authoring recovery next to the step it undoes, and running one consolidated rollback when things go wrong.

## Rollback

Define rollback commands as an ordered list per step. They run when the operator presses `[r]` or chooses rollback after a failed verify (see [Running a rollback](#running-a-rollback)):

```yaml
steps:
  - name: Deploy
    session: execution
    command: kubectl apply -f deployment.yaml
    rollback:
      - command: kubectl rollout undo deployment/web
        session: execution
      - command: kubectl delete pod -l app=web --force
        session: execution
```

A step-level rollback step is structurally **just like a normal step**: it may also carry an optional `name`, nested `sub_steps` for a multi-part rollback, and even `foreach`/`matrix` (see [below](#loop-a-rollback-step-with-foreachmatrix)) — all of which render recursively in every manual format. Both entries above render (not just the first):

```yaml
    rollback:
      - name: Roll back deployment
        instruction: Undo the deployment in order.
        sub_steps:
          - command: kubectl rollout undo deployment/web
          - instruction: Confirm the previous version is serving traffic.
            expect:
              contains: rolled back
```

`[r]` first lists the step's rollback entries and asks `Run this step's
rollback? [y/N]`; any key other than `y` keeps you on the step, nothing run.
After the rollback, the step stays not done (the report marks it `↩ rolled back`)
and the run moves on to the next step. When nothing runs (declined, or no
rollback anywhere) the run stays on the step. A step with no `rollback:` of its own
is offered the nearest earlier completed step's rollback (its `needs:`
first, else document order); with none anywhere, `[r]` says so.

### Operation-level rollback

You can also declare a single **top-level** `rollback:` block that describes the rollback procedure for the whole operation (distinct from the per-step `rollback` above). It supports `automatic`, `conditions`, and an ordered list of `steps`. A rollback step is structurally **just like a normal step**: a full step body (`command`/`script`/`instruction`/`expect`/`pic`/`reviewer`/`evidence`) plus an optional `name` and nested `sub_steps` for multi-part rollbacks:

```yaml
steps:
  - name: Deploy
    command: kubectl apply -f deployment.yaml

# Global rollback plan for the whole operation
rollback:
  automatic: false
  conditions:
    - health_check_failure
    - error_rate_spike
  steps:
    - command: kubectl rollout undo deployment/web
      expect:
        contains: rolled back
    # A multi-part rollback step broken into ordered sub-steps
    - name: Decommission canary
      sub_steps:
        - command: kubectl scale deployment/web-canary --replicas=0
        - instruction: Confirm no canary pods remain.
          expect:
            no_line_contains: web-canary
```

This renders as a **🔄 Rollback Plan** section in every generated manual — Markdown (multi-env table and single-env headings), Confluence ADF/JSON, and Confluence wiki markup — showing the `automatic` flag, `conditions`, and each rollback step per environment. Nested `sub_steps` render recursively as **Rollback Step N**, **N.M**, **N.M.K**, … (see `examples/rollback-with-substeps.yaml`).

Each entry shows its `description`, `needs`, `ticket`, `timeline` and required evidence above or next to its work. An entry that is only a gate (`type: approval`, `confirm:` or required evidence, with no command) is listed too, because the run stops there. See `examples/rollback-with-gates.yaml`.

### Loop a rollback step with `foreach`/`matrix`

Because a rollback step **is** a normal step, it supports the same [`foreach`/`matrix`](#foreach-loops) expansion. One rollback definition expands at parse time into one rollback step per combination — for both the operation-level plan and per-step `rollback:`:

```yaml
rollback:
  steps:
    - name: Restart web
      foreach:
        matrix:
          REGION: [us-east-1, eu-west-1]
          TIER: [web, api]
      command: kubectl rollout restart deployment/web -n ${REGION}-${TIER}
```

This yields four rollback steps (`Restart web (us-east-1, web)`, …), each rendered in every format. A step may also carry **multiple** rollback entries (authored or foreach-expanded); all of them render. See `examples/rollback-with-foreach.yaml`.

### Compose a rollback from a reusable file with `uses:`/`with:`

Because a rollback step **is** a normal step, it also supports [`uses:`/`with:`](#step-composition-uses) file composition. A rollback entry that references a file with `uses:` is expanded at parse time into that file's steps (with every `${VAR}` filled from `with:`), producing a flat list of rollback steps. This works for **both** the operation-level `rollback.steps[]` plan and per-step `Step.rollback[]`, so you can keep one canonical "restore service" procedure in a shared file and reuse it as the rollback for many operations:

```yaml
steps:
  - name: Deploy web service
    command: kubectl apply -f web.yaml
    rollback:
      - uses: ./templates/rollback-restore.yaml   # expands into the file's steps
        with:
          SERVICE: web

rollback:
  automatic: false
  steps:
    - name: Announce rollback
      instruction: Post in #incidents that a rollback is starting.
    - uses: ./templates/rollback-restore.yaml     # plain + imported steps coexist
      with:
        SERVICE: api
```

`uses:`, a bare command and `foreach` work the same in a rollback entry's `sub_steps:` and in `variants.<env>.rollback`.

The same required-variable rule as normal-step `uses:` applies: every `${VAR}` in the imported file must be supplied via `with:` (or a template default). A `uses:`-imported rollback step can itself contain `foreach`/`matrix`, which expands after import. `validate` checks the `${VAR}`s of every rollback entry, at any depth, and names the entry that uses an undefined one. `when:` on the entry limits the whole import to some environments ([details](./reusable-steps.md#import-for-some-environments-only-when)). See `examples/rollback-with-uses.yaml` (and `examples/templates/rollback-restore.yaml`).

### Group per-step rollbacks into the global rollback (`aggregate_step_rollbacks`)

Set `aggregate_step_rollbacks: true` on the operation-level `rollback:` to **group every step's own `rollback` into the global plan**. After the explicit `steps:` above, SAMARITAN appends each step's rollback in **reverse step order** (most-recently-completed step first), each labelled with the step it undoes (`↩ Rollback for "Deploy app"`). Only the step order is reversed: a step with several rollback entries keeps them **in the order you wrote them**, so `restore` then `verify the restore` stays restore-then-verify. This lets you author each undo next to the step it reverses *and* still see — or run — one consolidated recovery:

```yaml
rollback:
  automatic: false
  aggregate_step_rollbacks: true   # group step.rollback[] into this plan (reverse order)
  steps:
    - name: Page the on-call SRE
      instruction: Notify the on-call engineer before rolling back.
```

**In the generated manuals, this flag also *centralizes* the per-step rollbacks so the main step flow stays readable.** Without it, each step's rollback is repeated up to three times — inline after the step, in a **Rollback Procedures** section, and folded into the **Rollback Plan**. With it on:

- the inline block after each step collapses to a compact **jump-link** — `↩ **Rollback:** [Rollback for "<step>" ↓](#rollback-for-<step>)` — pointing at that step's folded entry in the bottom **Rollback Plan**. The label names the step (not a numeric position) so the link text and its target heading share one searchable phrase;
- the folded entry in the Rollback Plan is the **jump target**: a renderer-safe **heading slug** in Markdown (`### Rollback for "<step>"`, so the link jumps in sanitized previews like GitHub — a hand-authored `<a id>` would be rewritten to `user-content-…` and never resolve), a `{anchor}` macro in Confluence wiki, an anchor-macro node in ADF;
- every step gets its **own** target. The anchor is the one GitHub gives the heading (letters, digits, `_` and `-` are kept, other punctuation is dropped: `Rollback for "Scale_up v1.2"` → `#rollback-for-scale_up-v12`). When two step names would get the same anchor — `Deploy app` and `Deploy-App` both slug to `rollback-for-deploy-app` — the later one's heading and link get a number: `Rollback for "Deploy-App" (2)` → `#rollback-for-deploy-app-2`. Steps with the same name share one heading. Manuals without such a collision are unchanged;
- the now-redundant **Rollback Procedures** section is dropped, so the full rollback content lives in exactly one place.

The full recovery therefore reads top-to-bottom as one Rollback Plan, and each step links down to its own entry. Applies to every output format (Markdown multi-/single-env, Confluence wiki, ADF). With the flag off, rendering is unchanged.

During `samaritan run`, every step prompt offers **`[g]` global rollback**: it previews the consolidated recovery (explicit plan steps + the **completed** steps' rollbacks, reversed), asks for confirmation (a single `y`), runs it as described in [Running a rollback](#running-a-rollback), then aborts the operation — a full rollback ends forward progress, and the session is resumable. See `examples/global-rollback-aggregated.yaml`.

## Rollback sessions

A rollback entry without `session:` runs in the session of the step it rolls
back; a rollback entry's sub-steps inherit from their rollback parent; a
`session:` on the entry itself always wins. In the operation-level
`rollback.steps` plan, top entries have no step to inherit from (they use the
run's default pane) and only their sub-steps inherit. This applies to `[r]`,
`[g]` (the plan and the aggregated step rollbacks), the manuals and lint:

```yaml
steps:
  - name: Deploy
    session: execution
    command: kubectl apply -f deployment.yaml
    rollback:
      - command: kubectl rollout undo deployment/web   # runs in execution
      - command: date -u                                # runs in local
        session: local
```

Before, the sidecar `[r]`/`[g]` treated such an entry as having no session:
no `p` paste was offered in a spawned run.

## Running a rollback

`[r]`, `[g]` and the nearest-upstream fallback walk the rollback's entries
**through the same step loop as the run's steps**. A rollback entry is a step:
whatever the same YAML does on a step, it does on a rollback entry.

- **Numbers and sections.** Entries are numbered like steps, sub-steps
  included (`[↩ Rollback 1.2 · 3/5]`, `Section : Rollback 1: Restore
  traffic`). An entry with `sub_steps` and no work of its own is a section
  heading, not work; one with a command runs it, then its sub-steps.
- **`when:` at every level.** An entry or nested sub-step for other
  environments is left out. The others keep their numbers, as in the
  manuals.
- **Type.** An entry with no `type:` is `manual`, as a step's short form is.
  `type: approval` gates the rollback (below). `type: automatic` gets the
  `↵ send` bar in a non-sidecar run with spawned `sessions:`.
- **Gates.** `type: approval`, `evidence: { required: true }`, `confirm:`,
  `expect` with `[v]` (and `[y]`'s guarded Enter + verify), the stray-Enter
  and un-run-paste guards: all apply, with the same keys as a step.
- **`script:`** entries are shown with the script's content and
  `bash <path>` to paste or copy, like a script step.
- **Keys.** The step bar's keys (`↵ p y ! v e n x c t b j s ?`), minus
  rollback: an entry has no `[r]`/`[g]`. `q` (or `a`) asks `Abort this
  rollback? [y/N]`; `y` aborts the rest of the rollback and returns to the
  run, any other key keeps walking it. The typed word `abort` acts at once.
- **Nothing is sent without a key.** samaritan never sends a rollback
  command by itself: in a non-sidecar run with spawned `sessions:`, a
  `type: automatic` entry waits for `↵ send`, like an automatic step.

A rejected approval inside a rollback stops the **run**, as one in the run
does: the recovery the operator was walking needs a decision first. See
[Approval steps](./running.md#approval-steps).

The run report's **Rollback Events** records what happened, one line per
entry with its number: `✅ run by operator` / `✅ approved` / `⏭ skipped` /
`⛔ not run (rollback aborted)` / `❌ approval rejected — run stopped`, with
`pasted into pane`, `Enter sent from samaritan [y]`, `sent from samaritan`
and `verify ✅/❌`. Under the line: the approval, the verify checklist, the
`confirm:` answer, notes and evidence, as a step shows them. A section shows
as `▸ 1 Restore traffic`. The status is `✅ completed` only when every entry
was confirmed run. Otherwise it is `⚠️ partial` or `❌ NOT executed`.
Rollback approvals are listed in the **Approval Trail** too. Commands in the
audit log are resolved (`${REGION}` → `us-east-1`), so the log is
replayable.

A rollback entry can carry `if:` or `ask_if:` (see [Conditional Execution](/operation-yaml#conditional-execution)). It is decided before the entry's command is shown; an entry whose condition does not hold is listed as `⏭ skipped, condition not met` with the reason, and the status counts only the entries that applied. A rollback with conditions is always operator-driven, also in a non-sidecar run with spawned sessions.

Finishing the last step does not take rollback away. When anything can be rolled back, the run stops on an **All steps done** screen (`↵ finish · r roll back a step · g global rollback`) before it exits.

See `examples/rollback-with-gates.yaml`.
