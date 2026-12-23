# SAMARITAN Roadmap

---

## ✅ Phase 1: MVP - Documentation & Validation (COMPLETED)

**Goal**: YAML-based operation definitions with manual generation

### Shipped Features
- ✅ YAML operation parser with environment support
- ✅ JSON Schema validation with strict mode
- ✅ Manual generation (Markdown format)
- ✅ Confluence documentation generation (ADF format)
- ✅ Git metadata integration in generated manuals
- ✅ Variable resolution (--resolve-vars flag)
- ✅ Multi-environment support
- ✅ Evidence requirement models
- ✅ Template-based operation creation
- ✅ Template `uses:` composition with remote/GitHub shorthand and template imports
- ✅ Sub-steps for nested step breakdowns
- ✅ Structured output verification & assertions (`expect`/`verify` configs)
- ✅ Comprehensive test suite (run `npm test` for the current count)

### Documentation
- ✅ Documentation site under `docs/` (VitePress), with a generated CLI and YAML reference
- ✅ README.md landing page
- ✅ CLI help system
- ✅ Example operation files

---

## ✅ v1.1: Interactive Execution & Session Management (SHIPPED)

Phases 2.3 and 2.4 below were implemented in v1.1 (see those sections for
detail). Additional features shipped alongside but not previously tracked
in this roadmap:

- ✅ Durable run record beside the operation
  (`<op-dir>/.samaritan-runs/<id>/`): an append-only JSONL black box
  (`events.jsonl`) recording every action (commands, captures, notes,
  evidence, verify/assert results, approvals, rollbacks, session
  start/end), plus an always-on Markdown `report.md`. Falls back to
  `~/.samaritan/sessions/<id>/` when the operation dir is read-only
- ✅ Structured per-step session log: `OperationSession.step_log` records
  each step's input/output/verification/approval/notes/evidence/status/
  timing (folded from the event stream by `src/lib/session-log.ts`), so
  the persisted session is self-describing, not just metadata
- ✅ Evidence report generation — the canonical `report.md` is always written
  beside the operation under `.samaritan-runs/<id>/`; `samaritan run --report
  <dir>` places an extra copy (`run` only, not `resume`) — Markdown
  (or, with `report --format html` / `run --report-format html`, one
  self-contained HTML file with screenshots embedded; no PDF — print the
  HTML) report embedding captured evidence (images, files, code blocks) per
  step, a per-step verification ledger, and an aggregated Approval Trail
- ✅ `samaritan diff` command — compares how an operation's steps render
  across two environments (resolved commands, expects, etc.) and reports
  differences as text or Markdown
- ✅ `script:` field on `StepContent` — embeds an external shell script's
  full content as a code block in generated manuals (mutually exclusive
  with `command:`)
- ✅ Postmortem / incident report (RCA) document type — a standalone
  `postmortem.yaml` (schema `src/schemas/postmortem.schema.json`) rendered to
  Markdown, Confluence wiki markup, and ADF via `samaritan generate postmortem
  <file> [-f markdown|confluence|adf]`. One blameless document (Google SRE /
  Atlassian / PagerDuty aligned) with optional RCA, impact/MTTD/MTTR, a Mermaid
  timeline (wrapped in the Confluence `{markdown}` macro), action items, and
  lessons-learned sections; an "incident report" is the same schema with the
  deeper sections omitted. `samaritan postmortem from-run <session|events.jsonl>`
  seeds a postmortem's timeline, participants, incident window, and
  operation/run back-references from a captured run record (`operation → run →
  postmortem`); `samaritan postmortem init` writes a blank template
- ✅ Procedure lint (`samaritan lint`): named rules with a tier and a
  severity over three families (the command itself, between steps, `expect`
  vs the command) plus the existing validate checks under rule ids; team
  config in the `lint:` section of `samaritan.config.yaml` (`extends` presets:
  built-in `samaritan:recommended|strict|all` and local files, `rules`,
  `banned`, `required`, …); `line:col` positions (also inside `uses:` files);
  `# samaritan-lint-disable…` comments; exit codes 0/1/2, `--max-warnings`,
  `--strict`, `--format json`. New rules show as warnings in `validate`.
  `run --mock --fail-on-skipped` is the second CI gate. See `docs/linting.md`.
  - ✅ Tool profiles: per-program knowledge as data (`src/lib/lint/tools/`),
    extended by a team's `lint.tools`.
  - 🚧 Next: remote presets (pinned refs, offline reproducibility),
    `--fix` per rule. JavaScript rule plugins are deliberately not planned
    (configs must not run code).

