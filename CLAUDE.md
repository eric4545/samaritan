# SAMARITAN — AI Assistant Context

**Operations-as-Code CLI for SRE teams.** SAMARITAN converts YAML operation
definitions into reviewable runbooks (Markdown & Confluence ADF), validates
them, and drives them interactively. It is a **documentation generator,
validator, and interactive runner — NOT a non-interactive execution engine.**

**See [ROADMAP.md](ROADMAP.md) before implementing any "auto", "run", or
execution feature** — most execution features are roadmap items, not shipped.

---

## 🚨 Non-Negotiable Rules

1. **Tests ship with code** — every feature/fix includes tests in the SAME commit.
2. **Examples + docs for every feature** — a working file in `examples/` AND the
   relevant guide page under `docs/`. Never commit a feature without both.
   Do **not** document a new flag or field by hand: register it in the CLI or the
   schema and it appears in `docs/reference/` automatically. **README.md is not
   the place** — it is a landing page with no reference content.
3. **Lint clean before commit** — `npx @biomejs/biome check --write <changed files>`; fix all errors.
4. **StepContent is the shared base** — never add execution/content fields directly
   to `Step` or `RollbackStep`; add them to `StepContent` so both benefit.
5. **Check ROADMAP.md** before any "auto"/"run"/execution feature.
6. **Keep Agent Skills AND `.claude/rules/` in sync** — when a change alters CLI
   commands/flags, operation YAML fields, the schema, or scope
   (implemented vs roadmap), update the affected
   `.claude/skills/**/SKILL.md` (+ its `reference/*.md`) and any relevant
   `.claude/rules/*.md` in the SAME commit. Never let docs describe behavior the
   code no longer has.
7. **Reproduce before you diagnose — NO GUESSING.** Never claim a root cause or
   call a bug fixed from reading code alone. Write the smallest YAML that triggers
   it, run `validate` + the relevant `generate manual` (multi-env AND `--env <name>`
   single-env — separate code paths) to see the actual broken output. Then fix,
   then re-run the SAME repro to prove it changed. A fix without a before/after
   repro and a regression test (rule 1) is not done.
8. **CI runs supported runtimes only** — `DEFAULT_NODE_VERSION` must be the **Active
   LTS**, the test matrix must cover every still-supported LTS line (Current is
   allowed as an extra), and every `uses:` must resolve to a major whose `action.yml`
   declares a supported `runs.using:`. A `Node 20 is deprecated` warning comes from an
   **action's own** runtime, not from `node-version` — bump the action. Verify dates
   and runtimes, never recall them: see `.claude/rules/github-actions.md`.
9. **Mock data only — never copy real operational data.** Pasted terminal output,
   run reports, `events.jsonl` and incident notes are for understanding the bug,
   never content. Every file, comment, test, fixture, example, doc, CHANGELOG entry,
   commit message, branch name, PR and GitHub comment uses fictional names
   (`web-server`, `staging`, `OPS-0000`, `example.com`, `123456789012`). No real
   product, environment, ticket key, account, region, host, bucket, person or
   date from the pasted material. Keep the failure's shape, not its values. Grep the
   staged diff + commit message for the pasted material's distinctive tokens
   before every commit. See `.claude/rules/mock-data.md`.

10. **Full picture, not just the manual.** A change to the operation YAML, the
   schema, the parser's output or a selecting CLI flag is walked through EVERY
   consumer before it is called done: validate, manuals (multi-env + `--env`,
   Markdown + ADF), the run loop in **sidecar** mode, the session + `resume`,
   `sessions`, `events.jsonl`, `report.md` and `report merge`. Fill in the
   surface matrix from `.claude/rules/feature-surface.md` in the PR, and prove
   the run rows with a real tmux sidecar run whose `report.md` you read, not
   with a parse or a `q`-piped banner check. `report.md` is built only from
   events: what it must show has to be emitted.

---

## 🏗️ Architecture

```
src/
├── models/        # TypeScript interfaces (Operation, Step, Evidence, …)
├── operations/    # YAML parsing, environment loading, postmortem parser
├── manuals/       # Manual generators (Markdown, Confluence ADF, postmortem)
├── validation/    # JSON Schema validators
├── cli/commands/  # CLI handlers (validate, generate, run, resume, …)
├── evidence/      # Evidence models (data only)
├── lib/           # Utilities (run loop, git-metadata, session, executor)
└── schemas/       # JSON schemas for validation
tests/             # fixtures/, manuals/ (snapshots), unit + integration
formal/            # Lean 4 proofs + golden vectors (npm run formal:build)
```

Deeper, path-scoped guidance loads automatically from `.claude/rules/` when you
open the matching source (manuals, parser/schema, run loop, tests, CI workflows,
mock data — `mock-data.md` and `feature-surface.md` apply to every file).

---

## ⚠️ Implementation Status

