# Plan 003 — Environment-scoped lint (ESLint-style `overrides`)

**Status**: Implemented on this branch, one commit per step below.

## 1. Problem

One operation runs in several environments, and teams want lint to say
different things per environment:

| Case | dev | staging | production |
|---|---|---|---|
| Deployment artifact | ticket build (`s3://example-bucket/tickets/${TICKET}/app.zip`) | shared release zip | shared release zip |
| `kubectl/delete-ns` | off | warning | error |
| `flow/no-rollback-on-mutate` | off | warning | error |
| `aws/region-required` | off | error | error |
| A dev step hard-codes a production-only value | error everywhere | | |

Before this plan a `lint:` config applied to every environment alike, commands
were linted as written (`${PACKAGE_URL}` unresolved), and `step/restricted`
patterns matched whole tokens only.

## 2. Decisions

| # | Decision | Why |
|---|---|---|
| 1 | Copy ESLint's `.eslintrc` `overrides` block. Add **one** selector, `environments:` (+ `excluded_environments:`), next to ESLint's `files:` (+ `excluded_files:`) | The `lint:` section already copies `.eslintrc` (`extends`, `rules: id: [severity, ...options]`, `warn`/`0`/`1`/`2`). One mechanism, no second way |
| 2 | ESLint merge semantics, unchanged: overrides apply in order, later wins; a severity-only entry keeps earlier options; options replace (never concatenate) | People who know ESLint already know them |
| 3 | Environments are selected by **name glob** only (`'*prod*'`), same glob rules as `files` | Keep it simple: no labels / selectors |
| 4 | A finding found in several environments prints **once**, tagged `[production, staging]`; no tag when it applies to every environment | ESLint's shape: one line per problem per location |
| 5 | New built-in `env/foreign-reference` (values only), `warning` in `samaritan:recommended`, lint only | Catches copy-paste leaks without config. Env-name matching was dropped: `dev` matches `/dev/null` |
| 6 | No `tools:` inside overrides, no nested overrides, no per-env suppression comments | Tools describe programs, not policy; ESLint has no per-context suppression |

## 3. Design

```
lint config ──► base config + overrides (kept as layers, not merged)
                     │
                     ▼ configFor(file, env): fold the overrides that match
           one effective config per environment
                     │ group environments with identical configs
                     ▼
           one rule pass per group (no env overrides ⇒ one group ⇒ today's path)
                     │ each hit's environments = group ∩ envs its step runs in
                     ▼
           collapse identical findings (rule + message + location + severity),
           tag = their environments, omitted when that is every environment
```

* **Per-environment commands.** `StepInfo.resolved` holds each environment's
  command with `${VAR}` filled from that environment (common variables, the
  environment's variables, then the step chain's `variables`), via the same
  `substituteVariables` the run loop uses. The raw `text`/`commands` stay as
  written, so rules about `${…}` syntax see what the author wrote. Run-time
  values (`${DATE}`, captures) stay literal.
* **`step/restricted` `matches:`** — a regex tested against each environment's
  resolved command (its words joined by single spaces). The hit names the
  environment. Entries without `matches` behave as before.
* **`lint --env <name>`** lints one environment, untagged.
  **`lint --print-config <file> [--env <name>]`** prints the effective rules
  (ESLint `--print-config`), one block per group of environments.
* **`env/foreign-reference`** — a step's resolved command in environment E
  contains a value (≥ 8 characters, standing alone) that only another
  environment declares.

## 4. Commits

| # | Commit | Tests |
|---|---|---|
| 0 | This plan | — |
| 1 | `feat(lint): resolve step commands per environment` | `tests/lib/lint-env-resolve.test.ts` |
| 2 | `feat(lint): step/restricted matches:` + env tags in output | `tests/lib/lint-restricted-matches.test.ts` |
| 3 | `feat(lint): overrides with files / environments` | `tests/lib/lint-overrides.test.ts` |
| 4 | `feat(lint): --env and --print-config` | `tests/cli/lint-env.test.ts` |
| 5 | `feat(lint): env/foreign-reference rule` | `tests/lib/lint-foreign-reference.test.ts` |

Each commit carries its docs (`docs/linting.md`), skill + `.claude/rules/lint.md`
updates, CHANGELOG entry and the example under `examples/lint/env-scoped/`.

## 5. Surface matrix (CLAUDE.md rule 10)

| # | Consumer | This feature |
|---|---|---|
| 1 | Parse + validate | Config schema rejects unknown keys in `overrides`. `validate`'s lint warnings follow overrides and carry the tag |
| 2 | Manuals | n/a — lint does not change the parsed `Operation` |
| 3 | Other generators | n/a — none run lint |
| 4 | Run loop | n/a — lint is static; `run` does not call it |
| 5 | Session + resume | n/a — nothing stored |
| 6 | Events | n/a — nothing emitted |
| 7 | Report | n/a |
| 8 | Report merge | n/a — the step list does not change |
| 9 | Docs, skill, rules, example, CHANGELOG | Per commit |

## 6. Proof

* Full suite green after every commit; Biome clean.
* `lint --format json` and `validate` over every file in `examples/`, before
  commit 1 and after commit 5, diffed: only `env/foreign-reference` findings
  may appear, each explained in the PR.
