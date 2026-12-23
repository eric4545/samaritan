---
name: samaritan-operations
description: Author, validate, and generate runbooks with the SAMARITAN CLI (Operations-as-Code for SRE teams). Use when the user wants to write or edit a SAMARITAN operation YAML, generate a Markdown/Confluence manual from one, validate or lint an operation, run/resume an interactive operation, or asks how SAMARITAN works.
---

# SAMARITAN Operations

SAMARITAN turns YAML operation definitions into reviewable runbooks (Markdown &
Confluence) and drives them interactively. It is a documentation generator,
validator, and interactive runner — **not** a non-interactive execution engine.

## Quickstart

```bash
# Scaffold a new operation interactively (the command is `operation`, NOT
# `create operation` — only the subcommand is registered; see reference/cli.md)
samaritan operation --template deployment

# Validate (add --lint for shellcheck, --strict to fail on warnings)
samaritan validate path/to/op.yaml --lint

# Lint with named rules + the team's samaritan.config.yaml (exit 1 on errors)
samaritan lint path/to/op.yaml
# One environment only, and the config each environment gets (lint.overrides)
samaritan lint path/to/op.yaml --env production
samaritan lint --print-config path/to/op.yaml

# Generate a Markdown manual (omit --env for the multi-env table format)
samaritan generate manual path/to/op.yaml --env production --output manual.md

# Plain cheat-sheet Markdown: `# 3. <name>` headings, raw commands, `### expect` /
# `### note` lines; non-shell code blocks (messages, queries) stay fenced
samaritan generate manual path/to/op.yaml --env production --minimal

# Generate Confluence markup or ADF — these are FORMATS of `generate manual`,
# not a subcommand. A `generate confluence` subcommand does not exist.
samaritan generate manual path/to/op.yaml -f confluence --output manual.confluence
samaritan generate manual path/to/op.yaml -f adf --output manual.json

# Drive it interactively (default mode = sidecar)
samaritan run path/to/op.yaml
samaritan resume <session-id>   # or a unique leading part: resume 3f2a9c1e
                                # refuses an edited runbook whose steps moved; recaps the step it stopped on
samaritan sessions          # list resumable sessions (prints the short id)
```

Run any command with `--help` for full flags. Locally, use
`npm start -- <command>` instead of the global `samaritan` binary.

## Authoring an operation (the golden path)

1. Start from `examples/deployment.yaml` — it is the canonical reference.
2. Every step is effectively **manual** in spec terms: `type: automatic` is parsed
   but does NOT auto-run commands outside the interactive `run` loop. Write
   `instruction:` / `command:` so a human can follow along.
3. Use `command:` for a short inline command, `script:` for an external `.sh`
   file embedded into the manual (mutually exclusive).
4. Attach `evidence.required` (enforced live in `samaritan run` — see
   `reference/cli.md`) / `evidence.types` (what to record: a hint shown in
   manuals and the run, e.g. `screenshot`, `link`, `command_output`) and
   `evidence.results.<env>` (evidence you already have, embedded into the manual).
5. Set `pic:` (Person In Charge) and `reviewer:` for sign-off checkboxes.
6. Gate a step that must not always run with `if:` (a machine check:
   `success()`, `steps.<id>.status == 'completed'`, `${VAR} == 'x'`) or
   `ask_if:` (a question for the operator, asked before the command is
   shown, Enter = skip). Both are enforced by `run`, recorded in the report,
   and work on rollback entries (`reference/operation-yaml.md`).
7. **Always** `samaritan validate <file> --lint` before generating.

A minimal skeleton:

```yaml
name: Deploy Web Server
version: 1.0.0
description: Rolling deploy of the web service
environments:
  - name: staging
  - name: production
steps:
  - name: Apply manifests
    type: manual
    pic: ops-team@example.com
    reviewer: sre-lead@example.com
    instruction: Apply the Kubernetes manifests.
    command: kubectl apply -f deployment.yaml
    expect:
      contains: configured
    evidence:
      required: true
      types: [command_output]
```

## Scope guardrails (read before adding "auto" anything)

SAMARITAN's roadmap matters. **Do not** assume execution features exist.
Implemented: parsing, manual/Confluence generation, JSON-schema validation,
shellcheck lint, procedure lint (`samaritan lint`: named command rules,
team `lint:` config), interactive `run`/`resume`/`sessions`, `run --mock` (`--from-run` replays a recorded run), templates,
`foreach`/matrix, evidence embedding, **built-in run-time variables**
(`${CURRENT_DATE}`, `${RUN_START_TIME}`, `${ELAPSED_TIME}`, …), **postmortem /
incident report (RCA) documents** (`generate postmortem`, `postmortem
from-run`/`init`). NOT implemented:
non-interactive command execution, automatic evidence collection, a QRH
**database** (the `qrh` commands themselves exist and read a local `./qrh/`
directory; nothing is bundled or hosted), external integrations (Jira/Slack), AI
assistant. When unsure, check `ROADMAP.md`.

## Check the whole path, not only the manual

An operation is authored once and consumed by the manuals AND by a run. After
changing an operation (or the tool itself), `generate manual` passing is half
the check:

| Check | Command |
|---|---|
| Every group and environment parses | `samaritan validate <file>` |
| The manual reads right | `samaritan generate manual <file> --env <env>` (add `--group <name>` when the file has groups) |
| The run walks the same steps | `samaritan run <file> --env <env>` in sidecar mode, with the same `--group` |
| The record is right | read `.samaritan-runs/<session-id>/report.md`: its summary names the Operation, Environment and Group |

When changing SAMARITAN's own code, the contributor version of this is the
surface matrix in `.claude/rules/feature-surface.md` (CLAUDE.md rule 10).

## When to load the reference files

- Writing/extending operation YAML, or unsure which fields are valid →
  read `reference/operation-yaml.md`.
- A `validate`/`generate`/`run` command, flag, or error needs explaining →
  read `reference/cli.md`.
- Writing a postmortem / incident report (RCA) document →
  read `reference/postmortem-yaml.md`.

Keep the schema authoritative: `src/schemas/operation.schema.json` is the source
of truth, and `examples/*.yaml` are working, validated samples to copy from.