---

## 🚧 Phase 2: Execution & Evidence Collection (PLANNED)

**Goal**: Execute operations and automatically collect evidence

### 2.1 Command Execution Engine
- [ ] Execute `type: automatic` steps with command runner
- [ ] Capture stdout/stderr from command execution
- [ ] Timeout handling and process management
- [ ] Exit code validation
- [ ] Retry logic with configurable attempts
- [ ] Environment variable interpolation in commands
- [ ] Working directory management
- [ ] Command output streaming

**Priority**: HIGH
**Complexity**: Medium
**Estimated**: 2-3 weeks

### 2.2 Automatic Evidence Collection
- [ ] **Screenshot capture**: Automatic screen capture for GUI operations
- [ ] **Command output capture**: Save stdout/stderr as evidence
- [ ] **Log file collection**: Read and attach log files
- [ ] **File artifacts**: Collect generated files (configs, reports, etc.)
- [ ] **Video recording**: Record operation execution sessions
- [ ] Evidence validation (file size, format, content)
- [ ] Evidence storage and organization
- [ ] Evidence gallery in generated reports

**Priority**: HIGH
**Complexity**: High (requires OS-specific integrations)
**Estimated**: 3-4 weeks

**Technical Notes**:
- Screenshot: Use `puppeteer` for web, OS-specific tools for desktop
- Video: `ffmpeg` or platform screen recording APIs
- Storage: Local filesystem first, S3/cloud storage later

### 2.3 Interactive Execution Mode — ✅ IMPLEMENTED (v1.1)
- [x] Step-by-step execution with user prompts
- [x] Manual step instruction display
- [x] Evidence upload interface (`[e] evidence`: capture tmux output, attach a file/screenshot, record a URL as a link, or type/paste multi-line text; files are stored beside `report.md`)
- [x] Step completion confirmation
- [x] Pause/resume functionality
- [x] Skip step capability
- [x] Back/re-run navigation (`[b]` returns to an earlier step and re-runs from there)
- [x] Sidecar send-to-pane (`[p]` pastes the command into the attached pane without executing)
- [x] Sidecar `[y]` run-it: operator-triggered Enter for a `[p]` paste, guarded by a pane-state check (not non-interactive execution)
- [x] Rollback on failure
- [x] Progress tracking and display
- [x] Failed verify `y=re-run` (sidecar): paste + guarded Enter + re-verify in one key
- [x] Stray-`↵` guard: asks before completing a sidecar step with nothing pasted or run
- [x] `[b]`/`[j]` pick a step by manual number (`2.7`) or name
- [x] `[b]` re-run one earlier step and come back (later steps keep their status)
- [x] Un-run `[p]` paste guard: the next `[p]` is refused and `↵` asks while a paste is still on the pane's input line
- [x] `confirm:` gate: an out-of-band check the operator asserts (who, when, result), shown as CONFIRMED in `report.md`
- [ ] Per-step pane target (`target:` or a window name) with `[p]` warn/refuse on mismatch with the attached pane
- [ ] Audited "clear the pending input line" action (today a stale paste blocks `[p]` and must be cleared in the pane with Ctrl+U)
- [x] Optional auto-advance on verify PASS (`run.advance_on_pass: true` in the operation; off by default)
- [x] Replay a recorded run against the edited runbook (`run --mock --from-run`), opt-in output capture (`run.capture_output`), `report evidence` export
- [ ] Replay rollback entries
- [x] `[!]` paste + run in one key (same guarded Enter as `[p]` then `[y]`)
- [ ] Artifact provenance checks (record an S3 ETag/sha at upload, assert it is unchanged before use, show both in `report`)
- [ ] Sidecar `expect.retry` that re-runs the command between attempts (today `retry` re-captures; in sidecar the operator re-runs with `y`)

`samaritan run` supports `sidecar` (default), `manual`, `automatic`, and `hybrid`
modes. Sidecar mode displays each resolved command and verifies `step.expect`
against captured tmux pane output without sending the command automatically — the
operator can optionally `[p]` paste it into the attached pane (no Enter) and runs
it themselves, or press `[y]` to have samaritan press Enter there (one guarded key
per command — the pane must still hold the unrun paste). See `docs/running.md` for full details on supported actions
(`[n]` note, `[e]` evidence, `[x]` remove evidence, `[v]` verify, `[t]` attach pane,
`[p]` send to pane, `[b]` back to a previous step).