**Implemented:** YAML parsing (env matrix, templates, `foreach`/matrix,
`uses`/`with`, `groups` + `--group` parse-time projection, recorded on the
session, `session_start` and `report.md`; `report merge` refuses mixed groups), Markdown + Confluence ADF generation, evidence report as Markdown or one self-contained HTML file (`report`/`report merge --format html`, `run --report-format html`: images embedded as `data:` URIs, `src/lib/report-html.ts`), JSON-Schema validation
(`--lint` shellcheck, `expect` regex-lint), step conditions (`if:`
expression + `ask_if:` operator question, decided before the command is shown,
fail-closed, recorded in events/report; `src/lib/condition.ts`), Git metadata, evidence models +
embedding (`evidence.results`), `schema` export, interactive `run` (sidecar /
manual / automatic / hybrid), session persistence + `resume`/`sessions` (an edited runbook is reconciled by step name with one confirmation: `runbook_reconciled` event applied by `readEvents`, `src/lib/resume-state.ts`),
`run --mock` (`--from-run <run>` judges the current `expect`s on a recorded run's outputs, `src/lib/run-replay.ts`; opt-in `run.capture_output`; `report evidence` exports them as `evidence.results`), sidecar `[p]` paste + guarded `[y]` Enter (operator key per
command, pane-state checked — `src/lib/pane-enter-guard.ts`), auto-capture on verify, retryable verification (`expect.retry`),
multi-operator `--pic` focus + `report merge`, rollback (step + operation-level,
full parity), postmortem / incident-report (RCA) documents, procedure lint
(`samaritan lint`: rule registry `src/lib/lint/rules.ts` over command /
flow / expect families, own shell lexer `src/lib/lint/shell-lexer.ts`,
`lint:` config + `extends` presets + ESLint-style rule entries
(`id: [severity, ...options]`, per-rule options schema; team rules as data
via `step/restricted`, `matches:` per environment) + ESLint-style
`overrides` (`files` / `environments` globs; findings tagged `[env]`) +
`tools` (team tool profiles; built-ins
in `src/lib/lint/tools/`) in `samaritan.config.yaml`, `line:col`
from per-step provenance `src/operations/step-source.ts`, suppression
comments; new rules feed `validate` as warnings only), `run --mock
--fail-on-skipped` (CI gate), Lean 4 proofs of the core algorithms
(`formal/`: `needs` walk, cycle check + stable sort, rollback order, resume
return stack, `report merge`, executor counters, `[y]` guard, `[p]` paste
text, manual step numbers, rollback link anchors (`rollbackAnchors`:
GitHub `headingSlug`, one table per manual); `tests/formal/vectors.test.ts` checks the TypeScript against the proved
models, see `.claude/rules/formal.md`).
CLI: `validate`, `lint`, `generate manual|docs|postmortem|schedule`, `postmortem`,
`report`, `schema`, `diff`, `init`, `operation`, `run`, `resume`, `sessions`, `qrh`.
Confluence/ADF are **formats** (`generate manual -f confluence|adf`), not a
subcommand — there is no `generate confluence`. Scaffolding is `samaritan
operation` (NOT `create operation`: `project.ts` chains `.command('operation')`
off a `create` parent and the chain returns the subcommand, so only `operation`
is registered).

**NOT implemented (roadmap):** non-interactive command execution
(`--auto-approve`/`automatic` marks steps complete without running them),
automatic evidence collection, a QRH **database** (the `qrh` commands exist and
read a local `./qrh/` directory; nothing is bundled or hosted), external
integrations (Jira/Confluence API/Slack), AI assistant.

**Docs are generated — never hand-write a CLI or YAML field table.**
`docs/reference/` is produced by `scripts/gen-docs` from the Commander tree and
`operation.schema.json`, and is **gitignored**. Run `npm run docs:gen` (or
`npm run docs:dev` for the site). `tests/docs/prose-lint.test.ts` fails the build
if prose anywhere in this repo names a subcommand or flag that does not exist.

---

## 🛠️ Setup

```bash
npm install
npm test                          # all tests
npm test tests/manuals/           # one suite
npm run test:snapshots:update     # update manual snapshots
npm run build
npm start -- validate examples/deployment.yaml
npm start -- generate manual examples/deployment.yaml --output /tmp/manual.md
npx @biomejs/biome check .        # lint
```

`npm run test:e2e` runs the real-tmux sidecar tests (`tests/e2e/*.e2e.ts`).

---

## 📝 Code Style

- **TypeScript strict mode** — no `any` without good reason.
- **Single quotes, no semicolons** (Biome v2.2.4 enforces). Compile target
  ES2022, module resolution Node16.
- **Functional patterns**, explicit types, avoid deep nesting (extract functions).
- **Never `process.exit()` right after printing output a tool may pipe** —
  Node writes to pipes asynchronously and the exit drops what the pipe has not
  taken (`lint --format json | jq` got 64 KiB). Use `return
  exitAfterFlush(code)` (`src/lib/exit-after-flush.ts`).
- Naming: interfaces/types `PascalCase`, functions `camelCase`, constants
  `SCREAMING_SNAKE_CASE`, files `kebab-case.ts`.