### 2.4 Session Management — ✅ IMPLEMENTED (v1.1)
- [x] Session state persistence (`~/.samaritan/sessions/<id>.json`)
- [x] Resume interrupted operations (`samaritan resume <session-id>`)
- [x] Session history and logs (JSONL audit log per session)
- [x] Multi-session support
- [ ] Session export/import
- [ ] Checkpoint creation (beyond per-step persistence)
- [ ] Session cleanup and archival

`samaritan sessions` lists saved sessions (resumable by default, `--all` for
everything) with a `samaritan resume <id>` hint per resumable session.

---

## 🔮 Phase 3: Integrations & Automation (FUTURE)

**Goal**: Connect with external systems for approval, documentation, and alerting

### 3.1 Jira Integration
- [ ] Create approval tickets automatically
- [ ] Poll for approval status
- [ ] Link evidence to Jira issues
- [ ] Update ticket status on completion
- [ ] Comment with execution summary
- [ ] Custom field mapping
- [ ] Jira workflow transitions

**Priority**: MEDIUM
**Complexity**: Medium
**Estimated**: 2 weeks

### 3.2 Confluence Integration (Publishing)
- [ ] Direct publish to Confluence space
- [ ] Page creation and updates
- [ ] Attachment management
- [ ] Permission handling
- [ ] Version tracking
- [ ] Template management
- [ ] Bulk operations

**Priority**: MEDIUM
**Complexity**: Medium
**Estimated**: 1-2 weeks

### 3.3 Git Integration (Advanced)
- [ ] Git operations as steps (commit, push, tag)
- [ ] Branch management
- [ ] Pull request creation
- [ ] Merge operations
- [ ] Repository cloning
- [ ] Submodule handling

**Priority**: LOW
**Complexity**: Low
**Estimated**: 1 week

---

## 💡 Phase 4: Intelligence & Optimization (RESEARCH)

**Goal**: AI-powered assistance and operation insights

### 4.1 AI Assistant (Interactive)
- [ ] OpenAI/Anthropic integration
- [ ] Contextual help during execution
- [ ] Error diagnosis and suggestions
- [ ] Step generation from natural language
- [ ] Operation optimization recommendations
- [ ] Chat interface in CLI
- [ ] Streaming responses

**Priority**: LOW
**Complexity**: High
**Estimated**: 3-4 weeks

**Technical Notes**:
- Start with simple prompt templates
- Context window management for long operations
- Cost optimization (use cheaper models for simple queries)

### 4.2 Operation Analytics
- [ ] Execution time tracking
- [ ] Success/failure rates
- [ ] Common failure patterns
- [ ] Step duration analysis
- [ ] Environment comparison
- [ ] Trend visualization
- [ ] Performance regression detection

**Priority**: LOW
**Complexity**: Medium
**Estimated**: 2 weeks

### 4.3 Smart Scheduling
- [ ] Schedule operations with cron syntax
- [ ] Dependency-based execution
- [ ] Conditional triggers
- [ ] Resource availability checks
- [ ] Maintenance window awareness
- [ ] Auto-retry failed operations

**Priority**: LOW
**Complexity**: Medium
**Estimated**: 2 weeks

---

### Web UI
- [ ] Operation editor (visual YAML builder)
- [ ] Execution dashboard
- [ ] Evidence gallery viewer
- [ ] Real-time execution monitoring
- [ ] Historical data visualization
- [ ] Team collaboration features

**Priority**: LOW
**Complexity**: Very High
**Estimated**: 12+ weeks

---

## 🔧 Technical Debt & Improvements

### Developer Experience
- [ ] JSDoc documentation for all public APIs
- [ ] OpenAPI contract tests
- [ ] TypeScript strict mode refinements
- [ ] Better error stack traces
- [ ] Debug logging improvements

---

## 🤝 Contributing

Want to help build these features? Check out:
- [docs/contributing.md](docs/contributing.md) - Contribution guidelines
- [CLAUDE.md](CLAUDE.md) - Development setup and code style
- [GitHub Issues](https://github.com/eric4545/samaritan/issues) - Pick an issue

**Priority areas for contributors**:
1. Command execution engine (Phase 2.1)
2. Evidence collection (Phase 2.2)
3. Test coverage improvements
4. Documentation and examples

---