- Two justified `biome.json` exceptions: `noExplicitAny` (YAML parsing) and
  `noTemplateCurlyInString` (intentional template-syntax test strings) disabled.
- Use `prepublishOnly` (NOT `prepare`) for the build script — `prepare` runs on
  every install and breaks production installs without dev deps. See
  `package.json`.

---

## 🧪 Testing (essentials)

- YAML fixtures load via `parseFixture` / `loadYaml` / `getFixturePath` from
  `tests/fixtures/fixtures.ts` (type-safe `FIXTURES` names). Generator-only tests
  use the 2 `Operation` objects in `tests/fixtures/operations.ts`.
- **TDD, non-negotiable:** RED → GREEN → REFACTOR → LINT → commit tests with code.
- **A sub-step is a step.** `tests/parity/` runs every schema step field
  through every consumer at three depths, and fails on an unannotated walk of
  `operation.steps` in `src/`. A new step field goes in `PARITY_FIELDS`. A
  loop over the top level alone needs a `// steps-scope: <reason>` comment.
  See `.claude/rules/feature-surface.md`.
- Debug/temp files go in `/tmp/` only, never the project root, never committed.

Per-area testing traps (readline multi-prompt gotcha, e2e notes) load from
`.claude/rules/testing.md` when you open `tests/**`.

---

## 🔀 Git Workflow

- **ONLY commit changed files** — never `git add .` blindly.
- Commit tests WITH code (same commit). Message format: `feat:`/`fix:`/`docs:`/`test:`.
- Never commit `node_modules/`, `dist/`, `/tmp/` debug files, `.env`/credentials.
- `git add src/manuals/` needs `-f` — `.gitignore`'s `manuals/` also matches
  `src/manuals/` (files are already tracked): `git add -f src/manuals/<file>`.

---

## 📚 Reference

- **`docs/`** — the user documentation, published with VitePress
  (`npm run docs:dev`). Hand-written prose lives in `docs/*.md`;
  **`docs/reference/` is GENERATED and gitignored** (see "Docs are generated"
  above). **README.md** is a ~110-line landing page that deliberately contains
  **no** CLI or YAML reference — do not reintroduce tables there.
  **USAGE.md** is a stub pointing at the site. **ROADMAP.md** — planned vs
  implemented (check before "future" features).
- **Skill `samaritan-operations`** (`.claude/skills/`) — how to author/validate/
  generate/run operations; `reference/{cli,operation-yaml,postmortem-yaml}.md`.
- **`.claude/rules/`** — path-scoped code-editing traps (manuals, parser/schema,
  run loop, tests, GitHub Actions runtimes, mock data only), loaded on demand,
  plus the always-on `feature-surface.md` consumer matrix (rule 10).
- **Source of truth:** `src/schemas/operation.schema.json`; `examples/*.yaml` are
  validated, copy-ready samples.

**`needs` — prerequisites (run loop + validate)** — a step's unmet `needs` (not completed in this run; skipped ≠ completed) are walked FIRST, then the loop comes back: `prerequisitesToRun` (`src/lib/step-deps.ts`, listed order, each one's own unmet needs first, run-once — a completed need is never re-run) + the walk's return stack `returns: ReturnFrame[]` (shared with `[b]` re-run only), persisted as `return_stack` on navigation events so `resume` starts on the prerequisite and still comes back (`pendingReturns` in `src/lib/resume-state.ts`, `resumeFromIndex(…, {recordedUpTo, pending})`). One question per detour (`Start anyway? [y=start without it / Enter=run … first, then come back]`); notes `needs_prerequisite` / `needs_satisfied` / `needs_override` fold into the report. `validate` (`operationNeedsIssues`, mirrored as `deps/*` lint rules): unknown / self / forward ref, cycle, `env-excluded` (a dependency `when:` leaves out of an env, per env) and `rollback-forward-ref` are ERRORS. Sub-steps take `needs` too: forward refs resolve as nested scopes (`buildStepDepGraph(steps, {labels, mode: 'nested'})` over `flattenStepTree`, the SAME in `operationNeedsIssues` and `depGraphOf(flat)`): siblings first, then each enclosing level up to the top; a step never needs one that contains it (`self-ref`). In a run, needing a section means needing all its sub-steps (`withNeededSubSteps`). A rollback list is its own scope (run: `depGraphOf(flat, 'rollback')`, sibling-scoped); a `uses:` step resolves fragment-local first (`usesScope`). `buildEffectiveRollback` still orders the global rollback reverse-topologically; `[r]` on a step without a rollback offers the nearest upstream one (`findNearestRollbackSource`). A dependents-aware per-step `[r]` cascade was deliberately NOT shipped. Examples `examples/needs-prerequisite.yaml`, `examples/needs-substep.yaml`; tests `tests/cli/needs-prerequisite.test.ts`, `tests/lib/step-deps.test.ts`, `tests/operations/needs-fragment.test.ts`.

---

**Last Updated**: 2026-07-23 · **Maintainer**: @sre-team
